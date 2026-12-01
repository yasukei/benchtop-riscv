import * as f from "./fields.js";

const atomicOps = {
  0x00: "amoadd.w",
  0x01: "amoswap.w",
  0x02: "lr.w",
  0x03: "sc.w",
  0x04: "amoxor.w",
  0x08: "amoor.w",
  0x0c: "amoand.w",
  0x10: "amomin.w",
  0x14: "amomax.w",
  0x18: "amominu.w",
  0x1c: "amomaxu.w",
} as const;

export type AtomicOp = (typeof atomicOps)[keyof typeof atomicOps];
const atomicOpsByFunct5: Readonly<Partial<Record<number, AtomicOp>>> = atomicOps;

// Both callers have already checked the opcode. Bits 26:25 carry aq and rl.
export function decodeAtomicOp(word: number): AtomicOp | undefined {
  if (f.funct3(word) !== 2) return undefined;
  const op = atomicOpsByFunct5[word >>> 27];
  if (op === "lr.w" && f.rs2(word) !== 0) return undefined;
  return op;
}

export function atomicResult(
  op: Exclude<AtomicOp, "lr.w" | "sc.w">,
  old: number,
  source: number,
): number {
  switch (op) {
    case "amoswap.w":
      return source;
    case "amoadd.w":
      return old + source;
    case "amoxor.w":
      return old ^ source;
    case "amoand.w":
      return old & source;
    case "amoor.w":
      return old | source;
    case "amomin.w":
      return Math.min(old, source);
    case "amomax.w":
      return Math.max(old, source);
    case "amominu.w":
      return Math.min(old >>> 0, source >>> 0);
    case "amomaxu.w":
      return Math.max(old >>> 0, source >>> 0);
  }
}
