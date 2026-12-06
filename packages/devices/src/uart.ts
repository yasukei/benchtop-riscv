import { BusError, ObservedDevice, plicSourceLine } from "@benchtop-riscv/core";
import type { AccessSize, Device, LevelInterruptLine } from "@benchtop-riscv/core";

import type { DeviceObservation } from "./device-observation.js";

const fifoDepth = 16;

const enableReceiveInterrupt = 1 << 0;
const enableTransmitInterrupt = 1 << 1;

const noInterrupt = 0x01;
const transmitInterrupt = 0x02;
const receiveInterrupt = 0x04;
const fifoStatusMask = 0xc0;

const enableFifo = 1 << 0;
const clearReceiveFifo = 1 << 1;
const divisorLatchAccess = 1 << 7;

const dataReady = 1 << 0;
const transmitterIdle = (1 << 5) | (1 << 6); // THRE and TEMT.

interface UartRegisterNames {
  readonly read: string;
  readonly write: string;
  readonly divisorLatch?: string;
}

export const uartRegisterNames: Readonly<Partial<Record<number, UartRegisterNames>>> = {
  0: { read: "RBR", write: "THR", divisorLatch: "DLL" },
  1: { read: "IER", write: "IER", divisorLatch: "DLM" },
  2: { read: "IIR", write: "FCR" },
  3: { read: "LCR", write: "LCR" },
  4: { read: "MCR", write: "MCR" },
  5: { read: "LSR", write: "LSR" },
  6: { read: "MSR", write: "MSR" },
  7: { read: "SCR", write: "SCR" },
};

export interface UartSnapshot {
  readonly asserted: boolean;
  readonly ier: number;
  /** Whether a later RBR read can consume a byte, regardless of IER. */
  readonly receivePending: boolean;
  readonly transmitPending: boolean;
}

/** Byte-wide ns16550a with synchronous host transmit and a bounded receive FIFO. */
export class Uart implements Device {
  readonly size = 8;
  private readonly receiveFifo = new Uint8Array(fifoDepth);
  private receiveHead = 0;
  private receiveCount = 0;
  private ier = 0;
  private fifoEnabled = false;
  private lcr = 0;
  private mcr = 0;
  private scratch = 0;
  private dll = 0;
  private dlm = 0;
  private transmitEmpty = true;
  private transmitPending = false;
  private asserted = false;

  constructor(
    readonly base: number,
    private readonly interrupt: LevelInterruptLine,
    private readonly transmit: (byte: number) => void,
    private readonly observation?: { readonly sink: DeviceObservation; readonly source: number },
  ) {
    this.reset();
  }

  reset(): void {
    this.receiveHead = 0;
    this.receiveCount = 0;
    this.ier = 0;
    this.fifoEnabled = false;
    this.lcr = 0;
    this.mcr = 0;
    this.scratch = 0;
    this.dll = 0;
    this.dlm = 0;
    this.transmitEmpty = true;
    this.transmitPending = false;
    this.updateInterrupt();
  }

  inspect(): UartSnapshot {
    return {
      asserted: this.asserted,
      ier: this.ier,
      receivePending: this.receiveCount > 0,
      transmitPending: this.transmitPending,
    };
  }

  /** Queue host input and return the number accepted. Excess bytes are dropped. */
  pushInput(bytes: Uint8Array): number {
    const accepted = Math.min(bytes.length, fifoDepth - this.receiveCount);
    for (let index = 0; index < accepted; index++) {
      const tail = (this.receiveHead + this.receiveCount + index) % fifoDepth;
      this.receiveFifo[tail] = bytes[index]!;
    }
    this.receiveCount += accepted;
    this.updateInterrupt();
    return accepted;
  }

