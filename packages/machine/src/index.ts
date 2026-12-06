/** Stable package identity. */
export const packageName = "@benchtop-riscv/machine";

export {
  clintRegisterNames,
  plicRegisterNames,
  plicSupervisorClaimComplete,
  uartRegisterNames,
} from "@benchtop-riscv/devices";

export { createTestBoard, LoadError } from "./test-board.js";
export type { LoadErrorCode, TestBoard, TestDeviceSnapshot } from "./test-board.js";
export { createVirtBoard } from "./virt-board.js";
export type {
  VirtBoard,
  VirtBoardOptions,
  VirtBootImages,
  VirtDeviceSnapshot,
} from "./virt-board.js";
