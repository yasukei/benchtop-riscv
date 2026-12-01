import { BusError, MachineInterrupt } from "@benchtop-riscv/core";
import type { AccessSize, Device, InterruptSource, TimeSource } from "@benchtop-riscv/core";

const msipOffset = 0x0000;
const mtimecmpLow = 0x4000;
const mtimecmpHigh = 0x4004;
const mtimeLow = 0xbff8;
const mtimeHigh = 0xbffc;
const timeModulus = 1n << 64n;
const wordMask = 0xffff_ffffn;

function replaceWord(original: bigint, value: number, shift: bigint): bigint {
  return (original & ~(wordMask << shift)) | (BigInt(value >>> 0) << shift);
}

/** SiFive-layout CLINT for one hart. Timer ticks come from the device attempt clock. */
export class Clint implements Device, TimeSource {
  readonly size = 0x10000;
  private anchorAttempt = 0n;
  private anchorTime = 0n;
  private mtimecmp = timeModulus - 1n;
  private msip = 0;

  constructor(
    readonly base: number,
    private readonly attemptsPerTick: bigint,
    private readonly interrupt: InterruptSource,
  ) {
    if (attemptsPerTick <= 0n) throw new RangeError("CLINT attempts per tick must be positive");
    this.reset();
  }

  reset(): void {
    this.anchorAttempt = this.interrupt.getAttemptCount();
    this.anchorTime = 0n;
    this.mtimecmp = timeModulus - 1n;
    this.msip = 0;
    this.interrupt.setPending(MachineInterrupt.MSIP, false);
    this.updateTimerInterrupt();
  }

  readTime(): bigint {
    return this.timeAt(this.interrupt.getAttemptCount());
  }

  private timeAt(attempt: bigint): bigint {
    return BigInt.asUintN(
      64,
      this.anchorTime + (attempt - this.anchorAttempt) / this.attemptsPerTick,
    );
  }

  /** Refresh MTIP and schedule the first attempt at which its level will change. */
  updateTimerInterrupt(): void {
    const now = this.interrupt.getAttemptCount();
    const time = this.timeAt(now);
    const pending = time >= this.mtimecmp;
    this.interrupt.setPending(MachineInterrupt.MTIP, pending);

    if (this.mtimecmp === 0n) {
      this.interrupt.setDeadline(undefined);
      return;
    }
    // When pending, the next change is the unsigned counter wrapping back to zero.
    const ticksUntilChange = (pending ? timeModulus : this.mtimecmp) - time;
    const tickStart = now - ((now - this.anchorAttempt) % this.attemptsPerTick);
    this.interrupt.setDeadline(tickStart + ticksUntilChange * this.attemptsPerTick);
  }

  load(offset: number, size: AccessSize): number {
    if (size === 4) {
      switch (offset) {
        case msipOffset:
          return this.msip;
        case mtimecmpLow:
          return Number(this.mtimecmp & wordMask);
        case mtimecmpHigh:
          return Number(this.mtimecmp >> 32n);
        case mtimeLow:
          return Number(this.readTime() & wordMask);
        case mtimeHigh:
          return Number(this.readTime() >> 32n);
      }
    }
    throw new BusError(this.base + offset, "load");
  }

  store(offset: number, size: AccessSize, value: number): void {
    if (size === 4) {
      switch (offset) {
        case msipOffset:
          this.msip = value & 1;
          this.interrupt.setPending(MachineInterrupt.MSIP, this.msip !== 0);
          return;
        case mtimecmpLow:
        case mtimecmpHigh:
          this.mtimecmp = replaceWord(this.mtimecmp, value, offset === mtimecmpHigh ? 32n : 0n);
          this.updateTimerInterrupt();
          return;
        case mtimeLow:
        case mtimeHigh: {
          const now = this.interrupt.getAttemptCount();
          this.anchorTime = replaceWord(this.timeAt(now), value, offset === mtimeHigh ? 32n : 0n);
          this.anchorAttempt = now;
          this.updateTimerInterrupt();
          return;
        }
      }
    }
    throw new BusError(this.base + offset, "store");
  }
}
