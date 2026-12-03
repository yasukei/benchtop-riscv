import { BusError } from "@benchtop-riscv/core";
import { describe, expect, it, vi } from "vitest";
import { decode } from "./decode.js";
import { disassemble } from "./disassemble.js";
import { encodeI, encodeR } from "./encoding.test-support.js";
import { program, readTrapState } from "./hart.test-support.js";

const atomic = (funct5: number, rs2 = 2, ordering = 0, funct3 = 2) =>
  encodeR(0x2f, funct3, funct5 * 4 + ordering, 3, 1, rs2);
const lr = atomic(0x02, 0);
const sc = atomic(0x03);
const swap = atomic(0x01);

function fixture(words: readonly number[], direct = true) {
  const { hart, bus } = program(words, direct);
  const address = bus.base + 0x80;
  hart.x[1] = address;
  hart.x[2] = 17;
  bus.view.setUint32(0x80, 23, true);
  return { hart, bus, address };
}

describe("word AMOs", () => {
  const signBit = 0x8000_0000;
  const maxSigned = 0x7fff_ffff;

  it.each([
    ["swap", 0x01, 7, 10, 10],
    ["add with wraparound", 0x00, 0xffff_ffff, 2, 1],
    ["xor", 0x04, 0x3c, 0xa5, 0x99],
    ["and", 0x0c, 0x3c, 0xa5, 0x24],
    ["or", 0x08, 0x3c, 0xa5, 0xbd],
    ["signed min", 0x10, signBit, maxSigned, signBit],
    ["signed min (reversed)", 0x10, maxSigned, signBit, signBit],
    ["signed max", 0x14, signBit, maxSigned, maxSigned],
    ["signed max (reversed)", 0x14, maxSigned, signBit, maxSigned],
    ["unsigned min", 0x18, signBit, maxSigned, maxSigned],
    ["unsigned min (reversed)", 0x18, maxSigned, signBit, maxSigned],
    ["unsigned max", 0x1c, signBit, maxSigned, signBit],
    ["unsigned max (reversed)", 0x1c, maxSigned, signBit, signBit],
  ] as const)("executes %s through the direct RAM window", (_name, op, old, source, result) => {
    const { hart, bus } = fixture([atomic(op, 2, 3)]);
    bus.view.setUint32(0x80, old, true);
    hart.x[2] = source;
    hart.step();

    expect(hart.instret).toBe(1);
    expect(hart.x[3]! >>> 0).toBe(old);
    expect(bus.view.getUint32(0x80, true)).toBe(result);
    expect(bus.loads).toEqual([]);
    expect(bus.stores).toEqual([]);
  });

  it("loads and stores one word through the bus outside the RAM window", () => {
    const { hart, bus } = fixture([swap]);
    const address = bus.base + 0xc0;
    hart.x[1] = address;
    bus.view.setUint32(0xc0, 0xfedc_ba98, true);
    hart.step();

    expect(hart.x[3]! >>> 0).toBe(0xfedc_ba98);
    expect(bus.loads).toEqual([{ address, size: 4 }]);
    expect(bus.stores).toEqual([{ address, size: 4, value: 17 }]);
    expect(bus.view.getUint32(0xc0, true)).toBe(17);
  });
});