  load(offset: number, size: AccessSize): number {
    if (size !== 1 || offset !== offset >>> 0 || offset >= this.size) {
      throw new BusError(this.base + offset, "load");
    }
    let value: number;
    let refreshInterrupt = false;
    switch (offset) {
      case 0: // RBR or DLL
        if ((this.lcr & divisorLatchAccess) !== 0) {
          value = this.dll;
        } else {
          refreshInterrupt = this.receiveCount !== 0;
          value = this.readReceiveByte();
        }
        break;
      case 1: // IER or DLM
        value = (this.lcr & divisorLatchAccess) !== 0 ? this.dlm : this.ier;
        break;
      case 2: {
        // IIR
        const source = this.interruptId();
        if (source === transmitInterrupt) {
          this.transmitPending = false;
          refreshInterrupt = true;
        }
        value = source | (this.fifoEnabled ? fifoStatusMask : 0);
        break;
      }
      case 3: // LCR
        value = this.lcr;
        break;
      case 4: // MCR
        value = this.mcr;
        break;
      case 5: // LSR
        value =
          (this.receiveCount > 0 ? dataReady : 0) | (this.transmitEmpty ? transmitterIdle : 0);
        break;
      case 6: // MSR
        value = 0;
        break;
      default: // SCR
        value = this.scratch;
        break;
    }
    this.observation?.sink.access(ObservedDevice.Uart, offset, size, value, false);
    if (refreshInterrupt) this.updateInterrupt();
    return value;
  }

  store(offset: number, size: AccessSize, value: number): void {
    if (size !== 1 || offset !== offset >>> 0 || offset >= this.size) {
      throw new BusError(this.base + offset, "store");
    }
    const byte = value & 0xff;
    this.observation?.sink.access(ObservedDevice.Uart, offset, size, byte, true);
    switch (offset) {
      case 0: // THR or DLL
        if ((this.lcr & divisorLatchAccess) !== 0) this.dll = byte;
        else this.writeTransmitByte(byte);
        return;
      case 1: {
        // IER or DLM
        if ((this.lcr & divisorLatchAccess) !== 0) {
          this.dlm = byte;
          return;
        }
        const transmitWasEnabled = (this.ier & enableTransmitInterrupt) !== 0;
        this.ier = byte & 0x0f;
        if ((this.ier & enableTransmitInterrupt) === 0) this.transmitPending = false;
        else if (!transmitWasEnabled && this.transmitEmpty) this.transmitPending = true;
        this.updateInterrupt();
        return;
      }
      case 2: // FCR
        this.fifoEnabled = (byte & enableFifo) !== 0;
        if ((byte & clearReceiveFifo) !== 0) {
          this.receiveHead = 0;
          this.receiveCount = 0;
        }
        this.updateInterrupt();
        return;
      case 3: // LCR
        this.lcr = byte;
        return;
      case 4: // MCR
        this.mcr = byte & 0x1f;
        return;
      case 5: // LSR
      case 6: // MSR
        return;
      case 7: // SCR
        this.scratch = byte;
        return;
    }
  }

  private readReceiveByte(): number {
    if (this.receiveCount === 0) return 0;

    const byte = this.receiveFifo[this.receiveHead]!;
    this.receiveHead = (this.receiveHead + 1) % fifoDepth;
    this.receiveCount--;
    return byte;
  }

  private writeTransmitByte(byte: number): void {
    this.transmitEmpty = false;
    this.transmitPending = false;
    this.updateInterrupt();
    try {
      this.transmit(byte);
    } finally {
      this.transmitEmpty = true;
      this.transmitPending = (this.ier & enableTransmitInterrupt) !== 0;
      this.updateInterrupt();
    }
  }

  private interruptId(): number {
    // Always signal available data so a short input needs no character timeout.
    if (this.receiveCount > 0 && (this.ier & enableReceiveInterrupt) !== 0) return receiveInterrupt;
    return this.transmitPending ? transmitInterrupt : noInterrupt;
  }

  private updateInterrupt(): void {
    const asserted = this.interruptId() !== noInterrupt;
    if (asserted !== this.asserted) {
      this.asserted = asserted;
      const observation = this.observation;
      observation?.sink.line(ObservedDevice.Uart, plicSourceLine, asserted, observation.source);
    }
    this.interrupt.setLevel(asserted);
  }
}
