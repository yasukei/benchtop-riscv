import {
  allObservationMask,
  defaultObservationMask,
  mmioAccessMask,
  ObservationKind,
  observationKinds,
  pcSampleMask,
} from "@benchtop-riscv/core";
import type {
  AccessSize,
  DeviceObserver,
  HartObserver,
  MachineObserver,
  ObservationArming,
  ObservationBatch,
  ObservationEvent,
  ObservationGap,
  ObservedDevice,
  ObservedInterruptLine,
  Privilege,
} from "@benchtop-riscv/core";
import { retentionGroup, retentionGroupCount } from "./retention.js";
import { SyscallCaptureSlots } from "./syscall-capture.js";
import type { ReadSyscallMemory } from "./syscall-capture.js";

const capacityPerGroup = 256;
// Allow for 100 ms between state messages and the virt Worker's 100 ms catch-up window.
const pcSampleCapacity = 8192;
const wordRange = 2 ** 32;
const wideWordRange = BigInt(wordRange);
const kindCount = observationKinds.length;
const payloadWidth = 17;

/** Fixed storage on the producer side. Only drain materializes event or gap objects. */
export class ObservationRecorder {
  readonly observer: MachineObserver = {};
  private mask = 0;
  private readonly groupCapacities: readonly number[];
  private readonly groupStarts: readonly number[];
  private readonly lengths = new Uint32Array(retentionGroupCount);
  private readonly oldestRolling = new Uint32Array(retentionGroupCount).fill(1);

  // Slot zero is the list sentinel. Its gap belongs after the last retained event.
  private readonly previous: Uint32Array;
  private readonly next: Uint32Array;
  private readonly kinds: Uint8Array;
  private readonly sequences: Uint32Array;
  private readonly sequenceEpochs: bigint[];
  private readonly attempts: Float64Array;
  private readonly attemptEpochs: bigint[];
  private readonly payloads: Uint32Array;
  private readonly gapCounts: Uint32Array;
  private readonly gapEpochs: bigint[];

  private readonly firstTrapSlot: number;
  private readonly syscallCaptures: SyscallCaptureSlots;
  private readSyscallMemory: ReadSyscallMemory | undefined;

  private sequence = 0;
  private sequenceEpoch = 0n;
  private drainedThrough = 0n;

  constructor(capacity?: number, mask = defaultObservationMask) {
    const groupCapacity = capacity ?? capacityPerGroup;
    if (!Number.isSafeInteger(groupCapacity) || groupCapacity < 2) {
      throw new RangeError("Observation buffers need at least two slots per group");
    }
    const capacities = Array<number>(retentionGroupCount).fill(groupCapacity);
    capacities[retentionGroup[ObservationKind.PcSample]] = capacity ?? pcSampleCapacity;
    this.groupCapacities = capacities;
    let slots = 1;
    this.groupStarts = capacities.map((size) => {
      const start = slots;
      slots += size;
      return start;
    });
    this.previous = new Uint32Array(slots);
    this.next = new Uint32Array(slots);
    this.kinds = new Uint8Array(slots);
    this.sequences = new Uint32Array(slots);
    this.sequenceEpochs = Array<bigint>(slots).fill(0n);
    this.attempts = new Float64Array(slots);
    this.attemptEpochs = Array<bigint>(slots).fill(0n);
    this.payloads = new Uint32Array(slots * payloadWidth);
    this.gapCounts = new Uint32Array(slots * kindCount);
    this.gapEpochs = Array<bigint>(slots * kindCount).fill(0n);
    this.firstTrapSlot = this.groupStarts[retentionGroup[ObservationKind.TrapEntry]]!;
    this.syscallCaptures = new SyscallCaptureSlots(groupCapacity);
    this.setMask(mask);
  }

  setSyscallMemoryReader(reader: ReadSyscallMemory | undefined): void {
    this.readSyscallMemory = reader;
  }

  get sampling(): boolean {
    return (this.mask & pcSampleMask) !== 0;
  }

