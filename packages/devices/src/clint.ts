import { BusError, MachineInterrupt, ObservedDevice } from "@benchtop-riscv/core";
import type {
  AccessSize,
  ClintSnapshot,
  Device,
  InterruptSource,
  TimeSource,
} from "@benchtop-riscv/core";

import type { DeviceObservation } from "./device-observation.js";

const msipOffset = 0x0000;
const mtimecmpLow = 0x4000;
const mtimecmpHigh = 0x4004;
const mtimeLow = 0xbff8;
const mtimeHigh = 0xbffc;
const timeModulus = 1n << 64n;
const wordMask = 0xffff_ffffn;

export const clintRegisterNames: Readonly<Partial<Record<number, string>>> = {
  [msipOffset]: "msip",
  [mtimecmpLow]: "mtimecmp",
  [mtimecmpHigh]: "mtimecmp high",
  [mtimeLow]: "mtime",
  [mtimeHigh]: "mtime high",
};

export type { ClintSnapshot } from "@benchtop-riscv/core";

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
  private mtip = false;

  constructor(
    readonly base: number,
    private readonly attemptsPerTick: bigint,
    private readonly interrupt: InterruptSource,
    private readonly observation?: DeviceObservation,
  ) {
    if (attemptsPerTick <= 0n) throw new RangeError("CLINT attempts per tick must be positive");
    this.reset();
  }

  reset(): void {
    this.anchorAttempt = this.interrupt.getAttemptCount();
    this.anchorTime = 0n;
    this.mtimecmp = timeModulus - 1n;
    this.setSoftwareInterrupt(0);
    this.updateTimerInterrupt();
  }

  readTime(): bigint {
    return this.timeAt(this.interrupt.getAttemptCount());
  }

  inspect(attempt = this.interrupt.getAttemptCount()): ClintSnapshot {
    return {
      mtime: this.timeAt(attempt),
      mtimecmp: this.mtimecmp,
      msip: this.msip,
      msipAsserted: this.msip !== 0,
      mtip: this.mtip,
      attemptsPerTick: this.attemptsPerTick,
      tickStartAttempt: this.tickStart(attempt),
    };
  }

  private setSoftwareInterrupt(msip: number): void {
    const changed = this.msip !== msip;
    this.msip = msip;
    const asserted = msip !== 0;
    this.interrupt.setPending(MachineInterrupt.MSIP, asserted);
    if (changed) this.observation?.line(ObservedDevice.Clint, MachineInterrupt.MSIP, asserted);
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
    if (this.mtip !== pending) {
      this.mtip = pending;
      this.observation?.line(ObservedDevice.Clint, MachineInterrupt.MTIP, pending);
    }

    if (this.mtimecmp === 0n) {
      this.interrupt.setDeadline(undefined);
      return;
    }
    // When pending, the next change is the unsigned counter wrapping back to zero.
    const ticksUntilChange = (pending ? timeModulus : this.mtimecmp) - time;
    this.interrupt.setDeadline(this.tickStart(now) + ticksUntilChange * this.attemptsPerTick);
  }

  private tickStart(attempt: bigint): bigint {
    return attempt - ((attempt - this.anchorAttempt) % this.attemptsPerTick);
  }

  load(offset: number, size: AccessSize): number {
    const value = this.readRegister(offset, size);
    this.observation?.access(ObservedDevice.Clint, offset, size, value, false);
    return value;
  }

  private readRegister(offset: number, size: AccessSize): number {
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
          this.observation?.access(ObservedDevice.Clint, offset, size, value, true);
          this.setSoftwareInterrupt(value & 1);
          return;
        case mtimecmpLow:
        case mtimecmpHigh:
          this.observation?.access(ObservedDevice.Clint, offset, size, value, true);
          this.mtimecmp = replaceWord(this.mtimecmp, value, offset === mtimecmpHigh ? 32n : 0n);
          this.updateTimerInterrupt();
          return;
        case mtimeLow:
        case mtimeHigh: {
          this.observation?.access(ObservedDevice.Clint, offset, size, value, true);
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
