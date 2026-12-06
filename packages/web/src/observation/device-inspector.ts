import { mmioAccessMask, ObservationKind, ObservedDevice } from "@benchtop-riscv/core";
import type {
  DeviceSnapshot,
  ObservationArming,
  ObservationBatch,
  ObservationEvent,
} from "@benchtop-riscv/core";
import {
  applyDeviceEvents,
  describeAccess,
  describeLines,
  describeRegion,
  describeTimer,
  deviceDescriptions,
  registerName,
} from "./device-state.js";
import { describeReceive, UartReceive, uartReceiveMask } from "./uart-receive.js";

const mmioLimit = 16;
const deviceStateMask = mmioAccessMask | (1 << ObservationKind.InterruptLine);

type AccessRow = ReturnType<typeof describeAccess>;

class RecentAccesses {
  dropped = 0n;
  readonly rows: AccessRow[] = [];

  record(row: AccessRow): void {
    if (this.rows.length === mmioLimit) {
      this.rows.shift();
      this.dropped++;
    }
    this.rows.push(row);
  }
}

/** Keeps a small device-specific history independently of the general timeline history. */
export class DeviceInspector {
  private readonly accesses = {
    [ObservedDevice.Clint]: new RecentAccesses(),
    [ObservedDevice.Plic]: new RecentAccesses(),
    [ObservedDevice.Uart]: new RecentAccesses(),
  };
  private readonly receive = new UartReceive();
  private state: DeviceSnapshot | undefined;
  private nextSequence = 0n;
  private awaitingSnapshot = false;
  private lcr: number | undefined;
  private workerDropped = 0n;

  accept(
    batch: ObservationBatch,
    mask: number,
    arming?: ObservationArming,
    snapshot?: DeviceSnapshot,
  ): void {
    const board = snapshot ?? this.state;
    const later: ObservationEvent[] | undefined = !snapshot && this.state ? [] : undefined;
    if ((mask & deviceStateMask) !== deviceStateMask) this.awaitingSnapshot = true;
    for (const event of batch.entries) {
      if (event.kind === "gap") {
        const lostMmio = event.dropped[ObservationKind.MmioAccess];
        const lostLine = event.dropped[ObservationKind.InterruptLine];
        if (lostMmio) this.lcr = undefined;
        if (lostMmio || lostLine) this.awaitingSnapshot = true;
        if (lostMmio || lostLine || event.dropped[ObservationKind.TrapEntry]) {
          this.receive.interruptCoverage();
        }
        continue;
      }
      let register: string | undefined;
      if (event.kind === ObservationKind.MmioAccess) {
        register = registerName(event, this.lcr);
        this.accesses[event.device].record(describeAccess(event, register));
        // The register bank changes only after the LCR access itself.
        if (register === "LCR") this.lcr = event.value;
      }
      if (board?.board === "virt" && (mask & uartReceiveMask) === uartReceiveMask) {
        this.receive.record(event, board.uartInterruptSource, register);
      }
      if (!this.awaitingSnapshot) later?.push(event);
    }
    if (arming && (arming.changedMask & uartReceiveMask) !== 0) {
      this.receive.interruptCoverage();
      if (arming.changedMask & mmioAccessMask) this.lcr = undefined;
    }
    this.workerDropped += batch.dropped[ObservationKind.MmioAccess] ?? 0n;

    if (snapshot) {
      this.state = snapshot;
      this.awaitingSnapshot = false;
      this.lcr = snapshot.board === "virt" ? snapshot.uart.lcr : undefined;
    } else if (later && this.state) {
      this.state = applyDeviceEvents(this.state, this.nextSequence, later);
    }
    this.nextSequence = batch.nextSequence;
  }

  view(mask: number) {
    const snapshot = this.state;
    if (!snapshot) return undefined;
    return {
      regions: snapshot.regions.map(describeRegion),
      lines: describeLines(snapshot),
      timer: describeTimer(snapshot),
      attemptCount: snapshot.attemptCount.toString(),
      receive: snapshot.board === "virt" ? describeReceive(this.receive.steps) : undefined,
      recording: (mask & mmioAccessMask) !== 0,
      workerDropped: this.workerDropped,
      mmio: snapshot.regions.flatMap(({ device }) => {
        if (typeof device !== "number") return [];
        const { rows, dropped } = this.accesses[device];
        return [
          { device, name: deviceDescriptions[device].name, rows: rows.slice().reverse(), dropped },
        ];
      }),
    };
  }
}

export type DeviceInspectorView = ReturnType<DeviceInspector["view"]>;
