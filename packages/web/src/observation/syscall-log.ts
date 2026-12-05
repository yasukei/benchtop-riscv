import { defaultObservationMask, ObservationKind } from "@benchtop-riscv/core";
import type { ObservationArming, ObservationBatch, ObservationEvent } from "@benchtop-riscv/core";
import { formatHex } from "../format.js";
import { formatSyscall, formatSyscallResult } from "./syscall-format.js";
import { syscallDetails } from "./syscall-table.js";

const { TrapEntry, TrapReturn } = ObservationKind;
const returnMask = 1 << TrapReturn;
const trapMask = (1 << TrapEntry) | returnMask;
const capacity = 128;
const unknownResult = "unknown (events dropped)";

type Entry = Extract<ObservationEvent, { kind: typeof TrapEntry }>;
type Return = Extract<ObservationEvent, { kind: typeof TrapReturn }>;

interface Syscall extends ReturnType<typeof formatSyscall> {
  readonly sequence: bigint;
  readonly attempt: bigint;
  readonly addressSpace: string;
  readonly result: string;
}

export interface SyscallLogSnapshot {
  readonly calls: readonly Syscall[];
  readonly droppedEntries: bigint;
  readonly droppedReturns: bigint;
  readonly evicted: bigint;
}

interface PendingCall {
  readonly sequence: bigint;
  readonly task: number;
  readonly syscallNumber: number;
  readonly resumePc: number;
  readonly satp: number;
}

export class SyscallLog {
  private generation = 0;
  private mask = defaultObservationMask;
  private readonly calls = new Map<bigint, Syscall>();
  private readonly pendingByTask = new Map<number, PendingCall>();
  private readonly pendingBySequence = new Map<bigint, PendingCall>();
  private droppedEntries = 0n;
  private droppedReturns = 0n;
  private evicted = 0n;

  snapshot(): SyscallLogSnapshot {
    return {
      calls: [...this.calls.values()].reverse(),
      droppedEntries: this.droppedEntries,
      droppedReturns: this.droppedReturns,
      evicted: this.evicted,
    };
  }

  accept(batch: ObservationBatch, arming?: ObservationArming, linuxGuest = true): void {
    if (batch.generation !== this.generation) {
      this.generation = batch.generation;
      this.calls.clear();
      this.pendingByTask.clear();
      this.pendingBySequence.clear();
      this.droppedEntries = 0n;
      this.droppedReturns = 0n;
      this.evicted = 0n;
    }

    if (linuxGuest) {
      this.droppedEntries += batch.dropped[TrapEntry] ?? 0n;
      this.droppedReturns += batch.dropped[TrapReturn] ?? 0n;
      for (const event of batch.entries) {
        if (event.kind === "gap") {
          if (event.dropped[TrapEntry] || event.dropped[TrapReturn]) this.interruptPairing();
        } else if (
          event.kind === TrapEntry &&
          !event.interrupt &&
          event.cause === 8 &&
          event.previousPrivilege === 0 &&
          event.args
        ) {
          this.enter(event, event.args);
        } else if (
          event.kind === TrapReturn &&
          event.instruction === "sret" &&
          event.privilege === 0
        ) {
          this.leave(event);
        }
      }
    }

    // The acknowledgement follows all events in its batch.
    if (arming) {
      if ((arming.changedMask & trapMask) !== 0) this.interruptPairing();
      this.mask = arming.mask;
    }
  }

  private enter(event: Entry, words: readonly number[]): void {
    // Linux v6.19.12, arch/riscv/kernel/entry.S: handle_exception reads sscratch
    // into tp on entry, and ret_from_exception stores tp there before sret to U.
    const task = event.sscratch;
    const previous = this.pendingByTask.get(task);
    if (previous) this.finish(previous, unknownResult);
    const syscallNumber = words[7]!;
    const neverReturns = syscallDetails(syscallNumber)?.neverReturns;
    const awaitingReturn = !neverReturns && (this.mask & returnMask) !== 0;
    this.calls.set(event.sequence, {
      ...formatSyscall(words, event.captures),
      sequence: event.sequence,
      attempt: event.attempt,
      // Sv32 satp bits 21:0 hold the root page number.
      addressSpace: formatHex(event.satp & 0x003f_ffff),
      result: neverReturns ? "does not return" : awaitingReturn ? "unfinished" : unknownResult,
    });
    if (awaitingReturn) {
      const call = {
        sequence: event.sequence,
        task,
        syscallNumber,
        resumePc: (event.epc + 4) >>> 0,
        satp: event.satp,
      };
      this.pendingByTask.set(task, call);
      this.pendingBySequence.set(event.sequence, call);
    }

    if (this.calls.size > capacity) {
      const oldest = this.calls.keys().next().value!;
      const pending = this.pendingBySequence.get(oldest);
      if (pending) this.removePending(pending);
      this.calls.delete(oldest);
      this.evicted++;
    }
  }

  private leave(event: Return): void {
    const pending = this.pendingByTask.get(event.sscratch);
    if (!pending) return;
    let result = "returned elsewhere";
    if (event.satp !== pending.satp) result = "new program";
    else if (event.pc === pending.resumePc) {
      result = formatSyscallResult(event.a0, pending.syscallNumber);
    }
    this.finish(pending, result);
  }

  private interruptPairing(): void {
    for (const pending of this.pendingByTask.values()) this.finish(pending, unknownResult);
  }

  private finish(pending: PendingCall, result: string): void {
    this.calls.set(pending.sequence, { ...this.calls.get(pending.sequence)!, result });
    this.removePending(pending);
  }

  private removePending(pending: PendingCall): void {
    this.pendingByTask.delete(pending.task);
    this.pendingBySequence.delete(pending.sequence);
  }
}
