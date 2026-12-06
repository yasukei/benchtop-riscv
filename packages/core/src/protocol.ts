// Messages between the UI thread and the machine Worker (ADR 0004). Every message is plain,
// structured-cloneable data. Image buffers are transferred to the Worker.

import type { DeviceSnapshot } from "./device-state.js";
import type { ObservationArming, ObservationBatch, Privilege } from "./observation.js";
import type { StopReason } from "./stop-reason.js";
import type { MemoryAccess, Sv32Walk } from "./translation.js";

export type MachineStatus = "empty" | "loaded" | "running" | "paused" | "halted" | "fault";

/** RV32 CSR addresses read for the CPU state view. */
export const cpuCsrAddresses = {
  mstatus: 0x300,
  mie: 0x304,
  mip: 0x344,
  mtvec: 0x305,
  mepc: 0x341,
  mcause: 0x342,
  mtval: 0x343,
  medeleg: 0x302,
  mideleg: 0x303,
  stvec: 0x105,
  sepc: 0x141,
  scause: 0x142,
  stval: 0x143,
  satp: 0x180,
} as const;

export type CpuCsr = keyof typeof cpuCsrAddresses;

export interface CpuSnapshot {
  board: "test" | "virt";
  privilege: Privilege;
  waiting: boolean;
  attemptCount: bigint;
  /** Nominal guest clock rate when the board defines one. */
  virtualAttemptsPerSecond?: bigint;
  csrs: Record<CpuCsr, number | undefined>;
}

/** A snapshot, with zeroed registers and PC before an image is loaded. */
export interface MachineState {
  status: MachineStatus;
  pc: number;
  x: number[];
  instret: number;
  cpu: CpuSnapshot | undefined;
  devices: DeviceSnapshot | undefined;
  instruction: number | undefined;
  stopReason: StopReason | undefined;
}

/** Sent by the UI to the machine Worker. Commands with direct replies carry a request ID. */
export type UiToMachineMessage =
  | { type: "hello" }
  | { type: "load"; requestId: number; name: string; image: ArrayBuffer }
  | {
      type: "boot";
      requestId: number;
      firmware: { format: "raw" | "elf"; image: ArrayBuffer; runtimeSize: number };
      kernel: ArrayBuffer;
      initramfs: ArrayBuffer;
      bootargs: string;
    }
  | { type: "consoleInput"; bytes: Uint8Array }
  | { type: "run"; requestId: number }
  | { type: "pause"; requestId: number }
  | { type: "step"; requestId: number; count: number }
  | { type: "reset"; requestId: number }
  | { type: "setObservationMask"; requestId: number; mask: number }
  // Omit the address to walk the PC at the command boundary.
  | { type: "walkTranslation"; requestId: number; access: MemoryAccess; address?: number };

/** Sent by the machine Worker to the UI. */
export type MachineToUiMessage =
  | { type: "ready"; isa: string }
  // Only a direct reply to a command carries its request ID.
  | ({
      type: "state";
      requestId?: number;
      observation: ObservationBatch;
      observationArming?: ObservationArming;
    } & MachineState)
  | { type: "consoleOutput"; bytes: Uint8Array }
  | { type: "loadError"; requestId: number; code: string; message: string }
  | { type: "translationWalk"; requestId: number; generation: number; walk: Sv32Walk | undefined };