  setMask(requestedMask: number): ObservationArming {
    const mask = requestedMask & allObservationMask;
    const changedMask = this.mask ^ mask;
    this.mask = mask;

    const observer = this.observer;
    observer.onTrapEntry = mask & (1 << ObservationKind.TrapEntry) ? this.trapEntry : undefined;
    observer.onTrapReturn = mask & (1 << ObservationKind.TrapReturn) ? this.trapReturn : undefined;
    observer.onSatpWrite = mask & (1 << ObservationKind.SatpWrite) ? this.satpWrite : undefined;
    observer.onWfiWait = mask & (1 << ObservationKind.WfiWait) ? this.wfiWait : undefined;
    observer.onWfiWake = mask & (1 << ObservationKind.WfiWake) ? this.wfiWake : undefined;
    observer.onPcSample = this.sampling ? this.pcSample : undefined;
    observer.onWaitingSamples = this.sampling ? this.waitingSamples : undefined;
    observer.onMmioAccess = mask & mmioAccessMask ? this.mmioAccess : undefined;
    observer.onInterruptLine =
      mask & (1 << ObservationKind.InterruptLine) ? this.interruptLine : undefined;

    return { mask, changedMask, sequence: this.watermark };
  }

  private get watermark(): bigint {
    return this.sequenceEpoch + BigInt(this.sequence);
  }

  clear(): void {
    this.clearList();
    this.gapCounts.fill(0);
    this.gapEpochs.fill(0n);
    this.sequence = 0;
    this.sequenceEpoch = 0n;
    this.drainedThrough = 0n;
  }

  private clearList(): void {
    this.lengths.fill(0);
    this.oldestRolling.fill(1);
    this.previous[0] = 0;
    this.next[0] = 0;
  }

  private reserve(kind: ObservationKind, epoch: bigint, attempt: number): number {
    const group = retentionGroup[kind];
    const length = this.lengths[group]!;
    const first = this.groupStarts[group]!;
    const capacity = this.groupCapacities[group]!;
    let slot;
    if (length < capacity) {
      slot = first + length;
      this.lengths[group] = length + 1;
    } else {
      const oldest = this.oldestRolling[group]!;
      this.oldestRolling[group] = oldest + 1 === capacity ? 1 : oldest + 1;
      slot = first + oldest;
      this.evict(slot);
    }

    const tail = this.previous[0]!;
    this.next[tail] = slot;
    this.previous[slot] = tail;
    this.next[slot] = 0;
    this.previous[0] = slot;

    this.kinds[slot] = kind;
    this.sequenceEpochs[slot] = this.sequenceEpoch;
    this.sequences[slot] = this.sequence;
    if (++this.sequence === wordRange) {
      this.sequence = 0;
      this.sequenceEpoch += wideWordRange;
    }
    this.attemptEpochs[slot] = epoch;
    this.attempts[slot] = attempt;
    return slot * payloadWidth;
  }

  private evict(slot: number): void {
    const previous = this.previous[slot]!;
    const next = this.next[slot]!;
    this.next[previous] = next;
    this.previous[next] = previous;

    // Fold the removed record into the next gap. If it was the tail, the
    // replacement will be appended at the same position and keeps that gap.
    const evictedKind = this.kinds[slot]!;
    const source = slot * kindCount;
    const target = (next || slot) * kindCount;
    for (let kind = 0; kind < kindCount; kind++) {
      const from = source + kind;
      const to = target + kind;
      const count = this.gapCounts[from]! + Number(kind === evictedKind);
      const epoch = this.gapEpochs[from]!;
      this.gapCounts[from] = 0;
      this.gapEpochs[from] = 0n;

      const merged = this.gapCounts[to]! + count;
      if (epoch !== 0n) this.gapEpochs[to] = this.gapEpochs[to]! + epoch;
      if (merged >= wordRange) this.gapEpochs[to] = this.gapEpochs[to]! + wideWordRange;
      this.gapCounts[to] = merged;
    }
  }

  private readonly trapEntry: NonNullable<HartObserver["onTrapEntry"]> = (
    epoch,
    attempt,
    interrupt,
    cause,
    tval,
    epc,
    previousPrivilege,
    privilege,
    satp,
    sscratch,
    a0,
    a1,
    a2,
    a3,
    a4,
    a5,
    a6,
    a7,
  ) => {
    const start = this.reserve(ObservationKind.TrapEntry, epoch, attempt);
    const data = this.payloads;
    data[start] = Number(interrupt);
    data[start + 1] = cause;
    data[start + 2] = tval;
    data[start + 3] = epc;
    data[start + 4] = previousPrivilege;
    data[start + 5] = privilege;
    data[start + 6] = satp;
    data[start + 7] = sscratch;
    data[start + 8] = Number(a0 !== undefined);
    if (a0 !== undefined) {
      data[start + 9] = a0;
      data[start + 10] = a1!;
      data[start + 11] = a2!;
      data[start + 12] = a3!;
      data[start + 13] = a4!;
      data[start + 14] = a5!;
      data[start + 15] = a6!;
      data[start + 16] = a7!;
    }

    this.syscallCaptures.capture(
      start / payloadWidth - this.firstTrapSlot,
      !interrupt && cause === 8 && previousPrivilege === 0 && a0 !== undefined
        ? this.readSyscallMemory
        : undefined,
      data,
      start + 9,
    );
  };

