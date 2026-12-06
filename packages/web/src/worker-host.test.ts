import {
  defaultObservationMask,
  MachineInterrupt,
  mmioAccessMask,
  ObservedDevice,
  ObservationKind,
  pcSampleInterval,
  pcSampleMask,
} from "@benchtop-riscv/core";
import type { MachineToUiMessage, StopReason, UiToMachineMessage } from "@benchtop-riscv/core";
import * as machine from "@benchtop-riscv/machine";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWorkerHost, supportedIsa, type WorkerScheduler } from "./worker-host.js";

const base = 0x8000_0000;
const loop = 0x0000006f;
const wfi = 0x10500073;
const increment = 0x00108093; // addi x1, x1, 1

type State = Extract<MachineToUiMessage, { type: "state" }>;

/** A real ELF32 file: code and BSS in one segment, with optional HTIF symbols. */
function makeElf(
  options: { words?: number[]; htif?: boolean; address?: number } = {},
): ArrayBuffer {
  const image = new ArrayBuffer(768);
  const bytes = new Uint8Array(image);
  const view = new DataView(image);
  const u16 = (offset: number, value: number) => view.setUint16(offset, value, true);
  const u32 = (offset: number, value: number) => view.setUint32(offset, value, true);
  const words = options.words ?? [increment, increment, increment, loop];
  const address = options.address ?? base;
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1]);
  u16(16, 2);
  u16(18, 243);
  u32(20, 1);
  u32(24, address);
  u32(28, 52);
  u16(40, 52);
  u16(42, 32);
  u16(44, 1);
  u32(52, 1); // PT_LOAD
  u32(56, 128);
  u32(60, address);
  u32(64, address);
  u32(68, words.length * 4);
  u32(72, 512);
  u32(76, 7);
  words.forEach((word, index) => u32(128 + index * 4, word));
  if (options.htif) {
    u32(32, 512);
    u16(46, 40);
    u16(48, 3);
    u32(556, 2); // SHT_SYMTAB
    u32(568, 384);
    u32(572, 32);
    u32(576, 2);
    u32(588, 16);
    u32(596, 3); // SHT_STRTAB
    u32(608, 448);
    u32(612, 8);
    bytes.set([0, ...Array.from("tohost\0", (c) => c.charCodeAt(0))], 448);
    u32(400, 1);
    u32(404, base + 0x100);
    u32(408, 8);
  }
  return image;
}

interface FakeTimer {
  readonly task: () => void;
  readonly at: number;
  canceled: boolean;
}

class FakeScheduler implements WorkerScheduler {
  readonly tasks: (() => void)[] = [];
  readonly timers: FakeTimer[] = [];
  time = 0;
  schedule(task: () => void): void {
    this.tasks.push(task);
  }
  scheduleDelayed(task: () => void, delayMs: number): () => void {
    expect(delayMs).toBeGreaterThan(0);
    expect(delayMs).toBeLessThanOrEqual(2 ** 31 - 1);
    const timer = { task, at: this.time + delayMs, canceled: false };
    this.timers.push(timer);
    return () => {
      timer.canceled = true;
    };
  }
  now(): number {
    return this.time;
  }
  get nextTimer(): FakeTimer | undefined {
    return this.timers.find((timer) => !timer.canceled);
  }
  fireTimer(): void {
    const timer = this.nextTimer;
    expect(timer).toBeDefined();
    this.time = Math.max(this.time, timer!.at);
    timer!.canceled = true;
    timer!.task();
  }
  tick(elapsed = 0): void {
    this.time += elapsed;
    const task = this.tasks.shift();
    expect(task).toBeDefined();
    task!();
  }
}

function setup() {
  const posted: MachineToUiMessage[] = [];
  const scheduler = new FakeScheduler();
  const host = createWorkerHost((message) => posted.push(message), scheduler);
  return {
    host,
    posted,
    scheduler,
    load(image = makeElf()) {
      host.handle({ type: "load", requestId: 1, name: "test.elf", image });
    },
    state(): State {
      const state = posted.findLast((message): message is State => message.type === "state");
      expect(state).toBeDefined();
      return state!;
    },
  };
}

afterEach(() => vi.restoreAllMocks());

