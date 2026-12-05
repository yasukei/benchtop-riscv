import { defaultObservationMask, ObservationKind } from "@benchtop-riscv/core";
import type { ObservationBatch, ObservationEvent } from "@benchtop-riscv/core";
import { expect, it } from "vitest";
import { SyscallLog } from "./syscall-log.js";

const { TrapEntry, TrapReturn, SatpWrite } = ObservationKind;
const pc = 0x1000;
const task = 0xc000_0100;
const otherTask = 0xc000_0200;
const satp = 0x8048_0012;
const otherSatp = 0x8048_0013;
type Entry = Extract<ObservationEvent, { kind: typeof TrapEntry }>;
type Return = Extract<ObservationEvent, { kind: typeof TrapReturn }>;

function entry(sequence: bigint, number = 63, fields: Partial<Entry> = {}): Entry {
  return {
    kind: TrapEntry,
    sequence,
    attempt: 100n + sequence,
    interrupt: false,
    cause: 8,
    tval: 0,
    epc: pc,
    previousPrivilege: 0,
    privilege: 1,
    satp,
    sscratch: task,
    args: [0, 0x5000, 32, 0, 0, 0, 0, number],
    ...fields,
  };
}

function returned(sequence: bigint, a0: number, fields: Partial<Return> = {}): Return {
  return {
    kind: TrapReturn,
    sequence,
    attempt: 100n + sequence,
    instruction: "sret",
    previousPrivilege: 1,
    privilege: 0,
    pc: pc + 4,
    satp,
    sscratch: task,
    a0,
    a1: 0,
    ...fields,
  };
}

function batch(
  nextSequence: bigint,
  entries: ObservationBatch["entries"] = [],
  dropped: ObservationBatch["dropped"] = {},
): ObservationBatch {
  return { generation: 1, nextSequence, entries, dropped };
}

it("shows an unfinished call, then updates the same row on a normal return", () => {
  const log = new SyscallLog();
  log.accept(batch(1n, [entry(0n)]));
  const beforeReturn = log.snapshot();
  expect(beforeReturn.calls).toMatchObject([
    { name: "read", sequence: 0n, attempt: 100n, addressSpace: "0x00080012", result: "unfinished" },
  ]);
  log.accept(batch(2n, [returned(1n, 0xffff_fffc)]));
  expect(log.snapshot().calls).toMatchObject([{ sequence: 0n, result: "-4 EINTR" }]);
  expect(beforeReturn.calls[0]?.result).toBe("unfinished");
});

it.each([
  [196, "shmat"],
  [214, "brk"],
  [216, "mremap"],
  [222, "mmap2"],
])("formats address results for syscall %i (%s) and preserves errno", (number, name) => {
  const log = new SyscallLog();
  log.accept(
    batch(6n, [
      entry(0n, number),
      returned(1n, 0x0006_9000),
      entry(2n, number),
      returned(3n, 0x9579_6000),
      entry(4n, number),
      returned(5n, 0xffff_fff4),
    ]),
  );
  expect(log.snapshot().calls).toMatchObject([
    { name, result: "-12 ENOMEM" },
    { name, result: "0x95796000" },
    { name, result: "0x00069000" },
  ]);
});

it("pairs two interleaved tasks in different address spaces", () => {
  const log = new SyscallLog();
  log.accept(
    batch(4n, [
      entry(0n),
      entry(1n, 64, { sscratch: otherTask, satp: otherSatp }),
      returned(2n, 27),
      returned(3n, 16, { sscratch: otherTask, satp: otherSatp }),
    ]),
  );
  expect(log.snapshot().calls).toMatchObject([
    { sequence: 1n, name: "write", result: "16", addressSpace: "0x00080013" },
    { sequence: 0n, name: "read", result: "27", addressSpace: "0x00080012" },
  ]);
});

it("does not pair a CLONE_VM child's start with the parent call even at the same PC and satp", () => {
  const log = new SyscallLog();
  log.accept(batch(2n, [entry(0n, 220), returned(1n, 0, { sscratch: otherTask })]));
  expect(log.snapshot().calls).toMatchObject([{ name: "clone", result: "unfinished" }]);
  log.accept(batch(3n, [returned(2n, 42)]));
  expect(log.snapshot().calls).toMatchObject([{ name: "clone", result: "42" }]);
});

