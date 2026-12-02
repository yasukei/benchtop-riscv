/** Stable package identity. */
export const packageName = "@benchtop-riscv/machine";

export { createTestBoard, LoadError } from "./test-board.js";
export type { LoadErrorCode, TestBoard } from "./test-board.js";
export { createVirtBoard } from "./virt-board.js";
export type { VirtBoard, VirtBoardOptions, VirtBootImages } from "./virt-board.js";
