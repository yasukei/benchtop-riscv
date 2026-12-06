import { cpuCsrAddresses } from "@benchtop-riscv/core";
import type {
  CpuSnapshot,
  MachineStatus,
  MachineToUiMessage,
  ObservationArming,
  StopReason,
  UiToMachineMessage,
} from "@benchtop-riscv/core";
import { ElfError, parseElf } from "@benchtop-riscv/elf";
import type { ElfFile } from "@benchtop-riscv/elf";
import { createTestBoard, createVirtBoard, LoadError } from "@benchtop-riscv/machine";
import type { TestBoard, VirtBoard, VirtBootImages } from "@benchtop-riscv/machine";

import { ObservationRecorder } from "./observation/recorder.js";

type LoadedProgram =
  | { kind: "test"; board: TestBoard; elf: ElfFile }
  | { kind: "virt"; board: VirtBoard; images: VirtBootImages };

function inspectCpu(program: LoadedProgram): CpuSnapshot {
  const { hart } = program.board;
  const csrs = Object.fromEntries(
    Object.entries(cpuCsrAddresses).map(([name, address]) => [name, hart.debugReadCsr(address)]),
  ) as CpuSnapshot["csrs"];
  return {
    board: program.kind,
    privilege: hart.privilege,
    waiting: hart.waiting,
    attemptCount: hart.getAttemptCount(),
    ...(program.kind === "virt"
      ? { virtualAttemptsPerSecond: program.board.virtualAttemptsPerSecond }
      : {}),
    csrs,
  };
}

/** The ISA the machine implements; it grows with the milestones. */
export const supportedIsa = "rv32ima";
const sliceBudget = 10_000;
const stateIntervalMs = 100;
const maxBacklogMs = 100;
const sleepHorizonMs = 60_000;

interface Sleep {
  readonly wakeAt: number;
  readonly wakeAttempt?: bigint;
  cancel?: () => void;
}

function earlier(left: bigint, right: bigint): bigint {
  return left < right ? left : right;
}

