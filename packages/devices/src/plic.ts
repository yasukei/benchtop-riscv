import { BusError, MachineInterrupt, SupervisorInterrupt } from "@benchtop-riscv/core";
import type { AccessSize, Device, InterruptSource, LevelInterruptLine } from "@benchtop-riscv/core";

// QEMU virt exposes IDs 1–95. ID 0 is reserved for a claim with no interrupt.
const sourceCount = 95;
const wordCount = Math.ceil((sourceCount + 1) / 32);
const priorityMask = 0b111;
const pendingBase = 0x001000;
const enableBase = 0x002000;
const enableStride = 0x80;
const machineContext = 0x200000;
const supervisorContext = 0x201000;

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

  constructor(
    readonly base: number,
    private readonly interrupt: InterruptSource,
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

  load(offset: number, size: AccessSize): number {
    if (size !== 4 || offset % 4 !== 0) throw new BusError(this.base + offset, "load");

    switch (offset) {
      case machineContext:
        return this.thresholds[0]!;
      case supervisorContext:
        return this.thresholds[1]!;
      case machineContext + 4:
        return this.claim(0);
      case supervisorContext + 4:
        return this.claim(1);
    }
    if (offset <= 4 * sourceCount) return this.priorities[offset >>> 2] ?? 0;
    const pendingWord = (offset - pendingBase) / 4;
    if (pendingWord >= 0 && pendingWord < wordCount) return this.pending[pendingWord]!;

    const enableWord = this.enableWord(offset);
    return enableWord === undefined ? 0 : this.enables[enableWord]!;
  }

  store(offset: number, size: AccessSize, value: number): void {
    if (size !== 4 || offset % 4 !== 0) throw new BusError(this.base + offset, "store");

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

  private claim(context: number): number {
    const id = this.select(context);
    if (id !== 0) {
      const word = id >>> 5;
      const bit = 1 << (id & 31);
      this.pending[word] = this.pending[word]! & ~bit;
      this.claimed[word] = this.claimed[word]! | bit;
      this.updateInterrupts();
    }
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
    this.interrupt.setPending(MachineInterrupt.MEIP, this.select(0) !== 0);
    this.interrupt.setPending(SupervisorInterrupt.SEIP, this.select(1) !== 0);
  }
}
