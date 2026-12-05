import { defaultObservationMask, ObservationKind } from "@benchtop-riscv/core";
import type { ObservationBatch, ObservationEvent } from "@benchtop-riscv/core";
import { expect, it } from "vitest";
import { ObservationHistory } from "./history.js";

const { SatpWrite, WfiWake, WfiWait } = ObservationKind;
const wfiMask = (1 << WfiWake) | (1 << WfiWait);
const satpMask = 1 << SatpWrite;

function batch(
  nextSequence: bigint,
  entries: ObservationBatch["entries"] = [],
  dropped: ObservationBatch["dropped"] = {},
): ObservationBatch {
  return { generation: 1, nextSequence, entries, dropped };
}

const wait = (sequence: bigint) =>
  ({
    kind: WfiWait,
    sequence,
    attempt: sequence,
    privilege: 1,
    pc: 0x8000_0000,
  }) as const satisfies ObservationEvent;

const wake = (sequence: bigint): ObservationEvent => ({ ...wait(sequence), kind: WfiWake });

const satp = (sequence: bigint): ObservationEvent => ({
  kind: SatpWrite,
  sequence,
  attempt: sequence,
  privilege: 1,
  oldValue: 0,
  newValue: 1,
});

it("coalesces coverage changes across an interval and preserves gaps when old records are trimmed", () => {
  const history = new ObservationHistory(2);
  history.accept(batch(3n, [wait(0n), satp(1n), wake(2n)]));
  history.accept(batch(3n), { mask: 0, changedMask: defaultObservationMask, sequence: 3n });
  history.accept(batch(3n), { mask: wfiMask, changedMask: wfiMask, sequence: 3n });
  const dropped = { [WfiWake]: 1n };
  history.accept(
    batch(
      6n,
      [wait(3n), { kind: "gap", firstSequence: 4n, lastSequence: 4n, dropped }, wake(5n)],
      dropped,
    ),
  );
  history.accept(batch(6n), { mask: wfiMask | satpMask, changedMask: satpMask, sequence: 6n });

  const first = history.snapshot();
  expect(first).toEqual({
    generation: 1,
    mask: wfiMask | satpMask,
    nextSequence: 6n,
    dropped,
    entries: [
      {
        kind: "discontinuity",
        firstSequence: 0n,
        nextSequence: 1n,
        dropped: {},
        trimmedMask: 1 << WfiWait,
        changedMask: 0,
      },
      satp(1n),
      {
        kind: "discontinuity",
        firstSequence: 2n,
        nextSequence: 3n,
        dropped: {},
        trimmedMask: 1 << WfiWake,
        changedMask: defaultObservationMask,
      },
      wait(3n),
      {
        kind: "discontinuity",
        firstSequence: 4n,
        nextSequence: 5n,
        dropped,
        trimmedMask: 0,
        changedMask: 0,
      },
      wake(5n),
      {
        kind: "discontinuity",
        firstSequence: 6n,
        nextSequence: 6n,
        dropped: {},
        trimmedMask: 0,
        changedMask: satpMask,
      },
    ],
  });
  history.accept(batch(8n, [satp(6n), satp(7n)]));
  expect(history.snapshot().entries).toMatchObject([
    {
      kind: "discontinuity",
      firstSequence: 0n,
      nextSequence: 3n,
      changedMask: defaultObservationMask,
      trimmedMask: wfiMask | satpMask,
    },
    { kind: WfiWait, sequence: 3n },
    { kind: "discontinuity", dropped },
    { kind: WfiWake, sequence: 5n },
    { kind: "discontinuity", changedMask: satpMask },
    { kind: SatpWrite, sequence: 6n },
    { kind: SatpWrite, sequence: 7n },
  ]);
  expect(first.entries[1]).toEqual(satp(1n));
});

it("coalesces repeated arming changes before any event and rejects stale batches", () => {
  const history = new ObservationHistory(2);
  for (let i = 0; i < 50; i++) {
    history.accept(batch(0n), { mask: 0, changedMask: defaultObservationMask, sequence: 0n });
    history.accept(batch(0n), { mask: wfiMask, changedMask: wfiMask, sequence: 0n });
  }
  expect(history.snapshot().entries).toMatchObject([
    {
      kind: "discontinuity",
      changedMask: defaultObservationMask,
      firstSequence: 0n,
      nextSequence: 0n,
    },
  ]);
  expect(history.accept(batch(1n, [wait(0n)]))).toBe(true);
  expect(history.accept(batch(1n, [wait(0n)]))).toBe(false);
  expect(history.accept({ ...batch(0n), generation: 2 })).toBe(true);
  expect(history.accept(batch(1n, [wait(0n)]))).toBe(false);
  expect(history.snapshot()).toEqual({
    generation: 2,
    mask: wfiMask,
    nextSequence: 0n,
    entries: [],
    dropped: {},
  });
});

it("keeps a larger shared history for trap entries and returns", () => {
  const history = new ObservationHistory();
  const { TrapEntry, TrapReturn } = ObservationKind;
  const entry = (sequence: bigint): ObservationEvent => ({
    kind: TrapEntry,
    sequence,
    attempt: sequence,
    interrupt: false,
    cause: 8,
    previousPrivilege: 0,
    privilege: 1,
    epc: 0,
    tval: 0,
    satp: 0,
    sscratch: 0,
  });
  const trapReturn = (sequence: bigint): ObservationEvent => ({
    kind: TrapReturn,
    sequence,
    attempt: sequence,
    instruction: "sret",
    previousPrivilege: 1,
    privilege: 0,
    pc: 4,
    satp: 0,
    sscratch: 0,
    a0: 0,
    a1: 0,
  });

  const entries = [entry(0n), trapReturn(1n), satp(2n)];
  for (let i = 0; i < 8192; i++) {
    const sequence = BigInt(entries.length);
    entries.push(entry(sequence), trapReturn(sequence + 1n));
  }
  for (let i = 0; i < 2048; i++) entries.push(satp(BigInt(entries.length)));

  history.accept(batch(BigInt(entries.length), entries));
  const snapshot = history.snapshot();
  const retained = snapshot.entries.filter((record) => record.kind !== "discontinuity");
  expect(retained.filter(({ kind }) => kind === TrapEntry || kind === TrapReturn)).toHaveLength(
    16384,
  );
  expect(retained.filter(({ kind }) => kind === SatpWrite)).toHaveLength(2048);
  expect(retained.slice(0, 2)).toEqual([entry(3n), trapReturn(4n)]);
  expect(snapshot.entries[0]).toMatchObject({
    kind: "discontinuity",
    firstSequence: 0n,
    nextSequence: 3n,
    trimmedMask: (1 << TrapEntry) | (1 << TrapReturn) | satpMask,
  });
  expect(snapshot.dropped).toEqual({});
});
