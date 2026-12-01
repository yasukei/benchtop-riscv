import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { encodeR } from "./encoding.test-support.js";
import { program } from "./hart.test-support.js";

type Reference = (a: bigint, b: bigint) => bigint;

const unsigned = (value: bigint): bigint => BigInt.asUintN(32, value);
const instructions: readonly (readonly [string, number, Reference])[] = [
  ["mul", 0, (a, b) => a * b],
  ["mulh", 1, (a, b) => (a * b) >> 32n],
  ["mulhsu", 2, (a, b) => (a * unsigned(b)) >> 32n],
  ["mulhu", 3, (a, b) => (unsigned(a) * unsigned(b)) >> 32n],
  ["div", 4, (a, b) => (b === 0n ? -1n : a / b)],
  ["divu", 5, (a, b) => (b === 0n ? -1n : unsigned(a) / unsigned(b))],
  ["rem", 6, (a, b) => (b === 0n ? a : a % b)],
  ["remu", 7, (a, b) => (b === 0n ? a : unsigned(a) % unsigned(b))],
];

const minSigned = -0x80000000;
const edgeOperands = [0, -1, minSigned, 0x7fffffff, 0xffff, 0x10000];

function execute(funct3: number, a: number, b: number): number {
  const { hart, bus } = program([encodeR(0x33, funct3, 1, 3, 1, 2)]);
  hart.x[1] = a;
  hart.x[2] = b;
  hart.step();
  expect(hart.instret).toBe(1);
  expect(hart.pc).toBe(bus.base + 4);
  return hart.x[3]!;
}

describe("RV32M arithmetic", () => {
  it.each(instructions)("%s agrees with a BigInt reference", (_name, funct3, reference) => {
    const operand = fc.oneof(fc.integer(), fc.constantFrom(...edgeOperands));
    fc.assert(
      fc.property(operand, operand, (a, b) => {
        const expected = BigInt.asIntN(32, reference(BigInt(a), BigInt(b)));
        expect(execute(funct3, a, b)).toBe(Number(expected));
      }),
      {
        numRuns: 500,
        examples: edgeOperands.flatMap((a) => edgeOperands.map((b): [number, number] => [a, b])),
      },
    );
  });

  it.each([
    ["div", 4, -1, minSigned],
    ["divu", 5, -1, 0],
    ["rem", 6, minSigned, 0],
    ["remu", 7, minSigned, minSigned],
  ] as const)(
    "%s handles zero and the signed overflow operand pair",
    (_name, funct3, zero, pair) => {
      expect(execute(funct3, minSigned, 0)).toBe(zero);
      expect(execute(funct3, minSigned, -1)).toBe(pair);
    },
  );
});
