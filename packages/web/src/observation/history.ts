import { defaultObservationMask, ObservationKind, observationKinds } from "@benchtop-riscv/core";
import type {
  DeviceSnapshot,
  ObservationArming,
  ObservationBatch,
  ObservationDropCounts,
  ObservationEvent,
} from "@benchtop-riscv/core";
import { DeviceInspector } from "./device-inspector.js";
import { KernelProfile } from "./kernel-profile.js";
import type { ProfileSymbols } from "./kernel-profile.js";
import { retentionGroup, retentionGroupCount } from "./retention.js";
import { SbiCallLog } from "./sbi-log.js";
import type { SbiLogSnapshot } from "./sbi-log.js";
import { SyscallLog } from "./syscall-log.js";
import type { SyscallLogSnapshot } from "./syscall-log.js";

const historyPerGroup = 2048;
// An idle Linux guest can generate enough timer traps to hide a recent user call.
const trapHistoryCapacity = 16_384;

/** A discontinuity between retained records. An arming change may occur at nextSequence. */
interface Discontinuity {
  readonly kind: "discontinuity";
  readonly firstSequence: bigint;
  readonly nextSequence: bigint;
  readonly dropped: ObservationDropCounts;
  readonly trimmedMask: number;
  readonly changedMask: number;
}

type HistoryEntry = ObservationEvent | Discontinuity;

export interface ObservationHistorySnapshot {
  readonly generation: number;
  readonly mask: number;
  readonly nextSequence: bigint;
  readonly entries: readonly HistoryEntry[];
  /** Total Worker recorder drops in this generation. */
  readonly dropped: ObservationDropCounts;
}

function addDrops(
  destination: Partial<Record<ObservationKind, bigint>>,
  source: ObservationDropCounts,
): void {
  for (const kind of observationKinds) {
    const count = source[kind];
    if (count !== undefined) destination[kind] = (destination[kind] ?? 0n) + count;
  }
}

export class ObservationHistory {
  private readonly sbiCalls = new SbiCallLog();
  private readonly syscalls = new SyscallLog();
  private readonly profile = new KernelProfile();
  private devices = new DeviceInspector();
  private generation = 0;
  private mask = defaultObservationMask;
  private nextSequence = 0n;
  private entries: HistoryEntry[] = [];
  private dropped: Partial<Record<ObservationKind, bigint>> = {};
  private readonly lengths = new Uint32Array(retentionGroupCount);

  private readonly capacities: readonly number[];

  constructor(capacity?: number) {
    const capacities = Array<number>(retentionGroupCount).fill(capacity ?? historyPerGroup);
    capacities[retentionGroup[ObservationKind.TrapEntry]] = capacity ?? trapHistoryCapacity;
    this.capacities = capacities;
  }

  snapshot(): ObservationHistorySnapshot {
    return {
      generation: this.generation,
      mask: this.mask,
      nextSequence: this.nextSequence,
      entries: [...this.entries],
      dropped: { ...this.dropped },
    };
  }

  sbiSnapshot(): SbiLogSnapshot {
    return this.sbiCalls.snapshot();
  }

  syscallSnapshot(): SyscallLogSnapshot {
    return this.syscalls.snapshot();
  }

  deviceView() {
    return this.devices.view(this.mask);
  }

  profileStatus() {
    return { mask: this.mask, ...this.profile.status() };
  }

  profileTable(symbols: ProfileSymbols) {
    return this.profile.table(symbols);
  }

  clearProfile(): void {
    this.profile.clear();
  }

  /** Returns false for stale state messages. Messages from one Worker arrive in order. */
  accept(
    batch: ObservationBatch,
    arming?: ObservationArming,
    linuxGuest = false,
    devices?: DeviceSnapshot,
  ): boolean {
    if (batch.generation < this.generation) return false;
    if (batch.generation > this.generation) {
      this.generation = batch.generation;
      this.nextSequence = 0n;
      this.entries = [];
      this.dropped = {};
      this.lengths.fill(0);
      this.profile.clear();
      this.devices = new DeviceInspector();
    }
    const first = batch.entries[0];
    const start = first?.kind === "gap" ? first.firstSequence : first?.sequence;
    if (
      batch.nextSequence < this.nextSequence ||
      (start !== undefined && start < this.nextSequence)
    ) {
      return false;
    }

    for (const entry of batch.entries) {
      if (entry.kind === "gap") {
        this.appendDiscontinuity({
          kind: "discontinuity",
          firstSequence: entry.firstSequence,
          nextSequence: entry.lastSequence + 1n,
          dropped: entry.dropped,
          trimmedMask: 0,
          changedMask: 0,
        });
      } else if (entry.kind === ObservationKind.PcSample) {
        if (linuxGuest) this.profile.record(entry);
      } else {
        this.entries.push(entry);
        const group = retentionGroup[entry.kind];
        this.lengths[group] = this.lengths[group]! + 1;
      }
    }
    addDrops(this.dropped, batch.dropped);
    if (linuxGuest) this.profile.addDropped(batch.dropped[ObservationKind.PcSample] ?? 0n);
    this.nextSequence = batch.nextSequence;

    this.devices.accept(batch, this.mask, arming, devices);

    if (arming) {
      this.mask = arming.mask;
      if (arming.changedMask) {
        this.appendDiscontinuity({
          kind: "discontinuity",
          firstSequence: arming.sequence,
          nextSequence: arming.sequence,
          dropped: {},
          trimmedMask: 0,
          changedMask: arming.changedMask,
        });
      }
    }
    this.sbiCalls.accept(batch, arming);
    this.syscalls.accept(batch, arming, linuxGuest);
    this.trim();
    return true;
  }

  private appendDiscontinuity(entry: Discontinuity): void {
    const previous = this.entries.at(-1);
    if (previous?.kind !== "discontinuity") {
      this.entries.push(entry);
      return;
    }
    // With no retained record between these positions, one interval preserves the
    // ordering that a decoder can use, including disarm/rearm of the same kind.
    const dropped = { ...previous.dropped };
    addDrops(dropped, entry.dropped);
    this.entries[this.entries.length - 1] = {
      kind: "discontinuity",
      firstSequence: previous.firstSequence,
      nextSequence: entry.nextSequence,
      dropped,
      trimmedMask: previous.trimmedMask | entry.trimmedMask,
      changedMask: previous.changedMask | entry.changedMask,
    };
  }

  private trim(): void {
    if (!this.lengths.some((length, group) => length > this.capacities[group]!)) return;
    const previous = this.entries;
    this.entries = [];
    for (const entry of previous) {
      if (entry.kind === "discontinuity") {
        this.appendDiscontinuity(entry);
        continue;
      }
      const group = retentionGroup[entry.kind];
      if (this.lengths[group]! <= this.capacities[group]!) {
        this.entries.push(entry);
        continue;
      }
      this.lengths[group] = this.lengths[group]! - 1;
      this.appendDiscontinuity({
        kind: "discontinuity",
        firstSequence: entry.sequence,
        nextSequence: entry.sequence + 1n,
        dropped: {},
        trimmedMask: 1 << entry.kind,
        changedMask: 0,
      });
    }
  }
}