describe("createWorkerHost", () => {
  it("answers hello with ready and the supported ISA", () => {
    const { host, posted } = setup();
    host.handle({ type: "hello" });
    expect(posted).toEqual([{ type: "ready", isa: supportedIsa }]);
  });

  it("replies to a walk with its ID and generation without publishing machine state", () => {
    const { host, load, posted, state, scheduler } = setup();
    host.handle({ type: "walkTranslation", requestId: 10, access: "fetch" });
    expect(posted).toEqual([
      { type: "translationWalk", requestId: 10, generation: 0, walk: undefined },
    ]);

    load();
    host.handle({ type: "step", requestId: 11, count: 1 });
    const paused = state();
    const count = posted.length;
    host.handle({ type: "walkTranslation", requestId: 12, access: "load" });
    host.handle({ type: "walkTranslation", requestId: 13, access: "store", address: 0 });
    expect(posted.slice(count)).toMatchObject([
      {
        type: "translationWalk",
        requestId: 12,
        generation: 1,
        walk: {
          address: base + 4,
          access: "load",
          steps: [],
          outcome: { kind: "physical", reason: "bare", address: base + 4 },
        },
      },
      {
        type: "translationWalk",
        requestId: 13,
        generation: 1,
        walk: {
          address: 0,
          access: "store",
          steps: [],
          outcome: { kind: "physical", reason: "bare", address: 0 },
        },
      },
    ]);
    expect(scheduler.tasks).toHaveLength(0);
    expect(state()).toBe(paused);
  });

  it("loads a real ELF and snapshots all registers and the next instruction", () => {
    const { load, state } = setup();
    load();
    expect(state()).toEqual({
      type: "state",
      requestId: 1,
      observation: { generation: 1, entries: [], dropped: {}, nextSequence: 0n },
      status: "loaded",
      pc: base,
      x: Array(32).fill(0),
      instret: 0,
      devices: {
        board: "test",
        attemptCount: 0n,
        regions: [
          { device: "ram", base, size: 16 * 1024 * 1024 },
          { device: ObservedDevice.Clint, base: 0x0200_0000, size: 0x1_0000 },
        ],
        clint: {
          attemptsPerTick: 10n,
          tickStartAttempt: 0n,
          mtime: 0n,
          mtimecmp: 0xffff_ffff_ffff_ffffn,
          msip: 0,
          msipAsserted: false,
          mtip: false,
        },
      },
      cpu: {
        board: "test",
        privilege: 3,
        waiting: false,
        attemptCount: 0n,
        csrs: {
          mstatus: 0,
          mie: 0,
          mip: 0,
          mtvec: 0,
          mepc: 0,
          mcause: 0,
          mtval: 0,
          medeleg: 0,
          mideleg: 0,
          stvec: 0,
          sepc: 0,
          scause: 0,
          stval: 0,
          satp: 0,
        },
      },
      instruction: increment,
      stopReason: undefined,
    });
  });

  it("snapshots changed CSRs, supervisor privilege and WFI with an exact attempt count", () => {
    const { host, load, state } = setup();
    load(
      makeElf({
        words: [
          0x08000093, // addi x1, x0, 128
          0x30509073, // csrw mtvec, x1
          0x00100093, // addi x1, x0, 1
          0x00b09093, // slli x1, x1, 11
          0x30009073, // csrw mstatus, x1 (MPP = S-mode)
          0x00000097, // auipc x1, 0
          0x01008093, // addi x1, x1, 16 (address of wfi)
          0x34109073, // csrw mepc, x1
          0x30200073, // mret
          wfi,
        ],
      }),
    );
    host.handle({ type: "step", requestId: 3, count: 12 });
    expect(state()).toMatchObject({
      instret: 10,
      cpu: {
        board: "test",
        privilege: 1,
        waiting: true,
        attemptCount: 12n,
        csrs: { mstatus: 0x80, mtvec: 0x80, mepc: base + 36 },
      },
    });
  });

  it.each([0, 3])("runs in scheduled slices until HTIF halts with exit code %i", (exitCode) => {
    const { host, load, state, scheduler } = setup();
    // LUI base; ADDI result; SW result to tohost; JAL loop.
    load(
      makeElf({
        htif: true,
        words: [0x800000b7, ((exitCode * 2 + 1) << 20) | 0x113, 0x1020a023, loop],
      }),
    );
    host.handle({ type: "run", requestId: 3 });
    expect(state()).toMatchObject({ status: "running", requestId: 3, instret: 0 });
    scheduler.tick();
    expect(state()).toMatchObject({
      status: "halted",
      instret: 10_000,
      stopReason: { kind: "halt", exitCode },
    });
    expect(state()).not.toHaveProperty("requestId");
    expect(scheduler.tasks).toHaveLength(0);
    host.handle({ type: "run", requestId: 3 });
    host.handle({ type: "step", requestId: 5, count: 1 });
    expect(state().instret).toBe(10_000);
    expect(scheduler.tasks).toHaveLength(0);
  });

  it("steps by the requested count and keeps previous snapshots independent", () => {
    const { host, load, state } = setup();
    load();
    const loaded = state();
    host.handle({ type: "step", requestId: 5, count: 2 });
    expect(state()).toMatchObject({
      status: "paused",
      requestId: 5,
      pc: base + 8,
      instret: 2,
      instruction: increment,
      stopReason: { kind: "budget" },
    });
    expect(state().x[1]).toBe(2);
    host.handle({ type: "step", requestId: 5, count: 1 });
    expect(state()).toMatchObject({ pc: base + 12, instret: 3, instruction: loop });
    expect(loaded.x).toEqual(Array(32).fill(0));
  });

  it("pauses between slices and resumes without reviving an old queued slice", () => {
    const { host, load, state, scheduler } = setup();
    load();
    host.handle({ type: "run", requestId: 3 });
    scheduler.tick(100);
    expect(state().instret).toBe(10_000);
    host.handle({ type: "pause", requestId: 4 });
    expect(state()).toMatchObject({ status: "paused", requestId: 4 });
    host.handle({ type: "run", requestId: 3 });
    scheduler.tick(100); // The slice queued before pause is stale.
    expect(state().instret).toBe(10_000);
    scheduler.tick(100);
    expect(state().instret).toBe(20_000);
    host.handle({ type: "pause", requestId: 4 });
    scheduler.tick();
    expect(state()).toMatchObject({ status: "paused", instret: 20_000 });
    expect(scheduler.tasks).toHaveLength(0);
  });

  it("limits periodic running snapshots to 100 ms and ignores duplicate run and step", () => {
    const { host, posted, load, state, scheduler } = setup();
    load();
    host.handle({ type: "run", requestId: 3 });
    host.handle({ type: "run", requestId: 3 });
    host.handle({ type: "step", requestId: 5, count: 5 });
    expect(scheduler.tasks).toHaveLength(1);
    expect(state().instret).toBe(0);
    const count = posted.length;
    scheduler.tick(40);
    scheduler.tick(59);
    expect(posted).toHaveLength(count);
    scheduler.tick(1);
    expect(posted).toHaveLength(count + 1);
    expect(state()).toMatchObject({ status: "running", instret: 30_000 });
    expect(state()).not.toHaveProperty("requestId");
    scheduler.tick(99);
    expect(posted).toHaveLength(count + 1);
    scheduler.tick(1);
    expect(posted).toHaveLength(count + 2);
  });

  it("yields after fixed attempts even when every instruction traps", () => {
    const { host, load, state, scheduler } = setup();
    load(makeElf({ words: [0xffff_ffff] }));
    host.handle({ type: "run", requestId: 3 });
    scheduler.tick(100);
    expect(state()).toMatchObject({
      status: "running",
      instret: 0,
      pc: 0,
      instruction: undefined,
      stopReason: { kind: "budget" },
    });
    expect(scheduler.tasks).toHaveLength(1);
    host.handle({ type: "pause", requestId: 4 });
    expect(state().status).toBe("paused");
  });

  it.each(["reset", "load"] as const)(
    "%s cancels queued execution and restores the image",
    (command) => {
      const { host, load, state, scheduler } = setup();
      load();
      host.handle({ type: "step", requestId: 5, count: 2 });
      host.handle({ type: "run", requestId: 3 });
      if (command === "reset") host.handle({ type: "reset", requestId: 6 });
      else load(makeElf({ words: [loop] }));
      expect(state()).toMatchObject({
        status: "loaded",
        pc: base,
        instret: 0,
        stopReason: undefined,
      });
      expect(state().x).toEqual(Array(32).fill(0));
      scheduler.tick();
      expect(scheduler.tasks).toHaveLength(0);
      expect(state().instret).toBe(0);
      expect(state().instruction).toBe(command === "reset" ? increment : loop);
    },
  );

  it("posts a fault and stops queued execution when reset throws", () => {
    const board = machine.createTestBoard();
    vi.spyOn(machine, "createTestBoard").mockReturnValue(board);
    const run = vi.spyOn(board, "run");
    const { host, posted, load, state, scheduler } = setup();
    load();
    host.handle({ type: "run", requestId: 3 });
    vi.spyOn(board, "load").mockImplementationOnce(() => {
      throw new Error("Device reset failed");
    });

    const before = posted.length;
    host.handle({ type: "reset", requestId: 6 });
    expect(posted).toHaveLength(before + 1);
    expect(state()).toMatchObject({
      status: "fault",
      stopReason: { kind: "fatal", message: "Device reset failed" },
    });
    expect(scheduler.tasks).toHaveLength(1); // Only the slice queued before Reset remains.
    scheduler.tick();
    expect(run).not.toHaveBeenCalled();
    expect(scheduler.tasks).toHaveLength(0);
  });

  it("reset restores RAM and HTIF so a halted image can run again", () => {
    const { host, load, state, scheduler } = setup();
    load(makeElf({ htif: true, words: [0x800000b7, 0x00100113, 0x1020a023, loop] }));
    for (let i = 0; i < 2; i++) {
      host.handle({ type: "run", requestId: 3 });
      scheduler.tick();
      expect(state()).toMatchObject({
        status: "halted",
        stopReason: { kind: "halt", exitCode: 0 },
      });
      host.handle({ type: "reset", requestId: 6 });
      expect(state()).toMatchObject({
        status: "loaded",
        pc: base,
        instret: 0,
        stopReason: undefined,
      });
    }
  });

  it.each([
    { image: new ArrayBuffer(0), code: "truncated" },
    { image: new ArrayBuffer(52), code: "bad-magic" },
    { image: makeElf({ address: 0x1000 }), code: "segment-outside-ram" },
  ])("reports a typed loadError: $code", ({ image, code }) => {
    const { posted, load, state } = setup();
    load(image);
    expect(posted[0]).toMatchObject({
      type: "loadError",
      requestId: 1,
      code,
      message: expect.stringContaining("test.elf:"),
    });
    expect(state()).toMatchObject({ status: "empty", requestId: 1 });
  });

  it("preserves execution and the reset image after a rejected replacement", () => {
    const { host, posted, load, state, scheduler } = setup();
    load();
    host.handle({ type: "run", requestId: 3 });
    load(makeElf({ address: 0x1000 }));
    expect(posted.at(-2)).toMatchObject({ type: "loadError", code: "segment-outside-ram" });
    expect(state().status).toBe("running");
    scheduler.tick(100);
    expect(state().instret).toBe(10_000);
    host.handle({ type: "reset", requestId: 6 });
    expect(state()).toMatchObject({
      status: "loaded",
      pc: base,
      instret: 0,
      instruction: increment,
    });
  });

  it("posts a fault when the first load throws a value without a message", () => {
    vi.spyOn(machine, "createTestBoard").mockImplementationOnce(() => {
      throw Object.create(null);
    });
    const { posted, load, state } = setup();

    load();
    expect(posted).toHaveLength(1);
    expect(state()).toMatchObject({
      status: "fault",
      stopReason: { kind: "fatal", message: "Unexpected machine error" },
    });

    load();
    expect(state()).toMatchObject({ status: "loaded", stopReason: undefined });
  });

  it("posts a fault and stops queued execution when a replacement load throws", () => {
    const board = machine.createTestBoard();
    vi.spyOn(machine, "createTestBoard").mockReturnValue(board);
    const run = vi.spyOn(board, "run");
    const { host, posted, load, state, scheduler } = setup();
    load();
    host.handle({ type: "run", requestId: 3 });
    vi.spyOn(board, "load").mockImplementationOnce(() => {
      throw new Error("Device initialization failed");
    });

    const before = posted.length;
    load(makeElf({ words: [loop] }));
    expect(posted).toHaveLength(before + 1);
    expect(state()).toMatchObject({
      status: "fault",
      stopReason: { kind: "fatal", message: "Device initialization failed" },
    });
    scheduler.tick();
    expect(run).not.toHaveBeenCalled();
    expect(scheduler.tasks).toHaveLength(0);

    host.handle({ type: "reset", requestId: 6 });
    expect(state()).toMatchObject({
      status: "loaded",
      instruction: increment,
      stopReason: undefined,
    });
  });

  const ignored = [
    { type: "run", requestId: 3 },
    { type: "pause", requestId: 4 },
    { type: "step", requestId: 5, count: 1 },
    { type: "reset", requestId: 6 },
  ] as const satisfies UiToMachineMessage[];
  it.each(ignored)("answers $type before load with the empty state", (message) => {
    const { host, posted, state, scheduler } = setup();
    host.handle(message);
    expect(posted).toHaveLength(1);
    expect(state()).toEqual({
      type: "state",
      requestId: message.requestId,
      observation: { generation: 0, entries: [], dropped: {}, nextSequence: 0n },
      status: "empty",
      pc: 0,
      x: Array(32).fill(0),
      instret: 0,
      cpu: undefined,
      devices: undefined,
      instruction: undefined,
      stopReason: undefined,
    });
    expect(scheduler.tasks).toHaveLength(0);
  });

  it.each([0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    "ignores invalid step count %s",
    (count) => {
      const { host, load, state } = setup();
      load();
      host.handle({ type: "step", requestId: 5, count });
      expect(state()).toMatchObject({ status: "loaded", pc: base, instret: 0 });
    },
  );

  it.each(["run", "step"] as const)("posts a fault when the board throws during %s", (command) => {
    const board = machine.createTestBoard();
    vi.spyOn(machine, "createTestBoard").mockReturnValue(board);
    const run = vi.spyOn(board, "run").mockImplementation(() => {
      throw new Error("Device execution failed");
    });
    const { host, load, state, scheduler } = setup();
    load();

    if (command === "run") {
      host.handle({ type: "run", requestId: 3 });
      scheduler.tick(1);
    } else {
      host.handle({ type: "step", requestId: 5, count: 1 });
    }
    expect(state()).toMatchObject({
      status: "fault",
      stopReason: { kind: "fatal", message: "Device execution failed" },
    });
    expect(scheduler.tasks).toHaveLength(0);

    host.handle({ type: "run", requestId: 3 });
    host.handle({ type: "step", requestId: 5, count: 1 });
    expect(run).toHaveBeenCalledTimes(1);
    expect(scheduler.tasks).toHaveLength(0);
  });

  const stops: { reason: StopReason; status: string }[] = [
    { reason: { kind: "fatal", message: "Internal failure" }, status: "fault" },
    { reason: { kind: "breakpoint", pc: base }, status: "paused" },
  ];
  it.each(stops)("posts $status immediately when the board stops early", ({ reason, status }) => {
    const board = machine.createTestBoard();
    vi.spyOn(machine, "createTestBoard").mockReturnValue(board);
    // The current hart does not emit these variants; exercise the board contract.
    vi.spyOn(board, "run").mockReturnValue(reason);
    const { host, load, state, scheduler } = setup();
    load();
    host.handle({ type: "run", requestId: 3 });
    scheduler.tick(1);
    expect(state()).toMatchObject({ status, stopReason: reason });
    expect(scheduler.tasks).toHaveLength(0);
    if (status === "fault") {
      host.handle({ type: "run", requestId: 3 });
      host.handle({ type: "step", requestId: 5, count: 1 });
      expect(board.run).toHaveBeenCalledTimes(1);
    }
  });
});

type Boot = Extract<UiToMachineMessage, { type: "boot" }>;

function makeBoot(words: number[] = [loop]): Boot {
  const image = new ArrayBuffer(words.length * 4);
  const code = new DataView(image);
  words.forEach((word, index) => code.setUint32(index * 4, word, true));
  const kernel = new ArrayBuffer(64);
  const header = new DataView(kernel);
  header.setBigUint64(16, 64n, true); // image_size
  header.setUint32(32, 2, true); // header version
  header.setUint32(56, 0x0543_5352, true); // Linux Image magic2
  return {
    type: "boot",
    requestId: 2,
    firmware: { format: "raw", image, runtimeSize: 0x3000 },
    kernel,
    initramfs: Uint8Array.of(1, 2, 3).buffer,
    bootargs: "console=ttyS0",
  };
}

const uartProgram = [
  0x100000b7, // lui x1, 0x10000 (UART base)
  0x04100113, // addi x2, x0, 'A'
  0x00208023, // sb x2, 0(x1)
  0x04200113, // addi x2, x0, 'B'
  0x00208023, // sb x2, 0(x1)
  loop,
];

describe("Worker virt board", () => {
  const createVirtBoard = machine.createVirtBoard;
  const ramSize = 8 * 1024 * 1024;
  beforeEach(() => {
    vi.spyOn(machine, "createVirtBoard").mockImplementation((options) =>
      createVirtBoard({ ...options, ramSize }),
    );
  });

  it("boots and resets through the loader with the original images and footprint", () => {
    const board = createVirtBoard({ ramSize });
    vi.mocked(machine.createVirtBoard).mockReturnValue(board);
    const load = vi.spyOn(board, "load");
    const { host, state, scheduler } = setup();
    const boot = makeBoot([increment, loop]);

    host.handle(boot);
    const first = state();
    expect(first).toMatchObject({
      requestId: boot.requestId,
      status: "loaded",
      pc: base,
      instret: 0,
      instruction: increment,
    });
    expect(load).toHaveBeenCalledWith({
      firmware: {
        format: "raw",
        bytes: new Uint8Array(boot.firmware.image),
        runtimeSize: boot.firmware.runtimeSize,
      },
      kernel: new Uint8Array(boot.kernel),
      initramfs: new Uint8Array(boot.initramfs),
      bootargs: boot.bootargs,
    });
    host.handle({ type: "step", requestId: 5, count: 1 });
    expect(state()).toMatchObject({ status: "paused", pc: base + 4, instret: 1 });
    host.handle({ type: "run", requestId: 3 });
    host.handle({ type: "reset", requestId: 6 });
    scheduler.tick();
    expect(state()).toEqual({
      ...first,
      requestId: 6,
      observation: { ...first.observation, generation: 2 },
    });
    expect(board.hart.instret).toBe(0);
    expect(load).toHaveBeenCalledTimes(2);
    expect(load.mock.calls[1]![0]).toBe(load.mock.calls[0]![0]);
  });

  it("captures a user write before the handler changes satp and overwrites the buffer", () => {
    const { host, state } = setup();
    const boot = makeBoot(Array<number>(0x1008 / 4).fill(0));
    const memory = new DataView(boot.firmware.image);
    function writeWords(offset: number, words: readonly number[]): void {
      words.forEach((word, index) => memory.setUint32(offset + index * 4, word, true));
    }
    writeWords(0, [
      0x800802b7, // lui x5, 0x80080
      0x00128293, // addi x5, x5, 1 (Sv32 root at 0x80001000)
      0x18029073, // csrw satp, x5
      0x00400337, // lui x6, 0x00400
      0x04030313, // addi x6, x6, 0x40 (user PC)
      0x34131073, // csrw mepc, x6
      0x800003b7, // lui x7, 0x80000
      0x08038393, // addi x7, x7, 0x80 (physical trap handler)
      0x30539073, // csrw mtvec, x7
      0x00100513, // li a0, 1 (stdout)
      0x004005b7, // lui a1, 0x00400
      0x10058593, // addi a1, a1, 0x100 (virtual buffer address)
      0x00400613, // li a2, 4 (length)
      0x04000893, // li a7, 64 (write)
      0x30200073, // mret to U-mode
    ]);
    writeWords(0x40, [0x00000073]); // ecall to M-mode
    writeWords(0x80, [
      0x18001073, // csrw satp, x0
      0x0803a023, // sw x0, 0x80(x7) (erase the original bytes)
      0x0803a403, // lw x8, 0x80(x7)
      loop,
    ]);
    writeWords(0x100, [0x74736574]); // "test"
    // Map the 0x00400000 superpage to the firmware's physical base, U + RWX + V.
    writeWords(0x1004, [0x2000001f]);

    host.handle(boot);
    host.handle({ type: "step", requestId: 3, count: 20 });

    const message = structuredClone(state());
    expect(message.cpu).toMatchObject({ privilege: 3, csrs: { satp: 0 } });
    expect(message.x[8]).toBe(0);
    expect(message.observation.entries).toContainEqual(
      expect.objectContaining({
        kind: ObservationKind.TrapEntry,
        cause: 8,
        previousPrivilege: 0,
        satp: 0x80080001,
        captures: [
          {
            argument: 1,
            bytes: Uint8Array.of(0x74, 0x65, 0x73, 0x74),
            originalLength: 4,
            status: "complete",
          },
        ],
      }),
    );
  });

  it("publishes idle before sleeping even within the snapshot interval", () => {
    const { host, state, scheduler } = setup();
    host.handle(makeBoot([wfi, loop]));
    host.handle({ type: "run", requestId: 3 });
    expect(state().cpu).toMatchObject({ board: "virt", privilege: 3, waiting: false });
    scheduler.tick();
    expect(state().cpu).toMatchObject({ board: "virt", privilege: 3, waiting: true });
    expect(scheduler.tasks).toHaveLength(0);
    expect(scheduler.time).toBe(0);
  });

  it("posts one UART batch per slice even between state snapshots", () => {
    const { host, posted, scheduler } = setup();
    host.handle(makeBoot(uartProgram));
    host.handle({ type: "run", requestId: 3 });
    const before = posted.length;

    scheduler.tick();
    expect(posted.slice(before)).toEqual([{ type: "consoleOutput", bytes: Uint8Array.of(65, 66) }]);
    scheduler.tick(0.1);
    expect(posted).toHaveLength(before + 1);
  });

  it("feeds queued UART bytes at slice boundaries and retries bytes that did not fit", () => {
    const board = createVirtBoard({ ramSize });
    vi.mocked(machine.createVirtBoard).mockReturnValue(board);
    // Read UART RBR once on each step to make room after the FIFO fills.
    const { host, posted, state } = setup();
    host.handle(
      makeBoot([
        0x100000b7, // lui x1, 0x10000
        0x0000c103, // lbu x2, 0(x1)
        0x0000c103, // lbu x2, 0(x1)
      ]),
    );
    const push = vi.spyOn(board, "pushInput");
    const first = Uint8Array.from({ length: 17 }, (_, index) => index + 1);
    const second = Uint8Array.of(18);
    const before = posted.length;
    host.handle({ type: "consoleInput", bytes: first });
    host.handle({ type: "consoleInput", bytes: second });
    expect(posted).toHaveLength(before);
    expect(push).not.toHaveBeenCalled();

    host.handle({ type: "step", requestId: 5, count: 2 });
    expect(push).toHaveBeenCalledExactlyOnceWith(first);
    expect(state().x[2]).toBe(1);
    host.handle({ type: "step", requestId: 5, count: 1 });
    expect(push.mock.calls).toEqual([[first], [Uint8Array.of(17)], [second]]);
    expect(state().x[2]).toBe(2);

    host.handle({ type: "reset", requestId: 6 });
    push.mockClear();
    host.handle({ type: "step", requestId: 5, count: 2 });
    expect(push).not.toHaveBeenCalled();
    expect(state().x[2]).toBe(0);
  });

  it.each(["missing", "crossing the kernel load address"])(
    "posts a fault for a footprint %s",
    (footprint) => {
      const { host, state } = setup();
      const boot = makeBoot();
      if (footprint === "missing") Reflect.deleteProperty(boot.firmware, "runtimeSize");
      else boot.firmware.runtimeSize = 0x40_0001;
      host.handle(boot);
      expect(state()).toMatchObject({
        status: "fault",
        stopReason: {
          kind: "fatal",
          message: "Firmware runtime footprint must fit below the kernel",
        },
      });
    },
  );

  it("posts a fault when Reset fails and can retry the last boot", () => {
    const board = createVirtBoard({ ramSize });
    vi.mocked(machine.createVirtBoard).mockReturnValue(board);
    const { host, state } = setup();
    host.handle(makeBoot());
    vi.spyOn(board, "load").mockImplementationOnce(() => {
      throw new Error("Reset failed");
    });

    host.handle({ type: "reset", requestId: 6 });
    expect(state()).toMatchObject({
      status: "fault",
      stopReason: { kind: "fatal", message: "Reset failed" },
    });
    host.handle({ type: "reset", requestId: 6 });
    expect(state()).toMatchObject({ status: "loaded", stopReason: undefined });
  });

  it("posts a fault if the UART callback throws during a slice", () => {
    vi.mocked(machine.createVirtBoard).mockImplementationOnce((options) =>
      createVirtBoard({
        ramSize,
        onTransmit: (byte) => {
          if (byte === 66) throw new Error("UART transmit failed");
          options?.onTransmit?.(byte);
        },
      }),
    );
    const { host, posted, state, scheduler } = setup();
    host.handle(makeBoot(uartProgram));
    host.handle({ type: "run", requestId: 3 });
    scheduler.tick();

    expect(posted.at(-2)).toEqual({ type: "consoleOutput", bytes: Uint8Array.of(65) });
    expect(state()).toMatchObject({
      status: "fault",
      stopReason: { kind: "fatal", message: "UART transmit failed" },
    });
    expect(scheduler.tasks).toHaveLength(0);
  });

  it("switches between virt and ELF and resets the selected board", () => {
    const { host, load, state, scheduler } = setup();
    load();
    host.handle({ type: "run", requestId: 3 });
    host.handle(makeBoot([loop]));
    scheduler.tick();
    expect(state()).toMatchObject({ status: "loaded", instruction: loop, instret: 0 });

    load();
    host.handle({ type: "step", requestId: 5, count: 1 });
    host.handle({ type: "reset", requestId: 6 });
    expect(state()).toMatchObject({ status: "loaded", instruction: increment, instret: 0 });
  });

  it("inspects an Sv32 instruction in RAM and leaves unreadable instructions empty", () => {
    const board = createVirtBoard({ ramSize });
    vi.mocked(machine.createVirtBoard).mockReturnValue(board);
    const { host, state } = setup();
    const virtualPc = 0xc000_0100;
    const firmware = [
      0xc00000b7, // lui x1, 0xc0000
      0x10008093, // addi x1, x1, 0x100
      0x34109073, // csrw mepc, x1
      0x00100093, // addi x1, x0, 1
      0x00b09093, // slli x1, x1, 11 (MPP=S)
      0x30009073, // csrw mstatus, x1
      0x800800b7, // lui x1, 0x80080
      0x00108093, // addi x1, x1, 1 (Sv32 root at 0x8000_1000)
      0x18009073, // csrw satp, x1
      0x30200073, // mret
    ];
    const boot = makeBoot(Array<number>(0x800).fill(0));
    const code = new DataView(boot.firmware.image);
    firmware.forEach((word, index) => code.setUint32(index * 4, word, true));
    code.setUint32(0x100, loop, true);
    const leaf = 0x1000 + (virtualPc >>> 22) * 4;
    const ramPte = 0x2000_0009; // executable megapage at 0x8000_0000 with A clear
    code.setUint32(leaf, ramPte, true);
    code.setUint32(leaf + 4, 0x0400_0009, true); // executable megapage backed by UART MMIO
    host.handle(boot);
    host.handle({ type: "step", requestId: 5, count: firmware.length });
    expect(state()).toMatchObject({ status: "paused", pc: virtualPc, instruction: loop });
    expect(board.readWord(base + leaf)).toBe(ramPte);

    board.hart.pc = 0xc040_0000;
    host.handle({ type: "pause", requestId: 4 });
    expect(state()).toMatchObject({ status: "paused", pc: 0xc040_0000, instruction: undefined });

    board.hart.pc = virtualPc;
    vi.spyOn(board, "readWord").mockImplementationOnce(() => {
      throw new Error("Inspection failed");
    });
    host.handle({ type: "pause", requestId: 4 });
    expect(state()).toMatchObject({
      status: "paused",
      pc: virtualPc,
      instruction: undefined,
      instret: firmware.length,
      stopReason: { kind: "budget" },
    });
  });
});

describe("Worker virt board pacing", () => {
  const attemptsPerMs = 100_000n;
  const horizonMs = 60_000;
  const createVirtBoard = machine.createVirtBoard;

  function setupVirt(words: number[] = [loop], steps = 0) {
    const board = createVirtBoard({ ramSize: 8 * 1024 * 1024 });
    vi.spyOn(machine, "createVirtBoard").mockReturnValue(board);
    const worker = setup();
    worker.host.handle(makeBoot(words));
    if (steps > 0) worker.host.handle({ type: "step", requestId: 5, count: steps });
    return { ...worker, board, run: vi.spyOn(board, "run") };
  }

  it("runs full slices whenever the guest is behind or level", () => {
    const { board, host, run, scheduler } = setupVirt();
    host.handle({ type: "run", requestId: 3 });
    scheduler.tick();
    scheduler.tick(0.2);
    scheduler.tick(0.2);
    expect(run.mock.calls).toEqual([[10_000], [10_000], [10_000]]);
    expect(scheduler.timers).toHaveLength(0);
    expect(board.attemptCount).toBe(30_000n);
  });

  it("sleeps for the gap when a busy guest is ahead", () => {
    const { board, host, run, scheduler } = setupVirt();
    host.handle({ type: "run", requestId: 3 });
    scheduler.tick();
    scheduler.tick(0.025);
    expect(run).toHaveBeenCalledTimes(1);
    expect(scheduler.tasks).toHaveLength(0);
    expect(scheduler.nextTimer?.at).toBeCloseTo(0.1, 10);

    scheduler.fireTimer();
    expect(board.attemptCount).toBe(20_000n);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it.each([
    { duration: 3, deadlines: 5 },
    { duration: 5_000, deadlines: 1 },
  ])(
    "wakes at each of $deadlines deadlines spaced $duration ms apart",
    ({ duration, deadlines }) => {
      const { board, host, run, scheduler } = setupVirt(
        [
          0x30446073, // csrsi mie, 8 (locally enable MSIP)
          wfi,
          increment,
          0xff9ff06f, // jal x0, -8 (return to wfi)
        ],
        2,
      );
      const start = board.attemptCount;
      const interval = BigInt(duration) * attemptsPerMs;
      const fired: bigint[] = [];
      const interrupt = board.hart.connectInterruptSource(() => {
        fired.push(board.attemptCount);
        interrupt.setPending(MachineInterrupt.MSIP, true);
        if (fired.length < deadlines) interrupt.setDeadline(board.attemptCount + interval);
      });
      interrupt.setDeadline(start + interval);
      const hostStart = 1.1; // Subtracting this from 4.1 loses a fraction of an attempt.
      scheduler.time = hostStart;
      host.handle({ type: "run", requestId: 3 });
      scheduler.tick();

      for (let index = 1; index <= deadlines; index++) {
        expect(board.waiting).toBe(true);
        expect(scheduler.tasks).toHaveLength(0);
        expect(fired).toHaveLength(index - 1);
        // Permit 0.01 ms of error in host time. The emulated deadline is exact.
        expect(scheduler.nextTimer?.at).toBeCloseTo(hostStart + index * duration, 2);
        scheduler.fireTimer();
        expect(scheduler.time).toBeCloseTo(hostStart + index * duration, 2);
        expect(fired.at(-1)).toBe(start + BigInt(index) * interval);
        expect(board.hart.x[1]).toBe(index);

        if (index < deadlines) {
          interrupt.setPending(MachineInterrupt.MSIP, false);
          scheduler.tick(0.001); // The next busy slice executes the jump and wfi.
        }
      }
      expect(scheduler.timers).toHaveLength(deadlines);
      expect(run).toHaveBeenCalledTimes(2 * deadlines - 1);
    },
  );

  it("waits without a timer when no deadline exists and synchronizes before input reaches UART", () => {
    const { board, host, run, scheduler } = setupVirt(
      [
        0x020040b7, // lui x1, 0x02004 (mtimecmp)
        0x0000a023, // sw x0, 0(x1)
        0x0000a223, // sw x0, 4(x1); mtimecmp = 0 has no future transition
        wfi,
        loop,
      ],
      4,
    );
    expect(board.nextDeadline).toBeUndefined();
    const start = board.attemptCount;
    const push = vi.spyOn(board, "pushInput").mockImplementation(() => {
      expect(board.attemptCount).toBe(start + 2_500n * attemptsPerMs);
      return 1;
    });
    host.handle({ type: "run", requestId: 3 });
    scheduler.tick();
    expect(scheduler.timers).toHaveLength(0);
    expect(scheduler.tasks).toHaveLength(0);
    expect(run).not.toHaveBeenCalled();

    scheduler.time = 2_500;
    const bytes = Uint8Array.of(65);
    host.handle({ type: "consoleInput", bytes });
    expect(push).not.toHaveBeenCalled();
    scheduler.tick();
    expect(push).toHaveBeenCalledExactlyOnceWith(bytes);
    scheduler.tick();
    expect(scheduler.tasks).toHaveLength(0);
    expect(scheduler.timers).toHaveLength(0);
  });

  it("keeps an existing device sleep when profiling is armed or disarmed", () => {
    const { board, host, posted, scheduler } = setupVirt([wfi, loop], 1);
    // setupVirt supplies an existing board, so connect the host's recorder explicitly.
    board.hart.connectObserver(vi.mocked(machine.createVirtBoard).mock.calls[0]?.[0]?.observer);
    const source = board.hart.connectInterruptSource(() => {});
    const deadline = BigInt(10 * pcSampleInterval);
    source.setDeadline(deadline);
    host.handle({ type: "run", requestId: 3 });
    scheduler.tick();
    const timer = scheduler.nextTimer;
    expect(timer).toBeDefined();
    const start = board.attemptCount;
    const mask = defaultObservationMask | pcSampleMask;
    host.handle({ type: "setObservationMask", requestId: 4, mask });
    expect(board.nextDeadline).toBe(deadline);
    expect(board.attemptCount).toBe(start);
    expect(scheduler.nextTimer).toBe(timer);
    expect(scheduler.tasks).toHaveLength(0);
    scheduler.fireTimer();
    host.handle({ type: "setObservationMask", requestId: 5, mask: defaultObservationMask });
    const entries = posted.flatMap((message) =>
      message.type === "state" ? message.observation.entries : [],
    );
    expect(entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: ObservationKind.PcSample,
          attempt: BigInt(pcSampleInterval),
          waiting: true,
          count: 9,
        }),
      ]),
    );
  });

  it("cancels a finite wait and advances the clock before delivering console input", () => {
    const { board, host, scheduler } = setupVirt([wfi, loop], 1);
    const start = board.attemptCount;
    const push = vi.spyOn(board, "pushInput").mockImplementation(() => {
      expect(board.attemptCount).toBe(start + 3_000n * attemptsPerMs);
      return 1;
    });
    host.handle({ type: "run", requestId: 3 });
    scheduler.tick();
    const timer = scheduler.nextTimer!;

    scheduler.time = 3_000;
    host.handle({ type: "consoleInput", bytes: Uint8Array.of(65) });
    expect(timer.canceled).toBe(true);
    timer.task(); // A callback already queued when the timer was canceled.
    expect(push).not.toHaveBeenCalled();
    scheduler.tick();
    expect(push).toHaveBeenCalledOnce();
  });

  it("retries queued input if a guest drains the FIFO and re-enters wfi in one slice", () => {
    const { board, host, scheduler } = setupVirt([
      0x100000b7, // lui x1, 0x10000 (UART base)
      ...Array<number>(16).fill(0x0000c103), // lbu x2, 0(x1)
      wfi,
      loop,
    ]);
    const push = vi.spyOn(board, "pushInput");
    const bytes = Uint8Array.from({ length: 17 }, (_, index) => index + 1);
    host.handle({ type: "consoleInput", bytes });
    host.handle({ type: "run", requestId: 3 });
    scheduler.tick();
    expect(board.waiting).toBe(true);
    expect(board.hart.x[2]).toBe(16);
    expect(push).toHaveBeenCalledExactlyOnceWith(bytes);

    scheduler.tick();
    expect(push.mock.calls).toEqual([[bytes], [Uint8Array.of(17)]]);
    expect(push.mock.results[1]?.value).toBe(1);
    scheduler.tick();
    expect(scheduler.tasks).toHaveLength(0);
    expect(scheduler.nextTimer).toBeDefined();
  });

  it("sleeps when a waiting guest leaves its UART FIFO full", () => {
    const { board, host, scheduler } = setupVirt([wfi, loop], 1);
    const push = vi.spyOn(board, "pushInput");
    host.handle({ type: "consoleInput", bytes: new Uint8Array(17) });
    host.handle({ type: "run", requestId: 3 });
    scheduler.tick();
    expect(board.waiting).toBe(true);
    expect(push).toHaveReturnedWith(16);

    scheduler.tick();
    expect(scheduler.tasks).toHaveLength(0);
    expect(scheduler.nextTimer).toBeDefined();
    scheduler.fireTimer();
    expect(push).toHaveBeenCalledOnce();
  });

  it("checks the CLINT counter-wrap deadline only once per horizon", () => {
    const { board, host, run, scheduler } = setupVirt([wfi, loop], 1);
    const start = board.attemptCount;
    expect(board.nextDeadline).toBe(((1n << 64n) - 1n) * 10n);
    host.handle({ type: "run", requestId: 3 });
    scheduler.tick();
    for (let checkpoint = 1; checkpoint <= 24; checkpoint++) {
      expect(scheduler.nextTimer?.at).toBe(checkpoint * horizonMs);
      scheduler.fireTimer();
      expect(board.attemptCount).toBe(start + BigInt(checkpoint * horizonMs) * attemptsPerMs);
      scheduler.tick();
    }
    expect(run).toHaveBeenCalledTimes(24);
    expect(scheduler.timers).toHaveLength(25); // Includes the next outstanding timer.
  });

  it("services a finite deadline beyond the horizon without input", () => {
    const { board, host, scheduler } = setupVirt([wfi, loop], 1);
    const fired = vi.fn(() => expect(scheduler.time).toBe(horizonMs + 42));
    const interrupt = board.hart.connectInterruptSource(fired);
    interrupt.setDeadline(board.attemptCount + BigInt(horizonMs + 42) * attemptsPerMs);
    host.handle({ type: "run", requestId: 3 });
    scheduler.tick();
    expect(scheduler.nextTimer?.at).toBe(horizonMs);
    scheduler.fireTimer();
    expect(fired).not.toHaveBeenCalled();
    scheduler.tick();
    expect(scheduler.nextTimer?.at).toBe(horizonMs + 42);
    scheduler.fireTimer();
    expect(fired).toHaveBeenCalledOnce();
  });

  it("preserves the remaining timer duration across a pause after a busy slice enters wfi", () => {
    const { board, host, scheduler, state } = setupVirt([wfi, loop]);
    const start = board.attemptCount;
    const fired = vi.fn();
    const interrupt = board.hart.connectInterruptSource(fired);
    interrupt.setDeadline(start + 10_000n * attemptsPerMs);
    host.handle({ type: "run", requestId: 3 });
    scheduler.tick();
    expect(scheduler.nextTimer?.at).toBe(10_000);
    expect(scheduler.tasks).toHaveLength(0);

    scheduler.time = 5_000;
    host.handle({ type: "pause", requestId: 4 });
    expect(board.attemptCount).toBe(start + 5_000n * attemptsPerMs);
    expect(state().status).toBe("paused");
    expect(scheduler.nextTimer).toBeUndefined();

    scheduler.time = 125_000;
    host.handle({ type: "run", requestId: 3 });
    scheduler.tick();
    expect(scheduler.nextTimer?.at).toBe(130_000);
    expect(fired).not.toHaveBeenCalled();
    scheduler.fireTimer();
    expect(fired).toHaveBeenCalledOnce();
  });

  it("synchronizes a waiting guest before its first queued slice runs", () => {
    const { board, host, scheduler, state } = setupVirt([wfi, loop], 1);
    const start = board.attemptCount;
    host.handle({ type: "run", requestId: 3 });
    expect(scheduler.timers).toHaveLength(0);

    scheduler.time = 50;
    host.handle({ type: "pause", requestId: 4 });
    expect(state().status).toBe("paused");
    expect(board.attemptCount).toBe(start + 50n * attemptsPerMs);
    scheduler.tick();
    expect(scheduler.tasks).toHaveLength(0);
  });

  it.each(["pause", "consoleInput"] as const)(
    "services an elapsed device deadline before %s when the host timer is late",
    (type) => {
      const { board, host, run, scheduler, state } = setupVirt(
        [0x30446073, wfi, increment, loop], // csrsi mie, 8 (locally enable MSIP)
        2,
      );
      const deadline = board.attemptCount + 1_000n * attemptsPerMs;
      const fired = vi.fn(() => interrupt.setPending(MachineInterrupt.MSIP, true));
      const interrupt = board.hart.connectInterruptSource(fired);
      interrupt.setDeadline(deadline);
      const push = vi.spyOn(board, "pushInput").mockImplementation(() => {
        expect(fired).toHaveBeenCalledOnce();
        expect(board.attemptCount).toBe(deadline + 1n);
        return 1;
      });
      host.handle({ type: "run", requestId: 3 });
      scheduler.tick();
      const timer = scheduler.nextTimer!;
      scheduler.time = 1_100;

      if (type === "pause") host.handle({ type, requestId: 4 });
      else host.handle({ type, bytes: Uint8Array.of(65) });
      expect(fired).toHaveBeenCalledOnce();
      expect(board.waiting).toBe(false);
      expect(board.attemptCount).toBe(deadline + 1n);
      expect(timer.canceled).toBe(true);
      expect(run).toHaveBeenCalledOnce();
      timer.task();
      expect(run).toHaveBeenCalledOnce();

      if (type === "pause") {
        expect(state().status).toBe("paused");
        expect(state().x[1]).toBe(1);
      } else {
        expect(push).not.toHaveBeenCalled();
        scheduler.tick();
        expect(push).toHaveBeenCalledOnce();
      }
    },
  );

  it("keeps advancing after elapsed deadlines that do not wake the hart", () => {
    const { board, host, scheduler, state } = setupVirt([wfi, loop], 1);
    const start = board.attemptCount;
    const firstDeadline = start + 1_000n * attemptsPerMs;
    const secondDeadline = firstDeadline + 10n;
    const fired: bigint[] = [];
    const interrupt = board.hart.connectInterruptSource(() => {
      fired.push(board.attemptCount);
      if (fired.length === 1) {
        interrupt.setPending(MachineInterrupt.MSIP, true);
        interrupt.setDeadline(secondDeadline);
      } else {
        interrupt.setPending(MachineInterrupt.MSIP, false);
      }
    });
    interrupt.setDeadline(firstDeadline);
    host.handle({ type: "run", requestId: 3 });
    scheduler.tick();
    scheduler.time = 1_100;

    host.handle({ type: "pause", requestId: 4 });
    expect(state().status).toBe("paused");
    expect(fired).toEqual([firstDeadline, secondDeadline]);
    expect(board.waiting).toBe(true);
    expect(board.attemptCount).toBe(start + 1_100n * attemptsPerMs);
    expect(scheduler.nextTimer).toBeUndefined();
  });

  const stopMessages = [
    { type: "pause", requestId: 4 },
    { type: "reset", requestId: 6 },
    { type: "load", requestId: 1, name: "loop.elf", image: makeElf() },
    makeBoot([increment, loop]),
  ] satisfies UiToMachineMessage[];
  it.each(stopMessages)(
    "cancels a timed sleep on $type and ignores its stale callback",
    (message) => {
      const { host, run, scheduler, state } = setupVirt([wfi, loop], 1);
      host.handle({ type: "run", requestId: 3 });
      scheduler.tick();
      const timer = scheduler.nextTimer!;
      host.handle(message);
      expect(state().status).toBe(message.type === "pause" ? "paused" : "loaded");
      expect(timer.canceled).toBe(true);
      expect(scheduler.nextTimer).toBeUndefined();

      host.handle({ type: "run", requestId: 3 });
      timer.task();
      expect(run).not.toHaveBeenCalled();
      expect(scheduler.tasks).toHaveLength(1);
    },
  );

  it("keeps the virt timer after rejecting an ELF replacement", () => {
    const { host, load, run, scheduler, state } = setupVirt();
    host.handle({ type: "run", requestId: 3 });
    scheduler.tick();
    scheduler.tick();
    const timer = scheduler.nextTimer!;
    load(new ArrayBuffer(0));
    expect(state().status).toBe("running");
    expect(scheduler.nextTimer).toBe(timer);

    scheduler.fireTimer();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("caps an executing guest's catch-up work at 100 ms plus one slice after a host stall", () => {
    const { board, host, run, scheduler } = setupVirt();
    // Model a busy board without interpreting ten million instructions under coverage.
    let attempts = 0n;
    vi.spyOn(board, "attemptCount", "get").mockImplementation(() => attempts);
    run.mockImplementation((count) => {
      attempts += BigInt(count);
      return { kind: "budget" };
    });
    host.handle({ type: "run", requestId: 3 });
    scheduler.tick(10_000);
    for (let index = 0; index < 1_001; index++) scheduler.tick();
    expect(scheduler.tasks).toHaveLength(0);
    expect(scheduler.nextTimer?.at).toBeCloseTo(10_000.1, 10);
    expect(board.attemptCount).toBe(100n * attemptsPerMs + 10_000n);
  });

  it("counts a deliberate sleep but drops excess lateness when a timer was throttled", () => {
    const { board, host, scheduler } = setupVirt([wfi, loop], 1);
    const interrupt = board.hart.connectInterruptSource(() => {
      interrupt.setDeadline(board.attemptCount + 5_000n * attemptsPerMs);
    });
    interrupt.setDeadline(board.attemptCount + 5_000n * attemptsPerMs);
    host.handle({ type: "run", requestId: 3 });
    scheduler.tick();
    scheduler.time = 45_000;
    scheduler.fireTimer();
    scheduler.tick();
    expect(scheduler.nextTimer?.at).toBeCloseTo(49_900, 10);
  });

  it("re-anchors a busy virt guest on resume", () => {
    const { board, host, run, scheduler } = setupVirt();
    host.handle({ type: "run", requestId: 3 });
    scheduler.tick();
    scheduler.tick();
    host.handle({ type: "pause", requestId: 4 });
    scheduler.time = 10_000;
    host.handle({ type: "run", requestId: 3 });
    scheduler.tick();
    scheduler.tick();
    expect(run).toHaveBeenCalledTimes(2);
    expect(board.attemptCount).toBe(20_000n);
    expect(scheduler.nextTimer?.at).toBeCloseTo(10_000.1, 10);
  });
});

describe("Worker observation", () => {
  const ecall = 0x00000073;
  const trapMask = 1 << ObservationKind.TrapEntry;

  it("arms the default mask for the first slice and batches records with periodic state", () => {
    const { host, posted, scheduler, load, state } = setup();
    // Write satp, then ecall with the default mtvec at zero.
    load(makeElf({ words: [0x18001073, ecall] }));
    host.handle({ type: "run", requestId: 10 });
    const before = posted.length;
    expect(state().observation.entries).toEqual([]);
    scheduler.tick(99);
    expect(posted).toHaveLength(before);
    scheduler.tick(1);
    const batch = state();
    expect(batch).not.toHaveProperty("requestId");
    expect(batch.observation.entries.slice(0, 2)).toMatchObject([
      { kind: ObservationKind.SatpWrite, sequence: 0n, attempt: 0n },
      { kind: ObservationKind.TrapEntry, sequence: 1n, attempt: 1n, cause: 11 },
    ]);
    expect(batch.observation.nextSequence).toBeGreaterThan(2n);
    expect(batch.observation.dropped[ObservationKind.TrapEntry]).toBeGreaterThan(0n);
  });

  it("drains the old mask before acknowledging a change and keeps it across pause and reset", () => {
    const { host, load, state, scheduler } = setup();
    load(makeElf({ words: [ecall] }));
    host.handle({ type: "run", requestId: 2 });
    scheduler.tick(1);
    host.handle({
      type: "setObservationMask",
      requestId: 3,
      mask: defaultObservationMask & ~trapMask,
    });
    const disabled = state();
    expect(disabled).toMatchObject({
      requestId: 3,
      observation: { generation: 1 },
      observationArming: {
        mask: defaultObservationMask & ~trapMask,
        changedMask: trapMask,
        sequence: disabled.observation.nextSequence,
      },
    });
    expect(disabled.observation.entries[0]).toMatchObject({ kind: ObservationKind.TrapEntry });
    scheduler.tick(100);
    expect(state().observation).toMatchObject({ generation: 1, entries: [], dropped: {} });
    host.handle({ type: "pause", requestId: 4 });
    expect(state().observation.generation).toBe(1);
    host.handle({ type: "reset", requestId: 5 });
    expect(state().observation).toEqual({
      generation: 2,
      entries: [],
      dropped: {},
      nextSequence: 0n,
    });
    host.handle({ type: "step", requestId: 6, count: 1 });
    expect(state().observation.entries).toEqual([]);
    host.handle({ type: "setObservationMask", requestId: 7, mask: defaultObservationMask });
    expect(state().observationArming).toEqual({
      mask: defaultObservationMask,
      changedMask: trapMask,
      sequence: 0n,
    });
    host.handle({ type: "step", requestId: 8, count: 1 });
    expect(state().observation.entries).toMatchObject([
      { kind: ObservationKind.TrapEntry, sequence: 0n },
    ]);
  });

  it("reports the current timer even when MMIO is disarmed and replaces it on reset", () => {
    const { host, load, state } = setup();
    load(
      makeElf({
        words: [
          0x0200_40b7, // lui x1, 0x02004
          0x0000_a223, // sw x0, 4(x1): mtimecmp high
          0x0050_0113, // li x2, 5
          0x0020_a023, // sw x2, 0(x1): mtimecmp low
          loop,
        ],
      }),
    );
    host.handle({ type: "step", requestId: 2, count: 63 });
    expect(state().devices).toMatchObject({
      board: "test",
      attemptCount: 63n,
      clint: { mtime: 6n, mtimecmp: 5n, mtip: true, tickStartAttempt: 60n },
    });
    expect(state().observation.entries).not.toContainEqual(
      expect.objectContaining({ kind: ObservationKind.MmioAccess }),
    );
    host.handle({ type: "reset", requestId: 3 });
    expect(state().devices).toMatchObject({
      attemptCount: 0n,
      clint: { mtime: 0n, mtimecmp: 0xffff_ffff_ffff_ffffn, mtip: false },
    });
  });

  it("batches device transitions by default and keeps opt-in MMIO armed across reset", () => {
    const { host, load, state } = setup();
    load(
      makeElf({
        words: [
          0x0200_00b7, // lui x1, 0x02000
          0x0010_0113, // li x2, 1
          0x0020_a023, // sw x2, 0(x1): assert MSIP
          loop,
        ],
      }),
    );
    const step = () => host.handle({ type: "step", requestId: 10, count: 3 });
    step();
    const line = {
      kind: ObservationKind.InterruptLine,
      device: ObservedDevice.Clint,
      line: MachineInterrupt.MSIP,
      asserted: true,
      source: 0,
      attempt: 2n,
    };
    expect(state().observation.entries).toEqual([{ ...line, sequence: 0n }]);

    host.handle({
      type: "setObservationMask",
      requestId: 11,
      mask: defaultObservationMask | mmioAccessMask,
    });
    host.handle({ type: "reset", requestId: 12 });
    expect(state().observation).toMatchObject({ generation: 2, entries: [], nextSequence: 0n });
    step();
    expect(state().observation.entries).toEqual([
      {
        kind: ObservationKind.MmioAccess,
        device: ObservedDevice.Clint,
        offset: 0,
        value: 1,
        size: 4,
        write: true,
        sequence: 0n,
        attempt: 2n,
      },
      { ...line, sequence: 1n },
    ]);
  });

  it("samples the first boot attempt and keeps sampling across reset", () => {
    const { host, state } = setup();
    host.handle({ type: "setObservationMask", requestId: 3, mask: pcSampleMask });
    host.handle(makeBoot([loop]));
    const step = () => host.handle({ type: "step", requestId: 6, count: pcSampleInterval + 1 });
    for (const generation of [1, 2]) {
      step();
      expect(state().observation).toMatchObject({
        generation,
        entries: [
          { kind: ObservationKind.PcSample, attempt: 0n, waiting: false, pc: base },
          {
            kind: ObservationKind.PcSample,
            attempt: BigInt(pcSampleInterval),
            waiting: false,
            pc: base,
          },
        ],
      });
      host.handle({ type: "reset", requestId: 7 });
    }
    host.handle({ type: "setObservationMask", requestId: 8, mask: 0 });
    step();
    expect(state().observation.entries).toEqual([]);
  });

  it("carries the pre-boot mask onto a new board and clears observation only for accepted images", () => {
    const { host, load, state } = setup();
    const step = () => host.handle({ type: "step", requestId: 6, count: 2 });
    const program = () => makeElf({ words: [0x18001073, ecall] });

    host.handle({ type: "setObservationMask", requestId: 3, mask: 0 });
    host.handle({ type: "setObservationMask", requestId: 4, mask: trapMask });
    expect(state()).toMatchObject({ requestId: 4, observationArming: { mask: trapMask } });
    host.handle(makeBoot([0x18001073, ecall]));
    step();
    expect(state().observation).toMatchObject({
      generation: 1,
      entries: [{ kind: ObservationKind.TrapEntry, sequence: 0n, attempt: 1n }],
    });
    load(new ArrayBuffer(0));
    expect(state().observation).toEqual({
      generation: 1,
      entries: [],
      dropped: {},
      nextSequence: 1n,
    });
    load(program());
    expect(state().observation).toEqual({
      generation: 2,
      entries: [],
      dropped: {},
      nextSequence: 0n,
    });
    step();
    expect(state().observation.entries).toMatchObject([
      { kind: ObservationKind.TrapEntry, sequence: 0n },
    ]);
    host.handle(makeBoot([ecall]));
    expect(state().observation).toEqual({
      generation: 3,
      entries: [],
      dropped: {},
      nextSequence: 0n,
    });
  });
});

it("orders a real WFI wake before the interrupt entry in the same attempt", () => {
  const constructor = machine.createVirtBoard;
  const create = vi
    .spyOn(machine, "createVirtBoard")
    .mockImplementation((options) => constructor({ ...options, ramSize: 8 * 1024 * 1024 }));
  const { host, state } = setup();
  host.handle(
    makeBoot([
      0x30446073, // csrsi mie, 8
      0x30046073, // csrsi mstatus, 8
      0x10500073, // wfi
      loop,
    ]),
  );
  const board = create.mock.results[0]!.value;
  const step = (count: number) => host.handle({ type: "step", requestId: 4, count });
  step(3);
  expect(state().observation.entries).toMatchObject([
    { kind: ObservationKind.WfiWait, sequence: 0n },
  ]);
  const interrupt = board.hart.connectInterruptSource(() => {});
  interrupt.setPending(MachineInterrupt.MSIP, true);
  step(1);
  expect(state().observation.entries).toMatchObject([
    { kind: ObservationKind.WfiWake, sequence: 1n, attempt: 3n },
    { kind: ObservationKind.TrapEntry, sequence: 2n, attempt: 3n, interrupt: true },
  ]);
});
