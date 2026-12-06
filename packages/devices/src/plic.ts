import {
  BusError,
  MachineInterrupt,
  ObservedDevice,
  SupervisorInterrupt,
} from "@benchtop-riscv/core";
import type { AccessSize, Device, InterruptSource, LevelInterruptLine } from "@benchtop-riscv/core";

import type { DeviceObservation } from "./device-observation.js";

// QEMU virt exposes IDs 1–95. ID 0 is reserved for a claim with no interrupt.
const sourceCount = 95;
const wordCount = Math.ceil((sourceCount + 1) / 32);
const priorityMask = 0b111;
const pendingBase = 0x001000;
const enableBase = 0x002000;
const enableStride = 0x80;
const machineContext = 0x200000;
const supervisorContext = 0x201000;

export const plicRegisterNames: Readonly<Partial<Record<number, string>>> = (() => {
  const names: Record<number, string> = {};
  for (let id = 0; id <= sourceCount; id++) names[4 * id] = `priority[${id}]`;
  for (let word = 0; word < wordCount; word++) {
    names[pendingBase + 4 * word] = `pending[${word}]`;
    names[enableBase + 4 * word] = `enable[M][${word}]`;
    names[enableBase + enableStride + 4 * word] = `enable[S][${word}]`;
  }
  names[machineContext] = "threshold[M]";
  names[machineContext + 4] = "claim/complete[M]";
  names[supervisorContext] = "threshold[S]";
  names[supervisorContext + 4] = "claim/complete[S]";
  return names;
})();

interface PlicContextSnapshot {
  /** Packed enable bits. Word n covers source IDs 32n through 32n + 31. */
  readonly enable: readonly number[];
  readonly threshold: number;
}

export interface PlicSnapshot {
  readonly sources: readonly {
    readonly id: number;
    readonly pending: boolean;
    readonly priority: number;
  }[];
  readonly claimedSources: readonly number[];
  readonly machine: PlicContextSnapshot;
  readonly supervisor: PlicContextSnapshot;
  readonly meip: boolean;
  readonly seip: boolean;
}

/** SiFive-layout PLIC with machine and supervisor contexts for hart 0. */
export class Plic implements Device {
  readonly size = 0x202000;
  /** Implemented nonzero source IDs, for the device tree's riscv,ndev. */
  readonly sourceCount = sourceCount;
  private readonly priorities = new Uint8Array(sourceCount + 1);
  private readonly levels = new Uint32Array(wordCount);
  private readonly pending = new Uint32Array(wordCount);
  private readonly claimed = new Uint32Array(wordCount);
  private readonly enables = new Uint32Array(2 * wordCount);
  private readonly thresholds = new Uint8Array(2);
  private meip = false;
  private seip = false;

  constructor(
    readonly base: number,
    private readonly interrupt: InterruptSource,
    private readonly observation?: DeviceObservation,
  ) {
    if (base % 4 !== 0) throw new RangeError("PLIC base must be word-aligned");
    this.reset();
  }

  source(id: number): LevelInterruptLine {
    if (!Number.isInteger(id) || id < 1 || id > sourceCount) {
      throw new RangeError("Invalid PLIC source ID");
    }
    const word = id >>> 5;
    const bit = 1 << (id & 31);
    return {
      setLevel: (asserted) => {
        this.levels[word] = asserted ? this.levels[word]! | bit : this.levels[word]! & ~bit;
        if (asserted && (this.claimed[word]! & bit) === 0) {
          this.pending[word] = this.pending[word]! | bit;
          this.updateInterrupts();
        }
      },
    };
  }

  reset(): void {
    this.priorities.fill(0);
    this.levels.fill(0);
    this.pending.fill(0);
    this.claimed.fill(0);
    this.enables.fill(0);
    this.thresholds.fill(0);
    this.updateInterrupts();
  }

  inspect(): PlicSnapshot {
    const claimedSources: number[] = [];
    const sources: PlicSnapshot["sources"][number][] = [];
    for (let id = 1; id <= sourceCount; id++) {
      const word = id >>> 5;
      const bit = 1 << (id & 31);
      sources.push({
        id,
        pending: (this.pending[word]! & bit) !== 0,
        priority: this.priorities[id]!,
      });
      if ((this.claimed[word]! & bit) !== 0) claimedSources.push(id);
    }
    return {
      sources,
      claimedSources,
      machine: {
        enable: Array.from(this.enables.subarray(0, wordCount)),
        threshold: this.thresholds[0]!,
      },
      supervisor: {
        enable: Array.from(this.enables.subarray(wordCount)),
        threshold: this.thresholds[1]!,
      },
      meip: this.meip,
      seip: this.seip,
    };
  }

