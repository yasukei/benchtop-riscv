import {
  defaultObservationMask,
  MachineInterrupt,
  mmioAccessMask,
  ObservedDevice,
  ObservationKind,
  pcSampleInterval,
  pcSampleMask,
} from "@benchtop-riscv/core";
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

it("bounds the sample group independently and preserves the weight of long waits", () => {
  const recorder = new ObservationRecorder(2);
  expect(recorder.observer.onPcSample).toBeUndefined();
  expect(recorder.observer.onWaitingSamples).toBeUndefined();
  recorder.setMask(defaultObservationMask | pcSampleMask);
  const { onPcSample, onWaitingSamples, onSatpWrite } = recorder.observer;
  const { PcSample } = ObservationKind;
  const epoch = 2n ** 52n;
  const count = 2 ** 38 + 17;
  onPcSample!(epoch, 0, 1, 0xc000_0004, true);
  onPcSample!(epoch, 4096, 3, 0x8000_0004, false);
  onSatpWrite!(epoch, 4097, 1, 0, 1);
  onWaitingSamples!(epoch, 8192, count);
  expect(recorder.drain(1)).toMatchObject({
    nextSequence: 4n,
    dropped: { [PcSample]: 1n },
    entries: [
      {
        kind: PcSample,
        sequence: 0n,
        attempt: epoch,
        waiting: false,
        privilege: 1,
        pc: 0xc000_0004,
        paged: true,
      },
      { kind: "gap", firstSequence: 1n, lastSequence: 1n, dropped: { [PcSample]: 1n } },
      { kind: SatpWrite, sequence: 2n },
      { kind: PcSample, sequence: 3n, attempt: epoch + 8192n, waiting: true, count },
    ],
  });
});

it("keeps a catch-up burst of profile samples without increasing the limits for other groups", () => {
  const recorder = new ObservationRecorder(undefined, defaultObservationMask | pcSampleMask);
  const { onPcSample, onSatpWrite } = recorder.observer;
  const count = Math.ceil(20_000_000 / pcSampleInterval);
  for (let index = 0; index < count; index++) {
    const attempt = index * pcSampleInterval;
    onPcSample!(0n, attempt, 3, 0x8000_0004, false);
    onSatpWrite!(0n, attempt, 1, 0, 1);
  }
  const batch = recorder.drain(1);
  expect(batch.dropped).toEqual({ [SatpWrite]: BigInt(count - 256) });
  expect(batch.entries.filter(({ kind }) => kind === ObservationKind.PcSample)).toHaveLength(count);
});

it("arms line changes by default and gives MMIO losses their own group", () => {
  const recorder = new ObservationRecorder(2);
  const { MmioAccess, InterruptLine } = ObservationKind;
  const attempt = 2n ** 60n + 5n;
  const device = ObservedDevice.Clint;
  const line = recorder.observer.onInterruptLine!;
  expect(recorder.observer.onMmioAccess).toBeUndefined();
  line(attempt, device, MachineInterrupt.MSIP, true, 0);
  expect(recorder.setMask(defaultObservationMask | mmioAccessMask)).toMatchObject({
    changedMask: mmioAccessMask,
    sequence: 1n,
  });
  const access = recorder.observer.onMmioAccess!;
  access(attempt, device, 0, 4, 0xffff_ffff, true);
  access(attempt, device, 0, 4, 1, false);
  line(attempt, device, MachineInterrupt.MSIP, false, 0);
  access(attempt + 1n, device, 0, 4, 0, false);
  expect(structuredClone(recorder.drain(1))).toEqual({
    generation: 1,
    nextSequence: 5n,
    dropped: { [MmioAccess]: 1n },
    entries: [
      {
        kind: InterruptLine,
        sequence: 0n,
        attempt,
        device,
        line: MachineInterrupt.MSIP,
        asserted: true,
        source: 0,
      },
      {
        kind: MmioAccess,
        sequence: 1n,
        attempt,
        device,
        offset: 0,
        size: 4,
        value: 0xffff_ffff,
        write: true,
      },
      { kind: "gap", firstSequence: 2n, lastSequence: 2n, dropped: { [MmioAccess]: 1n } },
      {
        kind: InterruptLine,
        sequence: 3n,
        attempt,
        device,
        line: MachineInterrupt.MSIP,
        asserted: false,
        source: 0,
      },
      {
        kind: MmioAccess,
        sequence: 4n,
        attempt: attempt + 1n,
        device,
        offset: 0,
        size: 4,
        value: 0,
        write: false,
      },
    ],
  });
  recorder.setMask(0);
  expect(recorder.observer.onMmioAccess).toBeUndefined();
  expect(recorder.observer.onInterruptLine).toBeUndefined();
});