it("recognizes a successful execve and a signal handler return", () => {
  const log = new SyscallLog();
  log.accept(
    batch(4n, [
      entry(0n, 221),
      returned(1n, 0, { pc: 0x3000, satp: otherSatp }),
      entry(2n),
      returned(3n, 0, { pc: 0x4000 }),
    ]),
  );
  expect(log.snapshot().calls).toMatchObject([
    { name: "read", result: "returned elsewhere" },
    { name: "execve", result: "new program" },
  ]);
});

it.each([
  [93, "exit"],
  [94, "exit_group"],
])("finishes syscall %i at entry", (number, name) => {
  const log = new SyscallLog();
  log.accept(batch(1n, [entry(0n, number)]));
  expect(log.snapshot().calls).toMatchObject([{ name, result: "does not return" }]);
  log.accept(batch(2n, [returned(1n, 42)]));
  expect(log.snapshot().calls).toHaveLength(1);
  expect(log.snapshot().calls[0]?.result).toBe("does not return");
});

it("finishes all pending calls at an interior trap gap before processing later returns", () => {
  const log = new SyscallLog();
  const dropped = { [TrapReturn]: 1n };
  log.accept(batch(1n, [entry(0n)]));
  log.accept(
    batch(
      6n,
      [
        entry(1n, 56, { sscratch: otherTask }),
        { kind: "gap", firstSequence: 2n, lastSequence: 2n, dropped },
        returned(3n, 0, { sscratch: otherTask }),
        entry(4n, 57, { sscratch: otherTask }),
        returned(5n, 0, { sscratch: otherTask }),
      ],
      dropped,
    ),
  );
  expect(log.snapshot()).toMatchObject({
    calls: [
      { sequence: 4n, result: "0" },
      { sequence: 1n, result: "unknown (events dropped)" },
      { sequence: 0n, result: "unknown (events dropped)" },
    ],
    droppedReturns: 1n,
  });
});

it("pairs across a gap affecting only non-trap events and ignores non-user ecalls", () => {
  const log = new SyscallLog();
  const dropped = { [SatpWrite]: 1n };
  log.accept(
    batch(
      5n,
      [
        entry(0n, 64, { cause: 9, previousPrivilege: 1, privilege: 3 }),
        entry(1n, 64, { cause: 11, previousPrivilege: 3, privilege: 3 }),
        entry(2n),
        { kind: "gap", firstSequence: 3n, lastSequence: 3n, dropped },
        returned(4n, 12),
      ],
      dropped,
    ),
  );
  expect(log.snapshot().calls).toMatchObject([{ sequence: 2n, result: "12" }]);
});

it("invalidates pending calls when trap recording changes and forgets them on generation clear", () => {
  const log = new SyscallLog();
  const changedMask = 1 << TrapReturn;
  log.accept(batch(1n, [entry(0n)]), {
    mask: defaultObservationMask & ~changedMask,
    changedMask,
    sequence: 1n,
  });
  log.accept(batch(2n, [entry(1n, 64, { sscratch: otherTask })]));
  expect(log.snapshot().calls).toMatchObject([
    { result: "unknown (events dropped)" },
    { result: "unknown (events dropped)" },
  ]);
  log.accept(batch(2n), { mask: defaultObservationMask, changedMask, sequence: 2n });
  log.accept(batch(3n, [entry(2n)]));
  expect(log.snapshot().calls[0]?.result).toBe("unfinished");

  log.accept({ ...batch(1n, [returned(0n, 12)]), generation: 2 });
  expect(log.snapshot()).toEqual({
    calls: [],
    droppedEntries: 0n,
    droppedReturns: 0n,
    evicted: 0n,
  });
});

it("bounds the log and cannot pair a return with an evicted pending call", () => {
  const log = new SyscallLog();
  const entries = Array.from({ length: 150 }, (_, index) =>
    entry(BigInt(index), 63, { sscratch: task + index }),
  );
  log.accept(batch(150n, entries));
  log.accept(batch(151n, [returned(150n, 10)]));
  const snapshot = log.snapshot();
  expect(snapshot.calls).toHaveLength(128);
  expect(snapshot.calls[0]?.sequence).toBe(149n);
  expect(snapshot.calls.at(-1)).toMatchObject({ sequence: 22n, result: "unfinished" });
  expect(snapshot.evicted).toBe(22n);
});
