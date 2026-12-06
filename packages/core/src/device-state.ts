import type { ObservedDevice } from "./observation.js";

export interface DeviceRegion {
  readonly device: ObservedDevice | "ram" | "htif";
  readonly base: number;
  readonly size: number;
  readonly register?: "tohost" | "fromhost";
}

export interface ClintSnapshot {
  readonly mtime: bigint;
  readonly mtimecmp: bigint;
  readonly msip: number;
  readonly msipAsserted: boolean;
  readonly mtip: boolean;
  readonly attemptsPerTick: bigint;
  /** Attempt at which the current mtime tick started. */
  readonly tickStartAttempt: bigint;
}

interface PlicContextSnapshot {
  /** Packed enable bits. Word n covers source IDs 32n through 32n + 31. */
  readonly enable: readonly number[];
  readonly threshold: number;
}

export interface PlicSnapshot {
  readonly sources: readonly {
    readonly id: number;
    readonly pending: boolean;
    readonly priority: number;
  }[];
  readonly claimedSources: readonly number[];
  readonly machine: PlicContextSnapshot;
  readonly supervisor: PlicContextSnapshot;
  readonly meip: boolean;
  readonly seip: boolean;
}

export interface UartSnapshot {
  readonly asserted: boolean;
  readonly ier: number;
  readonly lcr: number;
  /** Whether a later RBR read can consume a byte, regardless of IER. */
  readonly receivePending: boolean;
  readonly transmitPending: boolean;
}

interface BoardDeviceSnapshot {
  /** Completed attempts at the observation batch watermark. */
  readonly attemptCount: bigint;
  readonly regions: readonly DeviceRegion[];
  readonly clint: ClintSnapshot;
}

export interface TestDeviceSnapshot extends BoardDeviceSnapshot {
  readonly board: "test";
}

export interface VirtDeviceSnapshot extends BoardDeviceSnapshot {
  readonly board: "virt";
  readonly uartInterruptSource: number;
  readonly plic: PlicSnapshot;
  readonly uart: UartSnapshot;
}

export type DeviceSnapshot = TestDeviceSnapshot | VirtDeviceSnapshot;