  load(offset: number, size: AccessSize): number {
    if (size !== 4 || offset % 4 !== 0) throw new BusError(this.base + offset, "load");

    if (offset === machineContext + 4) return this.claim(0, offset);
    if (offset === supervisorContext + 4) return this.claim(1, offset);
    const value = this.readRegister(offset);
    this.observation?.access(ObservedDevice.Plic, offset, size, value, false);
    return value;
  }

  private readRegister(offset: number): number {
    switch (offset) {
      case machineContext:
        return this.thresholds[0]!;
      case supervisorContext:
        return this.thresholds[1]!;
    }
    if (offset <= 4 * sourceCount) return this.priorities[offset >>> 2] ?? 0;
    const pendingWord = (offset - pendingBase) / 4;
    if (pendingWord >= 0 && pendingWord < wordCount) return this.pending[pendingWord]!;

    const enableWord = this.enableWord(offset);
    return enableWord === undefined ? 0 : this.enables[enableWord]!;
  }

  store(offset: number, size: AccessSize, value: number): void {
    if (size !== 4 || offset % 4 !== 0) throw new BusError(this.base + offset, "store");
    this.observation?.access(ObservedDevice.Plic, offset, size, value, true);

    switch (offset) {
      case machineContext:
        this.thresholds[0] = value & priorityMask;
        break;
      case supervisorContext:
        this.thresholds[1] = value & priorityMask;
        break;
      case machineContext + 4:
      case supervisorContext + 4:
        this.complete(value);
        break;
      default: {
        if (offset >= 4 && offset <= 4 * sourceCount) {
          this.priorities[offset >>> 2] = value & priorityMask;
          break;
        }
        const enableWord = this.enableWord(offset);
        if (enableWord === undefined) return;
        // Source 0 is hardwired to zero in both context enable banks.
        this.enables[enableWord] = enableWord % wordCount === 0 ? value & ~1 : value;
      }
    }
    this.updateInterrupts();
  }

  private enableWord(offset: number): number | undefined {
    const relative = offset - enableBase;
    if (relative < 0 || relative >= 2 * enableStride) return undefined;

    const word = (relative % enableStride) >>> 2;
    if (word >= wordCount) return undefined;
    return relative < enableStride ? word : wordCount + word;
  }

  private select(context: number): number {
    let selected = 0;
    let priority = this.thresholds[context]!;
    for (let word = 0; word < wordCount; word++) {
      let candidates = this.pending[word]! & this.enables[context * wordCount + word]!;
      // Visit set bits in increasing ID order so the lowest ID wins a tie.
      while (candidates !== 0) {
        const bitIndex = 31 - Math.clz32(candidates & -candidates);
        const id = (word << 5) + bitIndex;
        const candidatePriority = this.priorities[id]!;
        if (candidatePriority > priority) {
          selected = id;
          priority = candidatePriority;
        }
        candidates &= candidates - 1;
      }
    }
    return selected;
  }

  private claim(context: number, offset: number): number {
    const id = this.select(context);
    if (id !== 0) {
      const word = id >>> 5;
      const bit = 1 << (id & 31);
      this.pending[word] = this.pending[word]! & ~bit;
      this.claimed[word] = this.claimed[word]! | bit;
    }
    this.observation?.access(ObservedDevice.Plic, offset, 4, id, false);
    if (id !== 0) this.updateInterrupts();
    return id;
  }

  private complete(id: number): void {
    if (id < 1 || id > sourceCount) return;
    const word = id >>> 5;
    const bit = 1 << (id & 31);
    if ((this.claimed[word]! & bit) === 0) return;

    this.claimed[word] = this.claimed[word]! & ~bit;
    this.pending[word] = this.pending[word]! | (this.levels[word]! & bit);
  }

  private updateInterrupts(): void {
    const meip = this.select(0) !== 0;
    this.interrupt.setPending(MachineInterrupt.MEIP, meip);
    if (meip !== this.meip) {
      this.meip = meip;
      this.observation?.line(ObservedDevice.Plic, MachineInterrupt.MEIP, meip);
    }
    const seip = this.select(1) !== 0;
    this.interrupt.setPending(SupervisorInterrupt.SEIP, seip);
    if (seip !== this.seip) {
      this.seip = seip;
      this.observation?.line(ObservedDevice.Plic, SupervisorInterrupt.SEIP, seip);
    }
  }
}
