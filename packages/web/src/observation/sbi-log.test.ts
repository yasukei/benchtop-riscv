import { defaultObservationMask, ObservationKind } from "@benchtop-riscv/core";
import type { ObservationBatch, ObservationEvent } from "@benchtop-riscv/core";
import { expect, it } from "vitest";
import { ObservationHistory } from "./history.js";
import { sbiLogPage } from "./sbi-log.js";

const { TrapEntry, TrapReturn, WfiWake } = ObservationKind;
const epc = 0xc0000000;
const preservedA1 = 0x12345678;

function call(sequence: bigint, eid = 0x10) {
  return {
    kind: TrapEntry,
    sequence,
    attempt: 9007199254740993n + sequence,
    interrupt: false,
    cause: 9,
    previousPrivilege: 1,
    privilege: 3,
    epc,
    tval: 0,
    satp: 0,
    sscratch: 0,
    args: [0x54494d45, preservedA1, 0, 0, 0, 0, 3, eid],
  } as const satisfies ObservationEvent;
}

function returned(sequence: bigint, a0 = 0, a1 = 1) {
  return {
    kind: TrapReturn,
    sequence,
    attempt: 9007199254740993n + sequence,
    instruction: "mret",
    previousPrivilege: 3,
    privilege: 1,
    pc: epc + 4,
    satp: 0,
    sscratch: 0,
    a0,
    a1,
  } as const satisfies ObservationEvent;
}

function batch(
  nextSequence: bigint,
  entries: ObservationBatch["entries"] = [],
  dropped: ObservationBatch["dropped"] = {},
): ObservationBatch {
  return { generation: 1, nextSequence, entries, dropped };
}

it("pairs across batches with the firmware return even when raw trap history trims the call", () => {
  const history = new ObservationHistory(1);
  history.accept(batch(1n, [call(0n)]));
  const before = history.sbiSnapshot();
  history.accept(
    batch(3n, [
      { ...call(1n), cause: 7, interrupt: true, previousPrivilege: 3, args: undefined },
      { ...returned(2n), privilege: 3, pc: 0x80000000 },
    ]),
  );
  expect(history.sbiSnapshot()).toEqual(before);
  history.accept(batch(4n, [returned(3n)]));
  expect(history.sbiSnapshot().calls).toMatchObject([
    {
      name: "probe_extension",
      sequence: 0n,
      attempt: 9007199254740993n,
      result: { error: "SBI_SUCCESS", value: "0x00000001" },
    },
  ]);
  expect(before.calls[0]?.result).toBeUndefined();
});

it.each([
  [65, '65 ("A")'],
  [0xffffffff, "-1 (no character available)"],
])("uses only a0 for legacy console_getchar with return word %i", (a0, value) => {
  const history = new ObservationHistory();
  history.accept(batch(2n, [call(0n, 2), returned(1n, a0, preservedA1)]));
  const [entry] = history.sbiSnapshot().calls;
  expect(entry?.name).toBe("console_getchar");
  expect(entry?.result).toEqual({ value });
});

it("ignores U-mode and M-mode ecalls and leaves a redirected SBI call without a result", () => {
  const history = new ObservationHistory();
  history.accept(
    batch(5n, [
      { ...call(0n), cause: 8, previousPrivilege: 0, privilege: 1 },
      { ...call(1n), cause: 11, previousPrivilege: 3 },
      call(2n),
      { ...returned(3n), pc: 0xc0001000 },
      returned(4n),
    ]),
  );
  expect(history.sbiSnapshot().calls).toMatchObject([{ sequence: 2n }]);
  expect(history.sbiSnapshot().calls[0]?.result).toBeUndefined();
});

it.each([TrapEntry, TrapReturn, WfiWake])(
  "uses the location and kind of a Worker drop (%i)",
  (kind) => {
    const history = new ObservationHistory();
    const dropped = { [kind]: 1n };
    history.accept(
      batch(
        5n,
        [
          call(0n),
          { kind: "gap", firstSequence: 1n, lastSequence: 1n, dropped },
          returned(2n),
          call(3n),
          returned(4n),
        ],
        dropped,
      ),
    );
    const snapshot = history.sbiSnapshot();
    expect(snapshot.droppedEntries).toBe(kind === TrapEntry ? 1n : 0n);
    expect(snapshot.droppedReturns).toBe(kind === TrapReturn ? 1n : 0n);
    expect(snapshot.calls[0]?.result?.error).toBe(kind === WfiWake ? "SBI_SUCCESS" : undefined);
    expect(snapshot.calls[1]?.result?.error).toBe("SBI_SUCCESS");
  },
);

it("ends pending pairings when trap observation changes and clears the log on reset", () => {
  const history = new ObservationHistory();
  const changedMask = 1 << TrapReturn;
  history.accept(batch(1n, [call(0n)]), {
    sequence: 1n,
    changedMask,
    mask: defaultObservationMask ^ changedMask,
  });
  history.accept(batch(1n), { sequence: 1n, changedMask, mask: defaultObservationMask });
  history.accept(batch(2n, [returned(1n)]));
  expect(history.sbiSnapshot().calls[0]?.result).toBeUndefined();

  history.accept({ ...batch(0n), generation: 2 });
  expect(history.accept(batch(3n, [call(2n)]))).toBe(false);
  expect(history.sbiSnapshot()).toEqual({
    calls: [],
    droppedEntries: 0n,
    droppedReturns: 0n,
    evicted: 0n,
  });
});

it("retains only the newest calls and counts the evictions", () => {
  const history = new ObservationHistory();
  history.accept(
    batch(
      513n,
      Array.from({ length: 513 }, (_, index) => call(BigInt(index))),
    ),
  );
  const { calls, evicted } = history.sbiSnapshot();
  expect(calls).toHaveLength(512);
  expect(calls[0]?.sequence).toBe(1n);
  expect(calls.at(-1)?.sequence).toBe(512n);
  expect(evicted).toBe(1n);
});

it.each([
  { total: 45, page: 0, first: 1, last: 40, hasOlder: true, hasNewer: false },
  { total: 45, page: 1, first: 41, last: 45, hasOlder: false, hasNewer: true },
  { total: 80, page: 1, first: 41, last: 80, hasOlder: false, hasNewer: true },
])(
  "shows calls $first–$last of $total in newest-first order on page $page",
  ({ total, page, first, last, hasOlder, hasNewer }) => {
    const history = new ObservationHistory();
    history.accept(
      batch(
        BigInt(total),
        Array.from({ length: total }, (_, index) => call(BigInt(index))),
      ),
    );
    const snapshot = history.sbiSnapshot();

    const { calls, ...range } = sbiLogPage(snapshot, page);

    expect(range).toEqual({ first, last, total, hasOlder, hasNewer });
    expect(calls.map(({ sequence }) => sequence)).toEqual(
      Array.from({ length: last - first + 1 }, (_, index) => BigInt(total - first - index)),
    );
    expect(snapshot.calls[0]?.sequence).toBe(0n);
    expect(snapshot.calls.at(-1)?.sequence).toBe(BigInt(total - 1));
  },
);
