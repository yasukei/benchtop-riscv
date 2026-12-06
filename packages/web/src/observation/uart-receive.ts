import {
  mmioAccessMask,
  ObservedDevice,
  ObservationKind,
  plicSourceLine,
  SupervisorInterrupt,
} from "@benchtop-riscv/core";
import type { ObservationEvent } from "@benchtop-riscv/core";
import { plicSupervisorClaimComplete } from "@benchtop-riscv/machine";
import type { MmioAccess } from "./device-state.js";

export const uartReceiveMask =
  mmioAccessMask | (1 << ObservationKind.InterruptLine) | (1 << ObservationKind.TrapEntry);

type Stage = "rise" | "route" | "trap" | "claim" | "read" | "complete";

interface ReceiveStep {
  readonly stage: Stage;
  readonly attempt: bigint;
  readonly byte?: number;
}

interface UartInterrupt {
  steps: ReceiveStep[];
  receive: boolean;
  emptyOrZeroRead?: MmioAccess;
}

const stepDescriptions: Record<Stage, string> = {
  rise: "UART interrupt line rises",
  route: "PLIC asserts SEIP",
  trap: "External interrupt traps into S-mode",
  claim: "S-mode PLIC claim",
  read: "UART data read (RBR)",
  complete: "S-mode PLIC complete",
};

export function describeReceive(steps: readonly ReceiveStep[]) {
  return {
    complete: steps.at(-1)?.stage === "complete",
    steps: steps.map(({ stage, attempt, byte }) => ({
      stage,
      label: stepDescriptions[stage],
      attempt: attempt.toString(),
      byte: byte === undefined ? undefined : `0x${byte.toString(16).padStart(2, "0")}`,
    })),
  };
}

/** Matches source and context across batches, keeping at most one pending and one claimed IRQ. */
export class UartReceive {
  private pending: UartInterrupt | undefined;
  private claimed: UartInterrupt | undefined;
  private latest: UartInterrupt | undefined;

  get steps(): readonly ReceiveStep[] {
    return (this.latest ?? this.claimed ?? this.pending)?.steps ?? [];
  }

  interruptCoverage(): void {
    this.pending = undefined;
    this.claimed = undefined;
  }

  record(event: ObservationEvent, source: number, register?: string): void {
    switch (event.kind) {
      case ObservationKind.InterruptLine:
        if (
          event.device === ObservedDevice.Uart &&
          event.line === plicSourceLine &&
          event.source === source
        ) {
          if (event.asserted) {
            this.pending = { steps: [{ stage: "rise", attempt: event.attempt }], receive: false };
          } else {
            const claimed = this.claimed;
            const read = claimed?.emptyOrZeroRead;
            // RBR can return zero for an empty FIFO. Its own line fall proves it consumed data.
            if (claimed && read?.attempt === event.attempt) this.recordRead(claimed, read);
          }
        } else if (
          event.asserted &&
          event.device === ObservedDevice.Plic &&
          event.line === SupervisorInterrupt.SEIP &&
          this.pending?.steps.at(-1)?.stage === "rise"
        ) {
          this.pending.steps.push({ stage: "route", attempt: event.attempt });
        }
        break;
      case ObservationKind.TrapEntry:
        if (
          event.interrupt &&
          event.cause === SupervisorInterrupt.SEIP &&
          event.privilege === 1 &&
          this.pending?.steps.at(-1)?.stage === "route"
        ) {
          this.pending.steps.push({ stage: "trap", attempt: event.attempt });
        }
        break;
      case ObservationKind.MmioAccess:
        if (event.device === ObservedDevice.Plic) this.recordPlic(event, source);
        if (event.device === ObservedDevice.Uart && !event.write) this.recordUart(event, register);
        break;
      case ObservationKind.TrapReturn:
      case ObservationKind.SatpWrite:
      case ObservationKind.WfiWait:
      case ObservationKind.WfiWake:
      case ObservationKind.PcSample:
        break;
    }
  }

  private recordPlic(event: MmioAccess, source: number): void {
    if (event.offset !== plicSupervisorClaimComplete || event.value !== source) return;
    if (event.write) {
      if (this.claimed?.steps.at(-1)?.stage === "read") {
        this.claimed.steps.push({ stage: "complete", attempt: event.attempt });
      }
      this.claimed = undefined;
    } else {
      this.claimed = this.pending?.steps.at(-1)?.stage === "trap" ? this.pending : undefined;
      this.pending = undefined;
      this.claimed?.steps.push({ stage: "claim", attempt: event.attempt });
    }
  }

  private recordUart(event: MmioAccess, register: string | undefined): void {
    const claimed = this.claimed;
    if (!claimed || claimed.steps.at(-1)?.stage !== "claim") return;
    // The UART line is shared with transmit. IIR and LSR can distinguish a valid
    // zero byte from the value an empty FIFO returns.
    if (
      (register === "IIR" && (event.value & 0x0f) === 0x04) ||
      (register === "LSR" && (event.value & 1) !== 0)
    ) {
      claimed.receive = true;
      this.latest = claimed;
    }
    if (register === "RBR") {
      if (claimed.receive || event.value !== 0) this.recordRead(claimed, event);
      else claimed.emptyOrZeroRead = event;
    }
  }

  private recordRead(claimed: UartInterrupt, event: MmioAccess): void {
    claimed.steps.push({ stage: "read", attempt: event.attempt, byte: event.value });
    claimed.emptyOrZeroRead = undefined;
    this.latest = claimed;
  }
}