function waitingSliceEnd(allowed: bigint, deadline: bigint | undefined): bigint {
  // A deadline is serviced at the start of its attempt.
  return deadline !== undefined && deadline <= allowed ? deadline + 1n : allowed;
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
  let sliceToken = 0;
  let generation = 0;
  const recorder = new ObservationRecorder();
  let lastStateAt = -Infinity;
  let lastWaiting: boolean | undefined;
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

  function postState(requestId?: number, observationArming?: ObservationArming): void {
    const board = program?.board;
    const hart = board?.hart;
    const cpu = program && inspectCpu(program);
    post({
      type: "state",
      ...(requestId === undefined ? {} : { requestId }),
      status,
      pc: hart?.pc ?? 0,
      x: hart ? Array.from(hart.x) : Array<number>(32).fill(0),
      instret: hart?.instret ?? 0,
      cpu,
      devices: board?.inspectDevices(),
      instruction: board ? inspectInstruction(board) : undefined,
      stopReason,
      observation: recorder.drain(generation),
      ...(observationArming === undefined ? {} : { observationArming }),
    });
    lastStateAt = scheduler.now();
    lastWaiting = cpu?.waiting;
  }

  function recordFault(error: unknown): void {
    const message =
      error instanceof Error
        ? error.message
        : typeof error === "string"
          ? error
          : "Unexpected machine error";
    cancelSleep();
    sliceToken++;
    status = "fault";
    stopReason = { kind: "fatal", message };
  }

  function markLoaded(): void {
    cancelSleep();
    input.length = 0;
    tryInput = false;
    output.length = 0;
    sliceToken++;
    generation++;
    recorder.clear();
    program?.board.hart.setPcSampling(recorder.sampling);
    // The observer reads as U-mode before the trap handler can change satp or the buffer.
    const hart = program?.kind === "virt" ? program.board.hart : undefined;
    recorder.setSyscallMemoryReader(
      hart && ((address, buffer) => hart.debugReadVirtualMemory(address, buffer, 0)),
    );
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

  function allowance(board: VirtBoard, now: number, pendingSleep?: Sleep): bigint {
    const perMs = Number(board.virtualAttemptsPerSecond) / 1000;
    if (pendingSleep) {
      // Time spent deliberately asleep counts. Only excess lateness is dropped.
      anchor.time += Math.max(0, now - pendingSleep.wakeAt - maxBacklogMs);
    }
    const allowed = anchor.attempt + BigInt(Math.floor((now - anchor.time) * perMs));
    if (pendingSleep) {
      const { wakeAt, wakeAttempt } = pendingSleep;
      // Rounding the elapsed time can leave the allowance one attempt short.
      if (wakeAttempt !== undefined && now >= wakeAt && allowed < wakeAttempt) return wakeAttempt;
      return allowed;
    }

    const limit = board.attemptCount + BigInt(maxBacklogMs * perMs);
    if (allowed <= limit) return allowed;
    anchor = { time: now - maxBacklogMs, attempt: board.attemptCount };
    return limit;
  }

  function waitForAttempt(target: bigint, allowed: bigint, perMs: number, now: number): void {
    const horizon = BigInt(sleepHorizonMs * perMs);
    const gap = earlier(target - allowed, horizon);
    const delayMs = Number(gap) / perMs;
    const pending: Sleep = { wakeAt: now + delayMs, wakeAttempt: allowed + gap };
    sleep = pending;
    pending.cancel = scheduler.scheduleDelayed(() => {
      if (sleep !== pending || status !== "running") return;
      sleep = undefined;
      runSlice(pending);
    }, delayMs);
  }

  function planWaitingSlice(board: VirtBoard, now: number, allowed: bigint): number | undefined {
    const deadline = board.nextDeadline;
    if (deadline === undefined) {
      sleep = { wakeAt: Infinity };
      return;
    }
    const current = board.attemptCount;
    const perMs = Number(board.virtualAttemptsPerSecond) / 1000;
    const checkpoint = earlier(deadline, current + BigInt(sleepHorizonMs * perMs));
    if (checkpoint > allowed) {
      waitForAttempt(checkpoint, allowed, perMs, now);
      return;
    }
    return Number(waitingSliceEnd(allowed, deadline) - current);
  }

  function synchronizeWaitingGuest(): void {
    if (status !== "running" || program?.kind !== "virt") return;
    const pending = sleep;
    cancelSleep();

    const board = program.board;
    if (!board.waiting) return;
    const allowed = allowance(board, scheduler.now(), pending);
    // Service elapsed deadlines before applying the command. Once the hart
    // wakes, leave further guest execution to the next slice.
    while (board.waiting && status === "running") {
      const remaining = waitingSliceEnd(allowed, board.nextDeadline) - board.attemptCount;
      if (remaining <= 0n) break;
      execute(Number(earlier(remaining, BigInt(Number.MAX_SAFE_INTEGER))), false);
    }
  }

  function runSlice(pendingSleep?: Sleep): void {
    let count = sliceBudget;
    let withInput = true;
    const board = program?.kind === "virt" ? program.board : undefined;
    const wasWaiting = board?.waiting;
    if (board) {
      const now = scheduler.now();
      const allowed = allowance(board, now, pendingSleep);
      const current = board.attemptCount;
      if (tryInput && (wasWaiting || current > allowed)) {
        // One attempt lets the hart see a UART interrupt without running a
        // full slice ahead of real time or polling a full FIFO while waiting.
        count = 1;
      } else if (wasWaiting) {
        const waitingBudget = planWaitingSlice(board, now, allowed);
        if (waitingBudget === undefined) return;
        count = waitingBudget;
        withInput = false;
      } else if (current > allowed) {
        waitForAttempt(current, allowed, Number(board.virtualAttemptsPerSecond) / 1000, now);
        return;
      }
    }

    execute(count, withInput);
    // Report WFI transitions even within the snapshot interval. A sleeping guest
    // may have no deadline that would bring the Worker back to post its state.
    if (
      status !== "running" ||
      program?.board.hart.waiting !== lastWaiting ||
      scheduler.now() - lastStateAt >= stateIntervalMs
    ) {
      postState();
    }
    if (status !== "running") return;
    if (!wasWaiting && board?.waiting && !tryInput) {
      // A busy slice that reaches wfi can arm its sleep before yielding.
      const now = scheduler.now();
      if (planWaitingSlice(board, now, allowance(board, now)) === undefined) return;
    }
    scheduleSlice();
  }

  function scheduleSlice(): void {
    const token = sliceToken;
    scheduler.schedule(() => {
      // Ignore invalidated slices even if another run command has started execution.
      if (token === sliceToken && status === "running") runSlice();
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
            const target =
              program?.kind === "test"
                ? program.board
                : createTestBoard({ observer: recorder.observer });
            // The board validates before changing RAM, preserving a running
            // program and its reset image when a replacement is rejected.
            target.load(elf);
            program = { kind: "test", board: target, elf };
          } catch (error) {
            if (error instanceof ElfError || error instanceof LoadError) {
              post({
                type: "loadError",
                requestId: message.requestId,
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
                : createVirtBoard({
                    onTransmit: (byte) => output.push(byte),
                    observer: recorder.observer,
                  });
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
            const wasRunning = status === "running";
            const wasSleeping = sleep !== undefined;
            synchronizeWaitingGuest();
            input.push(message.bytes);
            tryInput = true;
            if (wasSleeping && status === "running") scheduleSlice();
            else if (wasRunning && status !== "running") postState();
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
            synchronizeWaitingGuest();
            sliceToken++;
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
        case "walkTranslation": {
          const hart = program?.board.hart;
          post({
            type: "translationWalk",
            requestId: message.requestId,
            generation,
            walk: hart?.debugWalkTranslation(message.address ?? hart.pc, message.access),
          });
          return;
        }
        case "setObservationMask": {
          const wasSampling = recorder.sampling;
          const arming = recorder.setMask(message.mask);
          if (recorder.sampling !== wasSampling) {
            program?.board.hart.setPcSampling(recorder.sampling);
          }
          postState(message.requestId, arming);
          return;
        }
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
      postState(message.requestId);
    },
  };
}
