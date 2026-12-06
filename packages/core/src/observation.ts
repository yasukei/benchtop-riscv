import type { AccessSize } from "./bus.js";
import type { InterruptLine } from "./interrupts.js";

/** The architectural U, S and M privilege encodings. */
export type Privilege = 0 | 1 | 3;
export type TrapReturnInstruction = "mret" | "sret";

/** The profile samples attempt 0 and every subsequent multiple of this interval. */
export const pcSampleInterval = 4096;

/**
 * Synchronous hart events. The attempt count is `epoch + BigInt(offset)`
 * at the start of the attempt that produced the event.
 *
 * Omit a callback to disable that event kind. Callbacks may use read-only
 * inspection of the hart and guest RAM. Execution continues if a callback throws.
 */
export interface HartObserver {
  /**
   * Runs after trap entry commits and before the handler executes. Only an
   * ecall supplies a0–a7. Register values are unsigned RV32 words.
   */
  onTrapEntry?(
    epoch: bigint,
    offset: number,
    interrupt: boolean,
    cause: number,
    tval: number,
    epc: number,
    previousPrivilege: Privilege,
    privilege: Privilege,
    satp: number,
    sscratch: number,
    a0?: number,
    a1?: number,
    a2?: number,
    a3?: number,
    a4?: number,
    a5?: number,
    a6?: number,
    a7?: number,
  ): void;

  onTrapReturn?(
    epoch: bigint,
    offset: number,
    instruction: TrapReturnInstruction,
    previousPrivilege: Privilege,
    privilege: Privilege,
    pc: number,
    satp: number,
    sscratch: number,
    a0: number,
    a1: number,
  ): void;

  /** Reports the committed CSR value, including writes that leave it unchanged. */
  onSatpWrite?(
    epoch: bigint,
    offset: number,
    privilege: Privilege,
    oldValue: number,
    newValue: number,
  ): void;

  /** Reports the PC immediately after a WFI that enters the waiting state. */
  onWfiWait?(epoch: bigint, offset: number, privilege: Privilege, pc: number): void;

  /** Reports the resumed PC before any interrupt entry or instruction fetch. */
  onWfiWake?(epoch: bigint, offset: number, privilege: Privilege, pc: number): void;

  /** Reports a running attempt boundary after any wake, before interrupt entry or fetch. */
  onPcSample?(
    epoch: bigint,
    offset: number,
    privilege: Privilege,
    pc: number,
    paged: boolean,
  ): void;

  /** Reports all grid points covered by one wait, starting at the supplied boundary. */
  onWaitingSamples?(epoch: bigint, offset: number, count: number): void;
}

/** Numeric device IDs used in the board's MMIO records. */
export const ObservedDevice = { Clint: 0, Plic: 1, Uart: 2 } as const;
export type ObservedDevice = (typeof ObservedDevice)[keyof typeof ObservedDevice];

/** Device lines routed to the hart, or a device's input line to the PLIC. */
export const plicSourceLine = 0;
export type ObservedInterruptLine = InterruptLine | typeof plicSourceLine;

export interface DeviceObserver {
  onMmioAccess?(
    attempt: bigint,
    device: ObservedDevice,
    offset: number,
    size: AccessSize,
    value: number,
    write: boolean,
  ): void;

  /** Only the device-to-PLIC route supplies a nonzero source ID. */
  onInterruptLine?(
    attempt: bigint,
    device: ObservedDevice,
    line: ObservedInterruptLine,
    asserted: boolean,
    source: number,
  ): void;
}

export type MachineObserver = HartObserver & DeviceObserver;

/** Kind indices are also the bit positions in an armed mask. */
export const ObservationKind = {
  TrapEntry: 0,
  TrapReturn: 1,
  SatpWrite: 2,
  WfiWait: 3,
  WfiWake: 4,
  PcSample: 5,
  MmioAccess: 6,
  InterruptLine: 7,
} as const;
export type ObservationKind = (typeof ObservationKind)[keyof typeof ObservationKind];

export const observationKinds: readonly ObservationKind[] = Object.values(ObservationKind);
export const allObservationMask = (1 << observationKinds.length) - 1;
export const pcSampleMask = 1 << ObservationKind.PcSample;
export const mmioAccessMask = 1 << ObservationKind.MmioAccess;
export const defaultObservationMask = allObservationMask & ~(pcSampleMask | mmioAccessMask);

export type ObservationDropCounts = Readonly<Partial<Record<ObservationKind, bigint>>>;

export interface SyscallArgumentCapture {
  /** Index in the raw a0–a7 words. */
  readonly argument: number;
  readonly bytes: Uint8Array;
  /** Requested byte count when known for write or writev. Absent for a NUL-terminated path. */
  readonly originalLength?: number;
  readonly status: "complete" | "truncated" | "unreadable";
}

export type PcSample =
  | { readonly waiting: true; readonly count: number }
  | {
      readonly waiting: false;
      readonly privilege: Privilege;
      readonly pc: number;
      /** Whether satp selected Sv32. M-mode instruction fetches still use physical addresses. */
      readonly paged: boolean;
    };

interface EventHeader {
  readonly sequence: bigint;
  readonly attempt: bigint;
}

export type ObservationEvent = EventHeader &
  (
    | {
        readonly kind: typeof ObservationKind.TrapEntry;
        readonly interrupt: boolean;
        readonly cause: number;
        readonly tval: number;
        readonly epc: number;
        readonly previousPrivilege: Privilege;
        readonly privilege: Privilege;
        readonly satp: number;
        readonly sscratch: number;
        /** Raw a0–a7 words, present for ecalls. */
        readonly args?: readonly number[];
        readonly captures?: readonly SyscallArgumentCapture[];
      }
    | {
        readonly kind: typeof ObservationKind.TrapReturn;
        readonly instruction: TrapReturnInstruction;
        readonly previousPrivilege: Privilege;
        readonly privilege: Privilege;
        readonly pc: number;
        readonly satp: number;
        readonly sscratch: number;
        readonly a0: number;
        readonly a1: number;
      }
    | {
        readonly kind: typeof ObservationKind.SatpWrite;
        readonly privilege: Privilege;
        readonly oldValue: number;
        readonly newValue: number;
      }
    | {
        readonly kind: typeof ObservationKind.WfiWait | typeof ObservationKind.WfiWake;
        readonly privilege: Privilege;
        readonly pc: number;
      }
    | ({ readonly kind: typeof ObservationKind.PcSample } & PcSample)
    | {
        readonly kind: typeof ObservationKind.MmioAccess;
        readonly device: ObservedDevice;
        readonly offset: number;
        readonly size: AccessSize;
        readonly value: number;
        readonly write: boolean;
      }
    | {
        readonly kind: typeof ObservationKind.InterruptLine;
        readonly device: ObservedDevice;
        readonly line: ObservedInterruptLine;
        readonly asserted: boolean;
        readonly source: number;
      }
  );

export interface ObservationGap {
  readonly kind: "gap";
  readonly firstSequence: bigint;
  readonly lastSequence: bigint;
  readonly dropped: ObservationDropCounts;
}

export interface ObservationBatch {
  readonly generation: number;
  readonly entries: readonly (ObservationEvent | ObservationGap)[];
  readonly dropped: ObservationDropCounts;
  readonly nextSequence: bigint;
}

export interface ObservationArming {
  readonly mask: number;
  readonly changedMask: number;
  /** Apply after the accompanying batch and before the event at this sequence. */
  readonly sequence: bigint;
}
