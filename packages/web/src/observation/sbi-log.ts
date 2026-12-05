import { ObservationKind } from "@benchtop-riscv/core";
import type { ObservationArming, ObservationBatch } from "@benchtop-riscv/core";
import { decodeSbiCall, decodeSbiResult } from "./sbi-calls.js";

const trapMask = (1 << ObservationKind.TrapEntry) | (1 << ObservationKind.TrapReturn);
const callCapacity = 512;
const pageSize = 40;

interface SbiCall extends ReturnType<typeof decodeSbiCall> {
  readonly sequence: bigint;
  readonly attempt: bigint;
  readonly result?: ReturnType<typeof decodeSbiResult>;
}

export interface SbiLogSnapshot {
  readonly calls: readonly SbiCall[];
  readonly droppedEntries: bigint;
  readonly droppedReturns: bigint;
  readonly evicted: bigint;
}

/** Page zero starts with the newest call. */
export function sbiLogPage(snapshot: SbiLogSnapshot, page: number) {
  const total = snapshot.calls.length;
  const offset = page * pageSize;
  const last = Math.min(offset + pageSize, total);
  return {
    calls: snapshot.calls.slice(total - last, Math.max(0, total - offset)).reverse(),
    first: offset < last ? offset + 1 : 0,
    last,
    total,
    hasOlder: last < total,
    hasNewer: page > 0,
  };
}

/** Keeps SBI calls independently of raw trap history, including while the view is closed. */
export class SbiCallLog {
  private generation = 0;
  private calls: SbiCall[] = [];
  private resumePc: number | undefined;
  private droppedEntries = 0n;
  private droppedReturns = 0n;
  private evicted = 0n;

  snapshot(): SbiLogSnapshot {
    return {
      calls: this.calls.slice(),
      droppedEntries: this.droppedEntries,
      droppedReturns: this.droppedReturns,
      evicted: this.evicted,
    };
  }

  /** Consume batches in observation history order, before that history trims them. */
  accept(batch: ObservationBatch, arming?: ObservationArming): void {
    if (batch.generation !== this.generation) {
      this.generation = batch.generation;
      this.calls = [];
      this.resumePc = undefined;
      this.droppedEntries = 0n;
      this.droppedReturns = 0n;
      this.evicted = 0n;
    }
    this.droppedEntries += batch.dropped[ObservationKind.TrapEntry] ?? 0n;
    this.droppedReturns += batch.dropped[ObservationKind.TrapReturn] ?? 0n;

    for (const event of batch.entries) {
      if (event.kind === "gap") {
        if (event.dropped[ObservationKind.TrapEntry] || event.dropped[ObservationKind.TrapReturn]) {
          this.resumePc = undefined;
        }
      } else if (
        event.kind === ObservationKind.TrapEntry &&
        !event.interrupt &&
        event.cause === 9 &&
        event.previousPrivilege === 1 &&
        event.args
      ) {
        this.calls.push({
          ...decodeSbiCall(event.args),
          sequence: event.sequence,
          attempt: event.attempt,
        });
        if (this.calls.length > callCapacity) {
          this.calls.shift();
          this.evicted++;
        }
        // The pinned firmware runs in M-mode and advances mepc past the ecall.
        // A redirected trap can also return to S-mode, at the handler PC.
        this.resumePc = event.privilege === 3 ? (event.epc + 4) >>> 0 : undefined;
      } else if (
        this.resumePc !== undefined &&
        event.kind === ObservationKind.TrapReturn &&
        event.instruction === "mret" &&
        event.previousPrivilege === 3 &&
        event.privilege !== 3
      ) {
        const index = this.calls.length - 1;
        const call = this.calls[index]!;
        if (event.privilege === 1 && event.pc === this.resumePc) {
          this.calls[index] = {
            ...call,
            result: decodeSbiResult(call.extensionId, event.a0, event.a1),
          };
        }
        this.resumePc = undefined;
      }
    }

    // The arming acknowledgement takes effect after the accompanying events.
    if (arming && (arming.changedMask & trapMask) !== 0) this.resumePc = undefined;
  }
}
