// Messages between the UI thread and the machine Worker (ADR 0004). Every message is plain,
// structured-cloneable data. Image buffers are transferred to the Worker.

import type { ObservationArming, ObservationBatch } from "./observation.js";
import type { StopReason } from "./stop-reason.js";

export type MachineStatus = "empty" | "loaded" | "running" | "paused" | "halted" | "fault";

/** A snapshot, with zeroed registers and PC before an image is loaded. */
export interface MachineState {
  status: MachineStatus;
  pc: number;
  x: number[];
  instret: number;
  instruction: number | undefined;
  stopReason: StopReason | undefined;
}

/** Sent by the UI to the machine Worker. Commands that reply with state carry a request ID. */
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
  | { type: "setObservationMask"; requestId: number; mask: number };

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
  | { type: "loadError"; requestId: number; code: string; message: string };
