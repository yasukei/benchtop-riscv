import { describe, expect, it } from "vitest";
import { BusError, MachineInterrupt } from "@benchtop-riscv/core";
import type { InterruptLine } from "@benchtop-riscv/core";
import { Clint } from "./index.js";

const base = 0x0200_0000;
const msip = 0;
const cmpLow = 0x4000;
const cmpHigh = 0x4004;
const timeLow = 0xbff8;
const timeHigh = 0xbffc;

function setup() {
  let count = 0n;
  let deadline: bigint | undefined;
  const pending = new Map<InterruptLine, boolean>();
  const clint = new Clint(base, 10n, {
    getAttemptCount: () => count,
    setDeadline: (attempt) => {
      deadline = attempt;
    },
    setPending: (line, level) => pending.set(line, level),
  });

  return {
    clint,
    pending,
    get deadline() {
      return deadline;
    },
    advanceTo(attempt: bigint) {
      count = attempt;
      if (deadline !== undefined && count >= deadline) {
        deadline = undefined;
        clint.updateTimerInterrupt();
      }
    },
  };
}

describe("CLINT", () => {
  it("resets both timer words, the compare words, and interrupt state", () => {
    const clock = setup();
    const { clint, pending } = clock;
    expect(clint.size).toBe(0x10000);
    clint.store(msip, 4, 1);
    clint.store(cmpLow, 4, 0);
    clint.store(cmpHigh, 4, 0);
    clint.store(timeHigh, 4, 0x89ab_cdef);
    clint.store(timeLow, 4, 0x0123_4567);
    expect(clint.load(timeHigh, 4)).toBe(0x89ab_cdef);
    expect(clint.load(timeLow, 4)).toBe(0x0123_4567);
    expect(clock.deadline).toBeUndefined(); // Comparing against zero holds MTIP high.
    expect(pending.get(MachineInterrupt.MTIP)).toBe(true);
    clock.advanceTo(16n);
    clint.reset();

    expect(clint.load(msip, 4)).toBe(0);
    expect(clint.load(cmpLow, 4)).toBe(0xffff_ffff);
    expect(clint.load(cmpHigh, 4)).toBe(0xffff_ffff);
    expect(clint.load(timeLow, 4)).toBe(0);
    expect(clint.load(timeHigh, 4)).toBe(0);
    expect(pending.get(MachineInterrupt.MSIP)).toBe(false);
    expect(pending.get(MachineInterrupt.MTIP)).toBe(false);
    clock.advanceTo(25n);
    expect(clint.readTime()).toBe(0n);
    clock.advanceTo(26n);
    expect(clint.readTime()).toBe(1n);
  });

  it.each([
    [msip, 1],
    [timeLow, 2],
    [timeLow + 2, 4],
    [cmpHigh + 4, 4],
  ] as const)("rejects an invalid access to offset %i (size %i)", (offset, size) => {
    const { clint } = setup();
    expect(() => clint.load(offset, size)).toThrow(new BusError(base + offset, "load"));
    expect(() => clint.store(offset, size, 1)).toThrow(new BusError(base + offset, "store"));
  });

  it("allows only bit 0 of msip to drive MSIP", () => {
    const { clint, pending } = setup();

    clint.store(msip, 4, 0xffff_ffff);
    expect(clint.load(msip, 4)).toBe(1);
    expect(pending.get(MachineInterrupt.MSIP)).toBe(true);
    clint.store(msip, 4, 0xffff_fffe);
    expect(clint.load(msip, 4)).toBe(0);
    expect(pending.get(MachineInterrupt.MSIP)).toBe(false);
  });

  it("replaces the deadline on compare writes without shifting the timer phase", () => {
    const clock = setup();
    const { clint, pending } = clock;
    clock.advanceTo(4n);
    clint.store(cmpLow, 4, 2);
    clint.store(cmpHigh, 4, 0);
    expect(clock.deadline).toBe(20n);
    clock.advanceTo(19n);
    expect(clint.load(timeLow, 4)).toBe(1);
    expect(pending.get(MachineInterrupt.MTIP)).toBe(false);
    clock.advanceTo(20n);
    expect(clint.load(timeLow, 4)).toBe(2);
    expect(pending.get(MachineInterrupt.MTIP)).toBe(true);
    clint.store(cmpLow, 4, 3);
    expect(pending.get(MachineInterrupt.MTIP)).toBe(false);
    expect(clock.deadline).toBe(30n);
  });

  it("restarts the phase on writes to either half of mtime", () => {
    const clock = setup();
    const { clint, pending } = clock;
    clint.store(cmpLow, 4, 6);
    clint.store(cmpHigh, 4, 1);
    clock.advanceTo(3n);
    clint.store(timeLow, 4, 5);
    clock.advanceTo(9n);
    clint.store(timeHigh, 4, 1);
    expect(clock.deadline).toBe(19n);
    clock.advanceTo(18n);
    expect(clint.readTime()).toBe(0x1_0000_0005n);
    expect(pending.get(MachineInterrupt.MTIP)).toBe(false);
    clock.advanceTo(19n);
    expect(clint.readTime()).toBe(0x1_0000_0006n);
    expect(pending.get(MachineInterrupt.MTIP)).toBe(true);
    clint.store(timeLow, 4, 0);
    expect(pending.get(MachineInterrupt.MTIP)).toBe(false);
    expect(clock.deadline).toBe(79n);
  });

  it("updates MTIP on an unsigned comparison and when mtime wraps", () => {
    const clock = setup();
    const { clint, pending } = clock;
    clint.store(timeHigh, 4, 0xffff_ffff);
    clint.store(timeLow, 4, 0xffff_fffe);
    expect(clock.deadline).toBe(10n);
    expect(pending.get(MachineInterrupt.MTIP)).toBe(false);
    clock.advanceTo(10n);
    expect(clint.readTime()).toBe(0xffff_ffff_ffff_ffffn);
    expect(pending.get(MachineInterrupt.MTIP)).toBe(true);
    expect(clock.deadline).toBe(20n);
    clock.advanceTo(20n);
    expect(clint.readTime()).toBe(0n);
    expect(pending.get(MachineInterrupt.MTIP)).toBe(false);
    expect(clock.deadline).toBe(20n + 10n * 0xffff_ffff_ffff_ffffn);
  });
});
