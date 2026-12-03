import type {
  MachineStatus,
  MachineToUiMessage,
  StopReason,
  UiToMachineMessage,
} from "@benchtop-riscv/core";
import { ElfError, parseElf } from "@benchtop-riscv/elf";
import type { ElfFile } from "@benchtop-riscv/elf";
import { createTestBoard, createVirtBoard, LoadError } from "@benchtop-riscv/machine";
import type { TestBoard, VirtBoard, VirtBootImages } from "@benchtop-riscv/machine";

type LoadedProgram =
  | { kind: "test"; board: TestBoard; elf: ElfFile }
  | { kind: "virt"; board: VirtBoard; images: VirtBootImages };

/** The ISA the machine implements; it grows with the milestones. */
export const supportedIsa = "rv32ima";
const sliceBudget = 10_000;
const stateIntervalMs = 100;

/** schedule must enqueue a later task, allowing incoming Worker messages between slices. */
export interface WorkerScheduler {
  schedule(task: () => void): void;
  now(): number;
}

/** Handles messages inside the machine Worker. Kept free of Worker globals for unit tests. */
export function createWorkerHost(
  post: (message: MachineToUiMessage) => void,
  scheduler: WorkerScheduler,
) {
  let program: LoadedProgram | undefined;
  const input: Uint8Array[] = [];
  const output: number[] = [];
  let status: MachineStatus = "empty";
  let stopReason: StopReason | undefined;
  let generation = 0;
  let lastStateAt = -Infinity;

  function inspectInstruction(board: TestBoard | VirtBoard): number | undefined {
    try {
      const address = board.hart.debugTranslate(board.hart.pc);
      return address === undefined ? undefined : board.readWord(address);
    } catch {
      // A snapshot can still report registers and a stop reason if inspection fails.
      return undefined;
    }
  }

  function postState(): void {
    const board = program?.board;
    const hart = board?.hart;
    post({
      type: "state",
      status,
      pc: hart?.pc ?? 0,
      x: hart ? Array.from(hart.x) : Array<number>(32).fill(0),
      instret: hart?.instret ?? 0,
      instruction: board ? inspectInstruction(board) : undefined,
      stopReason,
    });
    lastStateAt = scheduler.now();
  }

  function recordFault(error: unknown): void {
    const message =
      error instanceof Error
        ? error.message
        : typeof error === "string"
          ? error
          : "Unexpected machine error";
    generation++;
    status = "fault";
    stopReason = { kind: "fatal", message };
  }

  function markLoaded(): void {
    input.length = 0;
    output.length = 0;
    generation++;
    status = "loaded";
    stopReason = undefined;
  }

  function deliverInput(board: VirtBoard): void {
    while (input[0]) {
      const bytes = input[0];
      const accepted = board.pushInput(bytes);
      if (accepted < bytes.length) {
        // Retry the remainder at the next boundary after the guest has had a chance to read.
        if (accepted > 0) input[0] = bytes.subarray(accepted);
        break;
      }
      input.shift();
    }
  }

  function execute(count: number): void {
    if (!program) return;
    try {
      if (program.kind === "virt") deliverInput(program.board);
      stopReason = program.board.run(count);
      switch (stopReason.kind) {
        case "halt":
          status = "halted";
          break;
        case "fatal":
          status = "fault";
          break;
        case "breakpoint":
          status = "paused";
          break;
        case "budget":
          break;
      }
    } catch (error) {
      recordFault(error);
    }
    if (output.length > 0) {
      try {
        post({ type: "consoleOutput", bytes: Uint8Array.from(output) });
      } catch (error) {
        if (status !== "fault") recordFault(error);
      } finally {
        output.length = 0;
      }
    }
  }

  function scheduleSlice(): void {
    const token = generation;
    scheduler.schedule(() => {
      // Ignore invalidated slices even if another run command has started execution.
      if (token !== generation || status !== "running") return;
      execute(sliceBudget);
      if (status !== "running" || scheduler.now() - lastStateAt >= stateIntervalMs) postState();
      if (status === "running") scheduleSlice();
    });
  }

  return {
    handle(message: UiToMachineMessage): void {
      switch (message.type) {
        case "hello":
          post({ type: "ready", isa: supportedIsa });
          return;
        case "load": {
          try {
            const elf = parseElf(new Uint8Array(message.image));
            const target = program?.kind === "test" ? program.board : createTestBoard();
            // The board validates before changing RAM, preserving a running
            // program and its reset image when a replacement is rejected.
            target.load(elf);
            program = { kind: "test", board: target, elf };
          } catch (error) {
            if (error instanceof ElfError || error instanceof LoadError) {
              post({
                type: "loadError",
                code: error.code,
                message: `${message.name}: ${error.message}`,
              });
            } else {
              recordFault(error);
            }
            break;
          }
          markLoaded();
          break;
        }
        case "boot": {
          try {
            const images: VirtBootImages = {
              firmware: {
                format: message.firmware.format,
                bytes: new Uint8Array(message.firmware.image),
                runtimeSize: message.firmware.runtimeSize,
              },
              kernel: new Uint8Array(message.kernel),
              initramfs: new Uint8Array(message.initramfs),
              bootargs: message.bootargs,
            };
            const target =
              program?.kind === "virt"
                ? program.board
                : createVirtBoard({ onTransmit: (byte) => output.push(byte) });
            target.load(images);
            program = { kind: "virt", board: target, images };
            markLoaded();
          } catch (error) {
            recordFault(error);
          }
          break;
        }
        case "consoleInput":
          if (program?.kind === "virt" && message.bytes.length > 0) input.push(message.bytes);
          return;
        case "run":
          if (status === "loaded" || status === "paused") {
            status = "running";
            scheduleSlice();
          }
          break;
        case "pause":
          if (status === "running") {
            generation++;
            status = "paused";
          }
          break;
        case "step":
          if (
            (status === "loaded" || status === "paused") &&
            Number.isSafeInteger(message.count) &&
            message.count > 0
          ) {
            status = "paused";
            execute(message.count);
          }
          break;
        case "reset":
          if (program) {
            try {
              if (program.kind === "virt") program.board.load(program.images);
              else program.board.load(program.elf);
              markLoaded();
            } catch (error) {
              recordFault(error);
            }
          }
          break;
      }
      postState();
    },
  };
}