  private readonly trapReturn: NonNullable<HartObserver["onTrapReturn"]> = (
    epoch,
    attempt,
    instruction,
    previousPrivilege,
    privilege,
    pc,
    satp,
    sscratch,
    a0,
    a1,
  ) => {
    const start = this.reserve(ObservationKind.TrapReturn, epoch, attempt);
    const data = this.payloads;
    data[start] = Number(instruction === "sret");
    data[start + 1] = previousPrivilege;
    data[start + 2] = privilege;
    data[start + 3] = pc;
    data[start + 4] = satp;
    data[start + 5] = sscratch;
    data[start + 6] = a0;
    data[start + 7] = a1;
  };

  private readonly satpWrite: NonNullable<HartObserver["onSatpWrite"]> = (
    epoch,
    attempt,
    privilege,
    oldValue,
    newValue,
  ) => {
    const start = this.reserve(ObservationKind.SatpWrite, epoch, attempt);
    this.payloads[start] = privilege;
    this.payloads[start + 1] = oldValue;
    this.payloads[start + 2] = newValue;
  };

  private readonly wfiWait: NonNullable<HartObserver["onWfiWait"]> = (
    epoch,
    attempt,
    privilege,
    pc,
  ) => this.wfi(ObservationKind.WfiWait, epoch, attempt, privilege, pc);

  private readonly wfiWake: NonNullable<HartObserver["onWfiWake"]> = (
    epoch,
    attempt,
    privilege,
    pc,
  ) => this.wfi(ObservationKind.WfiWake, epoch, attempt, privilege, pc);

  private wfi(
    kind: ObservationKind,
    epoch: bigint,
    attempt: number,
    privilege: Privilege,
    pc: number,
  ): void {
    const start = this.reserve(kind, epoch, attempt);
    this.payloads[start] = privilege;
    this.payloads[start + 1] = pc;
  }

  private readonly pcSample: NonNullable<HartObserver["onPcSample"]> = (
    epoch,
    attempt,
    privilege,
    pc,
    paged,
  ) => {
    const start = this.reserve(ObservationKind.PcSample, epoch, attempt);
    this.payloads[start] = 0;
    this.payloads[start + 1] = privilege;
    this.payloads[start + 2] = pc;
    this.payloads[start + 3] = Number(paged);
  };

  private readonly waitingSamples: NonNullable<HartObserver["onWaitingSamples"]> = (
    epoch,
    attempt,
    count,
  ) => {
    const start = this.reserve(ObservationKind.PcSample, epoch, attempt);
    this.payloads[start] = 1;
    // A single skip can cover more grid points than fit in a 32-bit word.
    this.payloads[start + 1] = count;
    this.payloads[start + 2] = Math.floor(count / wordRange);
  };

  private readonly mmioAccess: NonNullable<DeviceObserver["onMmioAccess"]> = (
    attempt,
    device,
    offset,
    size,
    value,
    write,
  ) => {
    const start = this.reserve(ObservationKind.MmioAccess, attempt, 0);
    const data = this.payloads;
    data[start] = device;
    data[start + 1] = offset;
    data[start + 2] = size;
    data[start + 3] = value;
    data[start + 4] = Number(write);
  };

  private readonly interruptLine: NonNullable<DeviceObserver["onInterruptLine"]> = (
    attempt,
    device,
    line,
    asserted,
    source,
  ) => {
    const start = this.reserve(ObservationKind.InterruptLine, attempt, 0);
    const data = this.payloads;
    data[start] = device;
    data[start + 1] = line;
    data[start + 2] = Number(asserted);
    data[start + 3] = source;
  };