describe("word reservations", () => {
  it("returns 1 without any data access when no reservation exists", () => {
    const { hart, bus } = fixture([sc], false);
    hart.step();

    expect(hart.instret).toBe(1);
    expect(hart.x[3]).toBe(1);
    expect(bus.view.getUint32(0x80, true)).toBe(23);
    expect(bus.loads).toEqual([{ address: bus.base, size: 4 }]);
    expect(bus.stores).toEqual([]);
  });

  it("loads the reserved word and permits exactly one successful store", () => {
    const { hart, bus } = fixture([atomic(0x02, 0, 2), atomic(0x03, 2, 1), sc]);
    hart.step();
    expect(hart.x[3]).toBe(23);
    hart.step();
    expect(hart.x[3]).toBe(0);
    expect(bus.view.getUint32(0x80, true)).toBe(17);

    hart.x[2] = 99;
    hart.step();
    expect(hart.x[3]).toBe(1);
    expect(bus.view.getUint32(0x80, true)).toBe(17);
  });

  it("clears the original reservation on an SC to a different word", () => {
    const { hart, bus, address } = fixture([lr, sc, sc], false);
    hart.step();
    hart.x[1] = address + 4;
    hart.step();
    expect(hart.x[3]).toBe(1);

    hart.x[1] = address;
    hart.step();
    expect(hart.x[3]).toBe(1);
    expect(bus.stores).toEqual([]);
  });

  it.each([
    ["first", 0, 1, 23],
    ["second", 4, 0, 17],
  ] as const)("after two LRs, checks an SC to the %s word", (_name, offset, status, result) => {
    const { hart, bus, address } = fixture([lr, lr, sc]);
    hart.step();
    bus.view.setUint32(0x84, 31, true);
    hart.x[1] = address + 4;
    hart.step();
    expect(hart.x[3]).toBe(31);

    hart.x[1] = address + offset;
    hart.step();
    expect(hart.x[3]).toBe(status);
    expect(bus.view.getUint32(0x80 + offset, true)).toBe(result);
  });

  it("clears the reservation on reset", () => {
    const { hart, bus, address } = fixture([lr, sc]);
    hart.step();
    hart.reset(bus.base + 4);
    hart.x[1] = address;
    hart.step();

    expect(hart.x[3]).toBe(1);
    expect(bus.view.getUint32(0x80, true)).toBe(23);
  });

  it("preserves the reservation across trap entry and mret", () => {
    const { hart, bus } = fixture([
      encodeI(0x73, 1, 0, 4, 0x305), // csrw mtvec,x4
      lr,
      0x00000073, // ecall
      sc,
      encodeI(0x73, 1, 0, 5, 0x341), // csrw mepc,x5
      0x30200073, // mret
    ]);
    hart.x[4] = bus.base + 16;
    hart.x[5] = bus.base + 12;
    hart.run(3);
    expect(hart.pc).toBe(bus.base + 16);
    hart.run(2);
    expect(hart.pc).toBe(bus.base + 12);
    hart.step();

    expect(hart.x[3]).toBe(0);
    expect(bus.view.getUint32(0x80, true)).toBe(17);
  });
});

