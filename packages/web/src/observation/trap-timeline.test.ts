import { defaultObservationMask, ObservationKind } from "@benchtop-riscv/core";
import type { ObservationEvent } from "@benchtop-riscv/core";
import { describe, expect, it } from "vitest";
import { ObservationHistory } from "./history.js";
import { formatTimelineEntry, timelinePage } from "./trap-timeline.js";

const { TrapEntry, TrapReturn, SatpWrite, WfiWait, WfiWake } = ObservationKind;
const rate = 100_000_000n;
const exception = {
  kind: TrapEntry,
  sequence: 1n,
  attempt: 100_000_002n,
  interrupt: false,
  cause: 8,
  epc: 0x1000,
  tval: 0,
  previousPrivilege: 0,
  privilege: 1,
  satp: 0,
  sscratch: 0,
} as const satisfies ObservationEvent;
const trapReturn = {
  kind: TrapReturn,
  sequence: 2n,
  attempt: 100_000_005n,
  instruction: "sret",
  previousPrivilege: 1,
  privilege: 0,
  pc: 0x1004,
  satp: 0,
  sscratch: 0,
  a0: 0,
  a1: 0,
} as const satisfies ObservationEvent;
const satp = {
  kind: SatpWrite,
  sequence: 3n,
  attempt: 100_000_010n,
  privilege: 1,
  oldValue: 0,
  newValue: 0x8000_0001,
} as const satisfies ObservationEvent;
const wait = {
  kind: WfiWait,
  sequence: 4n,
  attempt: 100_000_014n,
  privilege: 1,
  pc: 0x8000_2000,
} as const satisfies ObservationEvent;
const wake = { ...wait, kind: WfiWake, sequence: 5n, attempt: 100_000_042n } as const;
const interrupt = {
  ...exception,
  sequence: 6n,
  attempt: wake.attempt,
  interrupt: true,
  cause: 7,
  previousPrivilege: 1,
  privilege: 3,
} as const;

describe("formatTimelineEntry", () => {
  it("formats exact virtual time, privilege transitions and trap values", () => {
    expect(formatTimelineEntry(exception, rate)).toMatchObject({
      sequence: "1",
      kind: "Exception",
      attempts: "100000002",
      seconds: "1.00000002 s",
      privilege: "U-mode → S-mode",
      name: "Environment call from U-mode",
      fields: { epc: "0x00001000", tval: "0x00000000" },
    });
    expect(formatTimelineEntry(interrupt, rate)).toMatchObject({
      kind: "Interrupt",
      name: "Machine timer interrupt",
      privilege: "S-mode → M-mode",
    });
    expect(
      formatTimelineEntry({ ...exception, attempt: 123_456_789_000_000_001n }, rate).seconds,
    ).toBe("1234567890.00000001 s");
    expect(formatTimelineEntry({ ...exception, attempt: 15n }, 10n).seconds).toBe("1.50000000 s");
  });

  it("shows the resumed PC and explains both return instructions", () => {
    expect(formatTimelineEntry(trapReturn, rate)).toMatchObject({
      kind: "Trap return",
      name: "sret",
      explanation: expect.stringContaining("sepc"),
      privilege: "S-mode → U-mode",
      fields: { pc: "0x00001004" },
    });
    expect(
      formatTimelineEntry({ ...trapReturn, instruction: "mret", previousPrivilege: 3 }, rate),
    ).toMatchObject({
      name: "mret",
      explanation: expect.stringContaining("mepc"),
      privilege: "M-mode → U-mode",
    });
  });

  it("explains satp writes and both ends of a WFI wait", () => {
    expect(formatTimelineEntry(satp, rate)).toMatchObject({
      kind: "Address-space switch",
      name: "satp write",
      explanation: expect.stringContaining("root page table"),
      privilege: "S-mode → S-mode",
      fields: { satp: "0x00000000 → 0x80000001" },
    });
    expect(formatTimelineEntry(wait, rate)).toMatchObject({
      kind: "WFI wait",
      explanation: expect.stringContaining("wait for a locally enabled interrupt"),
      fields: { pc: "0x80002000" },
    });
    expect(formatTimelineEntry(wake, rate)).toMatchObject({
      kind: "WFI wake",
      explanation: expect.stringContaining("resumed execution"),
      fields: { pc: "0x80002000" },
    });
  });
});

