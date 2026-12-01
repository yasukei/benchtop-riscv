import { describe, expect, it } from "vitest";
import { BusError, MachineInterrupt, SupervisorInterrupt } from "@benchtop-riscv/core";
import type { InterruptLine } from "@benchtop-riscv/core";
import { Plic } from "./index.js";

const base = 0x0c00_0000;
const pending = 0x001000;
const machineEnable = 0x002000;
const supervisorEnable = 0x002080;
const machineThreshold = 0x200000;
const supervisorThreshold = 0x201000;
const machineClaim = 0x200004;
const supervisorClaim = 0x201004;
const { MEIP } = MachineInterrupt;
const { SEIP } = SupervisorInterrupt;

function setup(address = base) {
  const lines = new Map<InterruptLine, boolean>();
  const plic = new Plic(address, {
    setPending: (line, asserted) => lines.set(line, asserted),
    getAttemptCount: () => 0n,
    setDeadline: () => {},
  });
  return { plic, lines };
}

describe("PLIC", () => {
  it("filters each context by enable, priority and threshold for notification and claims", () => {
    const { plic, lines } = setup();
    const source = plic.source(10);
    source.setLevel(true);
    expect(plic.load(pending, 4)).toBe(1 << 10);
    expect(lines.get(MEIP)).toBe(false);
    expect(lines.get(SEIP)).toBe(false);

    plic.store(machineEnable, 4, 1 << 10);
    expect(lines.get(MEIP)).toBe(false); // Priority 0.
    expect(plic.load(machineClaim, 4)).toBe(0);

    plic.store(4 * 10, 4, 0xffff_ffff);
    expect(plic.load(4 * 10, 4)).toBe(7);
    expect(lines.get(MEIP)).toBe(true);
    expect(lines.get(SEIP)).toBe(false);
    expect(plic.load(supervisorClaim, 4)).toBe(0);

    plic.store(machineThreshold, 4, 0xffff_ffff);
    expect(plic.load(machineThreshold, 4)).toBe(7);
    expect(lines.get(MEIP)).toBe(false);
    expect(plic.load(machineClaim, 4)).toBe(0); // No polling through a maximum threshold.
    expect(plic.load(pending, 4)).toBe(1 << 10);

    plic.store(supervisorEnable, 4, 1 << 10);
    expect(lines.get(MEIP)).toBe(false);
    expect(lines.get(SEIP)).toBe(true);
    plic.store(machineThreshold, 4, 6);
    expect(lines.get(MEIP)).toBe(true);
    expect(lines.get(SEIP)).toBe(true);
    expect(plic.load(supervisorClaim, 4)).toBe(10);
    expect(plic.load(pending, 4)).toBe(0);
    expect(plic.load(machineClaim, 4)).toBe(0);
    expect(lines.get(MEIP)).toBe(false);
    expect(lines.get(SEIP)).toBe(false);
  });

  it("claims by descending priority and ascending ID across all three pending words", () => {
    const { plic } = setup();
    const sources = [
      [95, 2],
      [32, 3],
      [31, 3],
      [10, 1],
    ] as const;
    for (const [id, priority] of sources) {
      plic.store(4 * id, 4, priority);
      plic.source(id).setLevel(true);
    }
    plic.store(machineEnable, 4, 0x8000_0400);
    plic.store(machineEnable + 4, 4, 1);
    plic.store(machineEnable + 8, 4, 0x8000_0000);

    expect(plic.load(pending, 4)).toBe(0x8000_0400);
    expect(plic.load(pending + 4, 4)).toBe(1);
    expect(plic.load(pending + 8, 4)).toBe(0x8000_0000);
    expect(plic.load(machineClaim, 4)).toBe(31);
    expect(plic.load(pending, 4)).toBe(1 << 10);
    expect(plic.load(machineClaim, 4)).toBe(32);
    expect(plic.load(machineClaim, 4)).toBe(95);
    expect(plic.load(machineClaim, 4)).toBe(10);
    expect(plic.load(machineClaim, 4)).toBe(0);
  });

  it("keeps a request pending when the input goes low before claim", () => {
    const { plic, lines } = setup();
    plic.store(4 * 10, 4, 1);
    plic.store(machineEnable, 4, 1 << 10);
    const source = plic.source(10);

    source.setLevel(true);
    source.setLevel(false);
    expect(lines.get(MEIP)).toBe(true);
    expect(plic.load(pending, 4)).toBe(1 << 10);
    expect(plic.load(machineClaim, 4)).toBe(10);
    plic.store(machineClaim, 4, 10);
    expect(lines.get(MEIP)).toBe(false);
    expect(plic.load(machineClaim, 4)).toBe(0);
  });

  it("blocks new requests until completion and re-arms a still-high input", () => {
    const { plic, lines } = setup();
    plic.store(4 * 10, 4, 1);
    plic.store(machineEnable, 4, 1 << 10);
    const source = plic.source(10);
    source.setLevel(true);
    expect(plic.load(machineClaim, 4)).toBe(10);

    plic.store(machineClaim, 4, 0);
    plic.store(machineClaim, 4, 11);
    plic.store(machineClaim, 4, 96);
    source.setLevel(false);
    source.setLevel(true);
    expect(plic.load(pending, 4)).toBe(0);
    expect(plic.load(machineClaim, 4)).toBe(0);

    // The outstanding source is shared across contexts.
    plic.store(supervisorClaim, 4, 10);
    expect(plic.load(pending, 4)).toBe(1 << 10);
    expect(lines.get(MEIP)).toBe(true);
    expect(plic.load(machineClaim, 4)).toBe(10);
    source.setLevel(false);
    plic.store(machineClaim, 4, 10);
    expect(lines.get(MEIP)).toBe(false);
    expect(plic.load(machineClaim, 4)).toBe(0);
  });

  it("rejects an unaligned base address", () => {
    expect(() => setup(base + 2)).toThrow(RangeError);
  });

  it.each([
    [machineClaim, 1],
    [machineClaim, 2],
    [machineClaim - 2, 4],
  ] as const)("faults for an access at offset %i with width %i", (offset, size) => {
    const { plic } = setup();
    plic.store(4 * 10, 4, 1);
    plic.store(machineEnable, 4, 1 << 10);
    plic.source(10).setLevel(true);

    expect(() => plic.load(offset, size)).toThrow(new BusError(base + offset, "load"));
    expect(() => plic.store(offset, size, 10)).toThrow(new BusError(base + offset, "store"));
    expect(plic.load(machineClaim, 4)).toBe(10);
  });

  it("ignores writes to pending and reserved registers and reserves source zero", () => {
    const { plic } = setup();
    expect(plic.sourceCount).toBe(95);
    expect(() => plic.source(0)).toThrow(RangeError);
    expect(() => plic.source(96)).toThrow(RangeError);

    plic.store(machineEnable, 4, 0xffff_ffff);
    plic.store(supervisorEnable, 4, 0xffff_ffff);
    expect(plic.load(machineEnable, 4)).toBe(0xffff_fffe);
    expect(plic.load(supervisorEnable, 4)).toBe(0xffff_fffe);

    plic.source(10).setLevel(true);
    plic.store(pending, 4, 0xffff_ffff);
    expect(plic.load(pending, 4)).toBe(1 << 10);
    for (const offset of [0, 4 * 96, pending + 12, machineEnable + 12, supervisorClaim + 4]) {
      plic.store(offset, 4, 0xffff_ffff);
      expect(plic.load(offset, 4)).toBe(0);
    }
  });

  it("clears registers, input levels, outstanding requests and hart lines on reset", () => {
    const { plic, lines } = setup();
    const source = plic.source(10);
    plic.store(4 * 10, 4, 7);
    plic.store(4 * 11, 4, 7);
    plic.store(machineEnable, 4, (1 << 10) | (1 << 11));
    plic.store(supervisorEnable, 4, 1 << 11);
    plic.store(machineThreshold, 4, 1);
    plic.store(supervisorThreshold, 4, 2);
    source.setLevel(true);
    expect(plic.load(machineClaim, 4)).toBe(10);
    plic.source(11).setLevel(true);
    expect(lines.get(MEIP)).toBe(true);
    expect(lines.get(SEIP)).toBe(true);

    plic.reset();
    for (const offset of [
      4 * 10,
      4 * 11,
      pending,
      machineEnable,
      supervisorEnable,
      machineThreshold,
      supervisorThreshold,
      machineClaim,
      supervisorClaim,
    ]) {
      expect(plic.load(offset, 4)).toBe(0);
    }
    expect(lines.get(MEIP)).toBe(false);
    expect(lines.get(SEIP)).toBe(false);

    plic.store(machineClaim, 4, 10);
    expect(plic.load(pending, 4)).toBe(0);
    plic.store(4 * 10, 4, 1);
    plic.store(machineEnable, 4, 1 << 10);
    expect(plic.load(machineClaim, 4)).toBe(0);
    source.setLevel(true);
    expect(plic.load(machineClaim, 4)).toBe(10);
  });
});
