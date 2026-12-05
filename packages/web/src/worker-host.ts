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
const maxBacklogMs = 100;
const sleepHorizonMs = 60_000;

interface Sleep {
  readonly wakeAt: number;
  cancel?: () => void;
}

function earlier(left: bigint, right: bigint): bigint {
  return left < right ? left : right;
}

/** schedule must enqueue a later task, allowing incoming Worker messages between slices. */
export interface WorkerScheduler {
  schedule(task: () => void): void;
  scheduleDelayed(task: () => void, delayMs: number): () => void;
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
  let anchor = { time: 0, attempt: 0n };
  let sleep: Sleep | undefined;
  let tryInput = false;

  function cancelSleep(): void {
    const pending = sleep;
    sleep = undefined;
    pending?.cancel?.();
  }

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
    cancelSleep();
    generation++;
    status = "fault";
    stopReason = { kind: "fatal", message };
  }

  function markLoaded(): void {
    cancelSleep();
    input.length = 0;
    tryInput = false;
    output.length = 0;
    generation++;
    status = "loaded";
    stopReason = undefined;
  }

  function deliverInput(board: VirtBoard): void {
    tryInput = false;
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

  function execute(count: number, withInput = true): void {
    if (!program) return;
    try {
      const board = withInput && program.kind === "virt" ? program.board : undefined;
      if (board) deliverInput(board);
      const couldDrainFifo = board && (!board.waiting || count > 1);
      stopReason = program.board.run(count);
      // A slice can drain the FIFO and enter wfi before the next delivery.
      // Retry once before sleeping, even without another consoleInput message.
      if (couldDrainFifo && board.waiting && input.length > 0) tryInput = true;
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

  function allowance(board: VirtBoard, now: number, wakeAt?: number): bigint {
    const perMs = Number(board.virtualAttemptsPerSecond) / 1000;
    if (wakeAt !== undefined) {
      // Time spent deliberately asleep counts. Only excess lateness is dropped.
      anchor.time += Math.max(0, now - wakeAt - maxBacklogMs);
    }
    const allowed = anchor.attempt + BigInt(Math.floor((now - anchor.time) * perMs));
    if (wakeAt !== undefined) return allowed;

    const limit = board.attemptCount + BigInt(maxBacklogMs * perMs);
    if (allowed <= limit) return allowed;
    anchor = { time: now - maxBacklogMs, attempt: board.attemptCount };
    return limit;
  }

  function waitForAttempts(gap: bigint, perMs: number, now: number): void {
    const horizon = BigInt(sleepHorizonMs * perMs);
    const delayMs = Number(earlier(gap, horizon)) / perMs;
    const pending: Sleep = { wakeAt: now + delayMs };
    sleep = pending;
    pending.cancel = scheduler.scheduleDelayed(() => {
      if (sleep !== pending || status !== "running") return;
      sleep = undefined;
      runSlice(pending.wakeAt);
    }, delayMs);
  }

  function synchronizeSleepingGuest(): void {
    if (!sleep || program?.kind !== "virt") return;
    const { wakeAt } = sleep;
    cancelSleep();

    const board = program.board;
    if (!board.waiting) return;
    const allowed = allowance(board, scheduler.now(), wakeAt);
    const deadline = board.nextDeadline;
    // Reach the first deadline at most. The next slice handles its interrupt
    // and any instructions that follow it, with the usual execution budget.
    const target = deadline === undefined ? allowed : earlier(allowed, deadline);
    let remaining = target - board.attemptCount;
    while (remaining > 0n && status === "running") {
      const count = earlier(remaining, BigInt(Number.MAX_SAFE_INTEGER));
      execute(Number(count), false);
      remaining -= count;
    }
  }

  function runSlice(wakeAt?: number): void {
    let count = sliceBudget;
    let withInput = true;
    if (program?.kind === "virt") {
      const board = program.board;
      const now = scheduler.now();
      const allowed = allowance(board, now, wakeAt);
      const current = board.attemptCount;
      const perMs = Number(board.virtualAttemptsPerSecond) / 1000;
      if (tryInput && (board.waiting || current > allowed)) {
        // One attempt lets the hart see a UART interrupt without running a
        // full slice ahead of real time or polling a full FIFO while waiting.
        count = 1;
      } else if (board.waiting) {
        const deadline = board.nextDeadline;
        if (deadline === undefined) {
          sleep = { wakeAt: Infinity };
          return;
        }
        const checkpoint = earlier(deadline, current + BigInt(sleepHorizonMs * perMs));
        if (checkpoint > allowed) {
          waitForAttempts(checkpoint - allowed, perMs, now);
          return;
        }
        // The hart checks interrupts at the start of an attempt. Include the
        // deadline attempt itself, then yield before executing a busy slice.
        count = Number(earlier(allowed, deadline) - current + (deadline <= allowed ? 1n : 0n));
        withInput = false;
      } else if (current > allowed) {
        waitForAttempts(current - allowed, perMs, now);
        return;
      }
    }

    execute(count, withInput);
    if (status !== "running" || scheduler.now() - lastStateAt >= stateIntervalMs) postState();
    if (status === "running") scheduleSlice();
  }

  function scheduleSlice(): void {
    const token = generation;
    scheduler.schedule(() => {
      // Ignore invalidated slices even if another run command has started execution.
      if (token === generation && status === "running") runSlice();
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
          if (program?.kind === "virt" && message.bytes.length > 0) {
            const wasSleeping = sleep !== undefined;
            synchronizeSleepingGuest();
            input.push(message.bytes);
            tryInput = true;
            if (wasSleeping) {
              if (status === "running") scheduleSlice();
              else postState();
            }
          }
          return;
        case "run":
          if (status === "loaded" || status === "paused") {
            if (program?.kind === "virt") {
              anchor = { time: scheduler.now(), attempt: program.board.attemptCount };
            }
            status = "running";
            scheduleSlice();
          }
          break;
        case "pause":
          if (status === "running") {
            synchronizeSleepingGuest();
            generation++;
            if (status === "running") status = "paused";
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