describe("timelinePage", () => {
  it("filters by event kind and either side of the privilege transition", () => {
    const history = new ObservationHistory();
    history.accept({
      generation: 1,
      entries: [exception, trapReturn, satp, wait, wake, interrupt],
      dropped: {},
      nextSequence: 7n,
    });
    const snapshot = history.snapshot();
    const sequences = (filter: Parameters<typeof timelinePage>[1]) =>
      timelinePage(snapshot, filter, 0, rate).entries.map((entry) => entry.sequence);
    expect(sequences({})).toEqual(["1", "2", "3", "4", "5", "6"]);
    expect(sequences({ privilege: 0 })).toEqual(["1", "2"]);
    expect(sequences({ kind: "return", privilege: 0 })).toEqual(["2"]);
    expect(sequences({ kind: "interrupt", privilege: 0 })).toEqual([]);
    expect(sequences({ kind: "interrupt", privilege: 3 })).toEqual(["6"]);
    expect(sequences({ kind: "wake", privilege: 1 })).toEqual(["5"]);
  });

  it("marks gaps for the selected event kind and keeps global Worker drop totals", () => {
    const history = new ObservationHistory(2);
    const changedMask = 1 << TrapEntry;
    history.accept(
      {
        generation: 1,
        entries: [
          { ...interrupt, sequence: 0n },
          { ...wait, sequence: 1n },
          { kind: "gap", firstSequence: 2n, lastSequence: 3n, dropped: { [SatpWrite]: 2n } },
          { ...interrupt, sequence: 4n },
          { ...wait, sequence: 5n },
          { ...wake, sequence: 6n },
          {
            kind: "gap",
            firstSequence: 7n,
            lastSequence: 9n,
            dropped: { [WfiWake]: 2n, [TrapEntry]: 1n },
          },
        ],
        dropped: { [SatpWrite]: 2n, [WfiWake]: 2n, [TrapEntry]: 1n },
        nextSequence: 10n,
      },
      { mask: defaultObservationMask & ~changedMask, changedMask, sequence: 10n },
    );

    const snapshot = history.snapshot();
    const interrupts = timelinePage(snapshot, { kind: "interrupt" }, 0, rate);
    expect(interrupts.entries.map(({ sequence, gapBefore }) => [sequence, gapBefore])).toEqual([
      ["0", ""],
      ["4", ""],
    ]);
    expect(interrupts.trailingGap).toBe("Worker dropped 1 event · Observation settings changed");
    expect(interrupts.dropped).toBe(5n);
    expect(interrupts.dropCounts).toEqual([
      { label: "Trap entries", count: 1n },
      { label: "satp writes", count: 2n },
      { label: "WFI wakes", count: 2n },
    ]);
    expect(timelinePage(snapshot, { kind: "wake" }, 0, rate).trailingGap).toBe(
      "Worker dropped 2 events",
    );

    const byPrivilege = timelinePage(snapshot, { privilege: 3 }, 0, rate);
    expect(byPrivilege.entries[1]?.gapBefore).toBe(
      "Worker dropped 2 events · Older events were removed from browser history",
    );
    expect(byPrivilege.trailingGap).toBe("Worker dropped 3 events · Observation settings changed");
  });

  it("pages through bounded history in sequence order and counts only Worker drops", () => {
    const history = new ObservationHistory(105);
    history.accept({
      generation: 1,
      entries: [
        { kind: "gap", firstSequence: 0n, lastSequence: 6n, dropped: { [TrapEntry]: 7n } },
        ...Array.from({ length: 111 }, (_, index) => ({
          ...exception,
          sequence: BigInt(index + 7),
        })),
        { ...satp, sequence: 118n },
      ],
      dropped: { [TrapEntry]: 7n },
      nextSequence: 119n,
    });
    const snapshot = history.snapshot();
    const recent = timelinePage(snapshot, {}, 0, rate);
    expect(recent).toMatchObject({
      first: 7,
      last: 106,
      total: 106,
      lastPage: 1,
      dropped: 7n,
      dropCounts: [{ label: "Trap entries", count: 7n }],
    });
    expect(recent.entries).toHaveLength(100);
    expect(recent.entries[0]?.sequence).toBe("19");
    expect(recent.entries.at(-1)?.sequence).toBe("118");
    const older = timelinePage(snapshot, {}, 1, rate);
    expect(older.entries[0]?.gapBefore).toBe(
      "Worker dropped 7 events · Older events were removed from browser history",
    );
    expect(recent.entries[0]?.gapBefore).toBe("");
    expect(older.entries.map((entry) => entry.sequence)).toEqual([
      "13",
      "14",
      "15",
      "16",
      "17",
      "18",
    ]);
    const filtered = timelinePage(snapshot, { kind: "satp" }, 1, rate);
    expect(filtered).toMatchObject({ page: 0, lastPage: 0, dropped: 7n });
    expect(filtered.entries.map((entry) => entry.sequence)).toEqual(["118"]);
  });
});