describe("atomic instruction traps", () => {
  it("traps on an unmapped SC without a reservation or a target access", () => {
    const { hart, bus } = fixture([sc], false);
    const address = 0x2000;
    hart.x[1] = address;
    hart.x[3] = 99;
    hart.step();

    expect(hart.pc).toBe(0);
    expect(hart.x[3]).toBe(99);
    expect(hart.instret).toBe(0);
    expect(bus.loads).toEqual([{ address: bus.base, size: 4 }]);
    expect(bus.stores).toEqual([]);
    expect(readTrapState(hart, bus)).toMatchObject({ mepc: bus.base, mcause: 7, mtval: address });
  });

  it.each([
    ["lr.w", lr, 4],
    ["sc.w", sc, 6],
    ["amoswap.w", swap, 6],
  ] as const)("%s traps before accessing a misaligned word", (_name, word, cause) => {
    const { hart, bus, address } = fixture([word], false);
    hart.x[1] = address + 2;
    hart.x[3] = 99;
    hart.step();

    expect(hart.x[3]).toBe(99);
    expect(hart.instret).toBe(0);
    expect(bus.loads).toEqual([{ address: bus.base, size: 4 }]);
    expect(bus.stores).toEqual([]);
    expect(readTrapState(hart, bus)).toMatchObject({
      mepc: bus.base,
      mcause: cause,
      mtval: address + 2,
    });
  });

  it.each([
    ["lr.w", lr, 5],
    ["amoswap.w", swap, 7],
  ] as const)("%s reports the correct exception for an unmapped read", (_name, word, cause) => {
    const { hart, bus } = fixture([word]);
    const address = 0x8000_0000;
    hart.x[1] = address;
    hart.x[3] = 99;
    hart.step();

    expect(hart.x[3]).toBe(99);
    expect(hart.instret).toBe(0);
    expect(bus.loads).toEqual([{ address, size: 4 }]);
    expect(bus.stores).toEqual([]);
    expect(readTrapState(hart, bus)).toMatchObject({
      mepc: bus.base,
      mcause: cause,
      mtval: address,
    });
  });

  it("leaves rd unchanged when the AMO read succeeds but its write faults", () => {
    const { hart, bus, address } = fixture([swap], false);
    const store = vi.spyOn(bus, "store").mockImplementation(() => {
      throw new BusError(address, "store");
    });
    hart.x[3] = 99;
    hart.step();

    expect(bus.loads).toEqual([
      { address: bus.base, size: 4 },
      { address, size: 4 },
    ]);
    expect(store).toHaveBeenCalledWith(address, 4, 17);
    expect(hart.x[3]).toBe(99);
    expect(hart.instret).toBe(0);
    expect(readTrapState(hart, bus)).toMatchObject({ mepc: bus.base, mcause: 7, mtval: address });
  });

  it.each(["misaligned", "bus fault"] as const)("clears the reservation on an SC %s", (fault) => {
    const { hart, bus, address } = fixture([lr, sc, sc], false);
    const store = vi.spyOn(bus, "store").mockImplementationOnce(() => {
      throw new BusError(address, "store");
    });
    hart.step();
    if (fault === "misaligned") hart.x[1] = address + 2;
    hart.step();

    expect(hart.x[3]).toBe(23);
    expect(hart.instret).toBe(1);
    const trap = readTrapState(hart, bus);
    if (fault === "misaligned") {
      expect(store).not.toHaveBeenCalled();
      expect(trap).toMatchObject({ mepc: bus.base + 4, mcause: 6, mtval: address + 2 });
    } else {
      expect(store).toHaveBeenCalledWith(address, 4, 17);
      expect(trap).toMatchObject({ mepc: bus.base + 4, mcause: 7, mtval: address });
    }

    store.mockRestore();
    hart.pc = bus.base + 8;
    hart.x[1] = address;
    hart.step();
    expect(hart.x[3]).toBe(1);
    expect(bus.stores).toEqual([]);
    expect(bus.view.getUint32(0x80, true)).toBe(23);
  });

  it.each([
    ["unimplemented width", atomic(0x00, 2, 0, 3)],
    ["lr.w with rs2 set", atomic(0x02)],
    ["unimplemented operation", atomic(0x05)],
  ] as const)("rejects %s in the decoder and hart", (_name, word) => {
    expect(decode(word)).toEqual({ op: "illegal", word });
    const { hart, bus } = fixture([word], false);
    hart.step();

    expect(hart.instret).toBe(0);
    expect(bus.loads).toEqual([{ address: bus.base, size: 4 }]);
    expect(bus.stores).toEqual([]);
    expect(readTrapState(hart, bus)).toMatchObject({ mepc: bus.base, mcause: 2, mtval: word });
  });
});

describe("atomic ordering in disassembly", () => {
  it.each([
    [0, false, false, ""],
    [1, false, true, ".rl"],
    [2, true, false, ".aq"],
    [3, true, true, ".aqrl"],
  ] as const)("preserves aq and rl for ordering bits %i", (bits, aq, rl, suffix) => {
    const word = atomic(0x03, 2, bits);
    expect(decode(word)).toEqual({ op: "sc.w", rd: 3, rs1: 1, rs2: 2, aq, rl });
    expect(disassemble(word)).toBe(`sc.w${suffix}\tgp,sp,(ra)`);
    const load = atomic(0x02, 0, bits);
    expect(decode(load)).toEqual({ op: "lr.w", rd: 3, rs1: 1, aq, rl });
    expect(disassemble(load)).toBe(`lr.w${suffix}\tgp,(ra)`);
  });
});
