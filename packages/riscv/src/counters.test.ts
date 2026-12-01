import { describe, expect, it } from "vitest";
import { encodeI } from "./encoding.test-support.js";
import { program, readTrapState } from "./hart.test-support.js";

const csr = (address: number, funct3: number, rd: number, source: number) =>
  encodeI(0x73, funct3, rd, source, address);
const read = (address: number, rd: number) => csr(address, 2, rd, 0);
const write = (address: number, rs1: number) => csr(address, 1, 0, rs1);
const nop = 0x00000013;

describe("counters", () => {
  it.each(["ecall", "fetch fault"])("counts a trapping %s attempt only in mcycle", (trap) => {
    const { hart, bus } = program([nop, 0x00000073, read(0xb00, 3), read(0xb02, 4)]);
    hart.run(1);
    if (trap === "fetch fault") hart.pc = bus.base + bus.bytes.length;
    hart.step();
    expect(hart.pc).toBe(0);
    expect(hart.instret).toBe(1);

    hart.pc = bus.base + 8;
    hart.run(2);
    expect(hart.x[3]).toBe(2);
    expect(hart.x[4]).toBe(2); // nop and the preceding mcycle read
  });

  it.each([
    ["mcycle", 0xb00, 0xb80, 0xc00, 0xc80, 0xb02],
    ["minstret", 0xb02, 0xb82, 0xc02, 0xc82, 0xb00],
  ] as const)(
    "suppresses %s increments on writes to either half and wraps at 64 bits",
    (_name, low, high, shadowLow, shadowHigh, otherCounter) => {
      const words = [
        write(high, 1),
        read(high, 3),
        read(shadowHigh, 4),
        write(low, 1),
        write(high, 1),
        read(shadowLow, 5),
        read(shadowHigh, 6),
        read(low, 7),
        read(otherCounter, 8),
      ];
      const { hart } = program(words);
      hart.x[1] = -1;

      hart.run(words.length);
      expect(hart.x[3]).toBe(-1);
      expect(hart.x[4]).toBe(-1);
      expect(hart.x[5]).toBe(-1); // Both writes left the low half at 0xffffffff.
      expect(hart.x[6]).toBe(0); // The low-half shadow read wrapped the entire counter.
      expect(hart.x[7]).toBe(1);
      expect(hart.x[8]).toBe(words.length - 1);
      expect(hart.instret).toBe(words.length);
    },
  );

  it.each([
    ["mcycle", 0xb00],
    ["minstret", 0xb02],
  ] as const)(
    "suppresses %s increments only when the CSR operation requests a write",
    (_name, address) => {
      const { hart } = program([
        write(address, 1),
        csr(address, 2, 3, 2), // A nonzero rs1 field with a zero register value still writes.
        csr(address, 6, 4, 0), // A zero immediate suppresses the write.
        read(address, 5),
      ]);
      hart.x[1] = 42;

      hart.run(4);
      expect(hart.x[3]).toBe(42);
      expect(hart.x[4]).toBe(42);
      expect(hart.x[5]).toBe(43);
      expect(hart.instret).toBe(4);
    },
  );

  it("clears both halves and mcounteren on reset", () => {
    const { hart, bus } = program([
      write(0xb00, 1),
      write(0xb80, 1),
      write(0xb02, 1),
      write(0xb82, 1),
      write(0x306, 1),
      read(0xb00, 3),
      read(0xb02, 4),
      read(0xb80, 5),
      read(0xb82, 6),
      read(0x306, 7),
    ]);
    hart.x[1] = 1007;
    hart.run(5);
    hart.reset(bus.base + 20);
    expect(hart.instret).toBe(0);
    hart.run(5);
    expect(Array.from(hart.x.slice(3, 8))).toEqual([0, 1, 0, 0, 0]);
  });

  it.each([
    ["cycle", 0xc00, 1, 4],
    ["cycleh", 0xc80, 1, 0],
    ["instret", 0xc02, 4, 4],
    ["instreth", 0xc82, 4, 0],
  ] as const)(
    "gates U-mode %s reads on the matching mcounteren bit",
    (_name, address, enable, expected) => {
      const instruction = read(address, 3);
      for (const mask of [enable, 7 ^ enable]) {
        const { hart, bus } = program([
          csr(0x306, 5, 0, mask),
          csr(0x106, 5, 0, 7),
          write(0x341, 1),
          0x30200073, // mret to U-mode
          instruction,
        ]);
        const userPc = bus.base + 16;
        hart.x[1] = userPc;
        hart.x[3] = 42;
        hart.run(5);
        if (mask === enable) {
          expect(hart.pc).toBe(userPc + 4);
          expect(hart.x[3]).toBe(expected);
        } else {
          expect(hart.pc).toBe(0);
          expect(hart.x[3]).toBe(42);
          expect(readTrapState(hart, bus)).toMatchObject({
            mepc: userPc,
            mcause: 2,
            mtval: instruction,
            mstatus: 0,
          });
        }
      }
    },
  );

  it.each([0xc00, 0xc80, 0xc02, 0xc82])("rejects writes to read-only counter 0x%s", (address) => {
    const word = csr(address, 2, 3, 1); // x1 contains zero, with a write still requested.
    const { hart, bus } = program([word]);
    hart.x[3] = 42;
    hart.step();
    expect(hart.pc).toBe(0);
    expect(hart.x[3]).toBe(42);
    expect(hart.instret).toBe(0);
    expect(readTrapState(hart, bus)).toMatchObject({ mcause: 2, mtval: word });
  });
});

describe("time counters", () => {
  const timeSource = { readTime: () => 0x89ab_cdef_0123_4567n };

  it("reads both halves of the connected clock in M-mode with TM clear", () => {
    const { hart } = program([read(0xc01, 3), read(0xc81, 4)]);
    hart.connectTimeSource(timeSource);

    hart.run(2);
    expect(hart.x[3]).toBe(0x0123_4567);
    expect(hart.x[4]! >>> 0).toBe(0x89ab_cdef);
    expect(hart.instret).toBe(2);
  });

  it.each([
    [0xc01, 0x0123_4567],
    [0xc81, 0x89ab_cdef],
  ])("gates U-mode time CSR 0x%s on TM", (address, expected) => {
    const instruction = read(address, 3);
    for (const mask of [2, 5]) {
      const { hart, bus } = program([
        csr(0x306, 5, 0, mask),
        csr(0x106, 5, 0, 7),
        write(0x341, 1),
        0x30200073, // mret to U-mode
        instruction,
      ]);
      hart.connectTimeSource(timeSource);
      const userPc = bus.base + 16;
      hart.x[1] = userPc;
      hart.run(5);
      if (mask === 2) {
        expect(hart.pc).toBe(userPc + 4);
        expect(hart.x[3]! >>> 0).toBe(expected);
      } else {
        expect(hart.pc).toBe(0);
        expect(readTrapState(hart, bus)).toMatchObject({
          mepc: userPc,
          mcause: 2,
          mtval: instruction,
        });
      }
    }
  });

  it.each([0xc01, 0xc81])("rejects writes to time CSR 0x%s even with a source", (address) => {
    const instruction = csr(address, 2, 3, 1);
    const { hart, bus } = program([instruction]);
    hart.connectTimeSource(timeSource);
    hart.step();

    expect(hart.instret).toBe(0);
    expect(readTrapState(hart, bus)).toMatchObject({ mcause: 2, mtval: instruction });
  });
});
