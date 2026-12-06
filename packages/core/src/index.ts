/** Stable package identity. */
export const packageName = "@benchtop-riscv/core";
export { BusError } from "./bus.js";
export type { AccessSize, Bus, BusAccessKind, Device, RamWindow } from "./bus.js";
export type {
  ClintSnapshot,
  DeviceRegion,
  DeviceSnapshot,
  PlicSnapshot,
  TestDeviceSnapshot,
  UartSnapshot,
  VirtDeviceSnapshot,
} from "./device-state.js";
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
  mmioAccessMask,
  ObservedDevice,
  plicSourceLine,
  ObservationKind,
  observationKinds,
  pcSampleInterval,
  pcSampleMask,
} from "./observation.js";
export type {
  DeviceObserver,
  HartObserver,
  MachineObserver,
  ObservedInterruptLine,
  ObservationArming,
  ObservationBatch,
  ObservationDropCounts,
  ObservationEvent,
  ObservationGap,
  PcSample,
  Privilege,
  SyscallArgumentCapture,
  TrapReturnInstruction,
} from "./observation.js";
export type { StopReason } from "./stop-reason.js";
export { cpuCsrAddresses } from "./protocol.js";
export type {
  CpuCsr,
  CpuSnapshot,
  MachineState,
  MachineStatus,
  MachineToUiMessage,
  UiToMachineMessage,
} from "./protocol.js";
export type {
  MemoryAccess,
  Sv32FaultReason,
  Sv32Walk,
  Sv32WalkOutcome,
  Sv32WalkStep,
} from "./translation.js";
