import { ObservationKind } from "@benchtop-riscv/core";
import { describe, expect, it } from "vitest";
import { ObservationRecorder } from "./recorder.js";

const { TrapEntry, TrapReturn, SatpWrite, WfiWait, WfiWake } = ObservationKind;

describe("ObservationRecorder", () => {
  it("keeps the first and newest records per group and locates each loss among other kinds", () => {
    const recorder = new ObservationRecorder(2);
    const { onTrapEntry, onTrapReturn, onSatpWrite, onWfiWait } = recorder.observer;
    const trapReturn = () => onTrapReturn!(0n, 0, "mret", 3, 1, 0x8000_0004, 0, 0, 0, 0);
    onTrapEntry!(0n, 0, false, 9, 0, 0x8000_0000, 1, 3, 0, 0, 10, 11, 12, 13, 14, 15, 16, 17);
    trapReturn();
    onSatpWrite!(0n, 0, 3, 0, 1);
    trapReturn();
    onSatpWrite!(0n, 0, 3, 1, 2);
    trapReturn();
    onWfiWait!(0n, 0, 3, 0x8000_0004);
    trapReturn();
    const batch = recorder.drain(1);
    expect(structuredClone(batch)).toMatchObject({
      generation: 1,
      nextSequence: 8n,
      dropped: { [TrapReturn]: 3n },
      entries: [
        { kind: TrapEntry, sequence: 0n, attempt: 0n, args: [10, 11, 12, 13, 14, 15, 16, 17] },
        { kind: "gap", firstSequence: 1n, lastSequence: 1n, dropped: { [TrapReturn]: 1n } },
        { kind: SatpWrite, sequence: 2n, attempt: 0n },
        { kind: "gap", firstSequence: 3n, lastSequence: 3n, dropped: { [TrapReturn]: 1n } },
        { kind: SatpWrite, sequence: 4n, attempt: 0n },
        { kind: "gap", firstSequence: 5n, lastSequence: 5n, dropped: { [TrapReturn]: 1n } },
        { kind: WfiWait, sequence: 6n, attempt: 0n },
        { kind: TrapReturn, sequence: 7n, attempt: 0n },
      ],
    });
    expect(batch.entries).toHaveLength(8);
    expect(recorder.drain(1)).toEqual({
      generation: 1,
      entries: [],
      dropped: {},
      nextSequence: 8n,
    });
    onTrapEntry!(0n, 1, true, 7, 0, 0x8000_0004, 1, 3, 0, 0);
    const next = recorder.drain(1);
    expect(next.entries[0]).toMatchObject({ kind: TrapEntry, sequence: 8n, interrupt: true });
    expect(next.entries[0]).not.toHaveProperty("args");
    expect(batch.entries[0]).toHaveProperty("args");
  });

  it("moves losses before the replacement when consecutive events evict the tail", () => {
    const recorder = new ObservationRecorder(2);
    const write = recorder.observer.onSatpWrite!;
    for (const start of [0n, 4n]) {
      for (let attempt = 0; attempt < 4; attempt++) write(start, attempt, 3, 0, 0);
      expect(recorder.drain(1)).toMatchObject({
        nextSequence: start + 4n,
        dropped: { [SatpWrite]: 2n },
        entries: [
          { kind: SatpWrite, sequence: start },
          {
            kind: "gap",
            firstSequence: start + 1n,
            lastSequence: start + 2n,
            dropped: { [SatpWrite]: 2n },
          },
          { kind: SatpWrite, sequence: start + 3n },
        ],
      });
    }
  });

  it("merges adjacent losses from different groups and keeps exact attempt epochs", () => {
    const recorder = new ObservationRecorder(2);
    const epoch = 2n ** 60n;
    const { onSatpWrite, onWfiWake, onWfiWait } = recorder.observer;
    onWfiWait!(epoch, 0, 3, 0x8000_0004);
    onSatpWrite!(epoch, 1, 3, 0, 1);
    onWfiWake!(epoch, 2, 3, 0x8000_0004);
    onSatpWrite!(epoch, 3, 3, 1, 2);
    onWfiWait!(epoch, 4, 3, 0x8000_0008);
    onSatpWrite!(epoch, 5, 3, 2, 3);
    expect(recorder.drain(1)).toEqual({
      generation: 1,
      nextSequence: 6n,
      dropped: { [WfiWake]: 1n, [SatpWrite]: 1n },
      entries: [
        { kind: WfiWait, sequence: 0n, attempt: epoch, privilege: 3, pc: 0x8000_0004 },
        {
          kind: SatpWrite,
          sequence: 1n,
          attempt: epoch + 1n,
          privilege: 3,
          oldValue: 0,
          newValue: 1,
        },
        {
          kind: "gap",
          firstSequence: 2n,
          lastSequence: 3n,
          dropped: { [WfiWake]: 1n, [SatpWrite]: 1n },
        },
        { kind: WfiWait, sequence: 4n, attempt: epoch + 4n, privilege: 3, pc: 0x8000_0008 },
        {
          kind: SatpWrite,
          sequence: 5n,
          attempt: epoch + 5n,
          privilege: 3,
          oldValue: 2,
          newValue: 3,
        },
      ],
    });
  });
});
