/** Stable package identity. */
export const packageName = "@benchtop-riscv/core";
export { BusError } from "./bus.js";
export type { AccessSize, Bus, BusAccessKind, Device, RamWindow } from "./bus.js";
export { MachineInterrupt, SupervisorInterrupt } from "./interrupts.js";
export type {
  InterruptLine,
  InterruptSource,
  LevelInterruptLine,
  TimeSource,
} from "./interrupts.js";
export {
  allObservationMask,
  defaultObservationMask,
  ObservationKind,
  observationKinds,
} from "./observation.js";
export type {
  HartObserver,
  ObservationArming,
  ObservationBatch,
  ObservationDropCounts,
  ObservationEvent,
  ObservationGap,
  Privilege,
  TrapReturnInstruction,
} from "./observation.js";
export type { StopReason } from "./stop-reason.js";
export type {
  MachineState,
  MachineStatus,
  MachineToUiMessage,
  UiToMachineMessage,
} from "./protocol.js";
