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