  drain(generation: number): ObservationBatch {
    const entries: (ObservationEvent | ObservationGap)[] = [];
    const dropped: Partial<Record<ObservationKind, bigint>> = {};
    const nextSequence = this.watermark;
    let expected = this.drainedThrough;
    for (let slot = this.next[0]!; slot !== 0; slot = this.next[slot]!) {
      const sequence = this.sequenceEpochs[slot]! + BigInt(this.sequences[slot]!);
      if (sequence !== expected) this.readGap(slot, expected, sequence, dropped, entries);
      entries.push(this.readEvent(slot, sequence));
      expected = sequence + 1n;
    }
    if (expected !== nextSequence) this.readGap(0, expected, nextSequence, dropped, entries);

    this.clearList();
    this.drainedThrough = nextSequence;
    return { generation, entries, dropped, nextSequence };
  }

  private readGap(
    slot: number,
    firstSequence: bigint,
    nextSequence: bigint,
    totals: Partial<Record<ObservationKind, bigint>>,
    entries: (ObservationEvent | ObservationGap)[],
  ): void {
    const dropped: Partial<Record<ObservationKind, bigint>> = {};
    const start = slot * kindCount;
    for (const kind of observationKinds) {
      const index = start + kind;
      const count = this.gapEpochs[index]! + BigInt(this.gapCounts[index]!);
      if (count === 0n) continue;
      dropped[kind] = count;
      totals[kind] = (totals[kind] ?? 0n) + count;
      this.gapCounts[index] = 0;
      this.gapEpochs[index] = 0n;
    }
    entries.push({ kind: "gap", firstSequence, lastSequence: nextSequence - 1n, dropped });
  }

  private readEvent(slot: number, sequence: bigint): ObservationEvent {
    const attempt = this.attemptEpochs[slot]! + BigInt(this.attempts[slot]!);
    const kind = this.kinds[slot] as ObservationKind;
    const data = this.payloads;
    const start = slot * payloadWidth;
    switch (kind) {
      case ObservationKind.TrapEntry: {
        const captures = this.syscallCaptures.read(slot - this.firstTrapSlot);
        return {
          kind,
          sequence,
          attempt,
          interrupt: data[start] !== 0,
          cause: data[start + 1]!,
          tval: data[start + 2]!,
          epc: data[start + 3]!,
          previousPrivilege: data[start + 4] as Privilege,
          privilege: data[start + 5] as Privilege,
          satp: data[start + 6]!,
          sscratch: data[start + 7]!,
          ...(data[start + 8] ? { args: Array.from(data.subarray(start + 9, start + 17)) } : {}),
          ...(captures ? { captures } : {}),
        };
      }
      case ObservationKind.TrapReturn:
        return {
          kind,
          sequence,
          attempt,
          instruction: data[start] ? "sret" : "mret",
          previousPrivilege: data[start + 1] as Privilege,
          privilege: data[start + 2] as Privilege,
          pc: data[start + 3]!,
          satp: data[start + 4]!,
          sscratch: data[start + 5]!,
          a0: data[start + 6]!,
          a1: data[start + 7]!,
        };
      case ObservationKind.SatpWrite:
        return {
          kind,
          sequence,
          attempt,
          privilege: data[start] as Privilege,
          oldValue: data[start + 1]!,
          newValue: data[start + 2]!,
        };
      case ObservationKind.PcSample:
        return data[start]
          ? {
              kind,
              sequence,
              attempt,
              waiting: true,
              count: data[start + 2]! * wordRange + data[start + 1]!,
            }
          : {
              kind,
              sequence,
              attempt,
              waiting: false,
              privilege: data[start + 1] as Privilege,
              pc: data[start + 2]!,
              paged: data[start + 3] !== 0,
            };
      case ObservationKind.MmioAccess:
        return {
          kind,
          sequence,
          attempt,
          device: data[start] as ObservedDevice,
          offset: data[start + 1]!,
          size: data[start + 2] as AccessSize,
          value: data[start + 3]!,
          write: data[start + 4] !== 0,
        };
      case ObservationKind.InterruptLine:
        return {
          kind,
          sequence,
          attempt,
          device: data[start] as ObservedDevice,
          line: data[start + 1] as ObservedInterruptLine,
          asserted: data[start + 2] !== 0,
          source: data[start + 3]!,
        };
      case ObservationKind.WfiWait:
      case ObservationKind.WfiWake:
        return {
          kind,
          sequence,
          attempt,
          privilege: data[start] as Privilege,
          pc: data[start + 1]!,
        };
    }
  }
}
