import {
  cpuCsrAddresses,
  defaultObservationMask,
  mmioAccessMask,
  ObservationKind,
  pcSampleMask,
} from "@benchtop-riscv/core";
import type {
  CpuSnapshot,
  MachineState,
  MachineStatus,
  MachineToUiMessage,
  UiToMachineMessage,
} from "@benchtop-riscv/core";
import { createTestBoard } from "@benchtop-riscv/machine";
import { describe, expect, it, vi } from "vitest";
import type { ClientEvent } from "./machine-client.js";
import type { LinuxBoot } from "./linux-images.js";
import { fetchLinuxImages, fetchLinuxSymbols } from "./linux-images.js";
import { formatHex } from "./format.js";
import { parseGuestSymbols } from "./observation/guest-symbols.js";
import { ObservationHistory } from "./observation/history.js";
import { controlsFor, describeStatus, registerRows, Workbench } from "./workbench.js";

vi.mock("./linux-images.js", () => ({ fetchLinuxImages: vi.fn(), fetchLinuxSymbols: vi.fn() }));

function state(overrides: Partial<MachineState> = {}): MachineState {
  return {
    status: "loaded",
    pc: 0x8000_0000,
    x: Array<number>(32).fill(0),
    instret: 0,
    cpu: undefined,
    devices: undefined,
    instruction: 0x13,
    stopReason: undefined,
    ...overrides,
  };
}

function setup() {
  let receive: (event: ClientEvent) => void = () => {};
  const send = vi.fn<(message: UiToMachineMessage) => void>();
  const unsubscribe = vi.fn();
  let lastRequestId = 0;
  const observation = new ObservationHistory();
  const workbench = new Workbench({
    getObservation: () => observation.snapshot(),
    getSbiLog: () => observation.sbiSnapshot(),
    getSyscallLog: () => observation.syscallSnapshot(),
    getDeviceView: () => observation.deviceView(),
    getProfileStatus: () => observation.profileStatus(),
    getProfileTable: (symbols) => observation.profileTable(symbols),
    clearProfile: () => observation.clearProfile(),
    allocateRequestId: () => ++lastRequestId,
    send,
    subscribe: (listener) => {
      receive = listener;
      return unsubscribe;
    },
  });
  const disconnect = workbench.connect();
  const emit = (event: ClientEvent) => {
    if (
      event.type === "state" &&
      !observation.accept(
        event.observation,
        event.observationArming,
        event.cpu?.board === "virt",
        event.devices,
      )
    )
      return;
    receive(event);
  };
  emit({ type: "ready", isa: "rv32i" });
  const requestId = () => {
    const message = send.mock.lastCall?.[0];
    if (!message || !("requestId" in message)) throw new Error("Expected a Worker request");
    return message.requestId;
  };
  const snapshot = (overrides: Partial<MachineState> = {}, id?: number, generation = 0) =>
    emit({
      type: "state",
      ...state(overrides),
      observation: { generation, entries: [], dropped: {}, nextSequence: 0n },
      ...(id === undefined ? {} : { requestId: id }),
    });
  const reply = (overrides?: Partial<MachineState>) => snapshot(overrides, requestId());
  const file = { name: "add.elf", arrayBuffer: async () => new ArrayBuffer(8) };
  return { workbench, emit, snapshot, reply, requestId, send, disconnect, unsubscribe, file };
}

describe("enabling rules", () => {
  const cases: [MachineStatus, boolean[]][] = [
    ["empty", [true, false, false, false, false]],
    ["loaded", [true, true, false, true, true]],
    ["running", [false, false, true, false, true]],
    ["paused", [true, true, false, true, true]],
    ["halted", [true, false, false, false, true]],
    ["fault", [true, false, false, false, true]],
  ];
  it.each(cases)("enables applicable controls for %s", (status, expected) => {
    expect(Object.values(controlsFor(status, true, false, status !== "empty"))).toEqual(expected);
    expect(Object.values(controlsFor(status, false, false, status !== "empty"))).toEqual(
      Array(5).fill(false),
    );
    expect(Object.values(controlsFor(status, true, true, status !== "empty"))).toEqual(
      Array(5).fill(false),
    );
  });
});

describe("register and instruction presentation", () => {
  it.each([
    [0, "0x00000000"],
    [0x8000_0000, "0x80000000"],
    [-1, "0xffffffff"],
    [0x1_0000_0001, "0x00000001"],
  ])("formats %i as a u32", (input, expected) => {
    expect(formatHex(input)).toBe(expected);
  });

  it("lists pc and all 32 registers with ABI names and no initial highlights", () => {
    const rows = registerRows(state());
    expect(rows).toHaveLength(33);
    expect(rows[0]).toEqual({ name: "pc", abi: "", value: "0x80000000", changed: false });
    expect(rows[1]).toEqual({ name: "x0", abi: "zero", value: "0x00000000", changed: false });
    expect(rows[11]?.abi).toBe("a0");
    expect(rows[33 - 1]?.abi).toBe("t6");
    expect(rows.every((row) => !row.changed)).toBe(true);
    expect(registerRows().every((row) => row.value === "—" && !row.changed)).toBe(true);
  });

  it("compares unsigned values with the immediately preceding snapshot", () => {
    const before = state();
    const after = state({ pc: 0x8000_0004 });
    after.x[10] = -1;
    const changed = registerRows(after, before).filter((row) => row.changed);
    expect(changed.map((row) => row.name)).toEqual(["pc", "x10"]);
    expect(changed[1]?.value).toBe("0xffffffff");
    expect(registerRows(after, after).every((row) => !row.changed)).toBe(true);
    before.x[10] = 0xffff_ffff;
    expect(registerRows(after, before)[11]?.changed).toBe(false);
  });

  it("describes pass, nonzero exits and faults", () => {
    expect(describeStatus()).toBe("empty");
    expect(
      describeStatus(state({ status: "halted", stopReason: { kind: "halt", exitCode: 0 } })),
    ).toBe("halted · exit code 0 (pass)");
    expect(
      describeStatus(state({ status: "halted", stopReason: { kind: "halt", exitCode: 7 } })),
    ).toBe("halted · exit code 7");
    expect(
      describeStatus(state({ status: "fault", stopReason: { kind: "fatal", message: "Bad PC" } })),
    ).toBe("fault · Bad PC");
  });
});

describe("Workbench", () => {
  it("keeps the current view and pending command on a console batch", () => {
    const { workbench, emit, snapshot } = setup();
    snapshot();
    workbench.command("run");
    const pending = workbench.getSnapshot();
    emit({ type: "consoleOutput", bytes: Uint8Array.of(65) });
    expect(workbench.getSnapshot()).toBe(pending);
    expect(pending.controls.run).toBe(false);
  });

  it("loads a file, waits for acknowledgement and sends only applicable commands", async () => {
    const { workbench, file, send, reply, requestId } = setup();
    workbench.command("run");
    expect(send.mock.calls).toEqual([[{ type: "hello" }]]);
    await workbench.loadFile(file);
    expect(send).toHaveBeenLastCalledWith({
      type: "load",
      requestId: requestId(),
      name: "add.elf",
      image: expect.any(ArrayBuffer),
    });
    expect(workbench.getSnapshot().loading).toBe(true);
    expect(workbench.getSnapshot().controls.step).toBe(false);
    reply();
    expect(workbench.getSnapshot()).toMatchObject({
      fileName: "add.elf",
      loading: false,
      instruction: "0x80000000: 0x00000013  nop",
    });
    workbench.command("step");
    workbench.command("step");
    expect(send.mock.calls.filter(([message]) => message.type === "step")).toHaveLength(1);
    expect(send).toHaveBeenLastCalledWith({ type: "step", requestId: requestId(), count: 1 });
    reply({ status: "paused", pc: 0x8000_0004, instret: 1 });
    expect(workbench.getSnapshot().registers[0]?.changed).toBe(true);
    workbench.command("run");
    expect(send).toHaveBeenLastCalledWith({ type: "run", requestId: requestId() });
    reply({ status: "running" });
    workbench.command("pause");
    expect(send).toHaveBeenLastCalledWith({ type: "pause", requestId: requestId() });
    reply({ status: "paused" });
    expect(workbench.getSnapshot().registers.every((row) => !row.changed)).toBe(true);
    workbench.command("reset");
    expect(send).toHaveBeenLastCalledWith({ type: "reset", requestId: requestId() });
  });

  it("keeps Reset pending when a slice halts and waits for the replacement's own reply", async () => {
    const { workbench, file, send, snapshot, reply, requestId } = setup();
    await workbench.loadFile(file);
    reply();
    workbench.command("run");
    reply({ status: "running" });

    workbench.command("reset");
    const resetId = requestId();
    snapshot({ status: "halted", stopReason: { kind: "halt", exitCode: 0 } });
    expect(workbench.getSnapshot()).toMatchObject({
      fileName: file.name,
      status: "halted · exit code 0 (pass)",
      controls: { load: false, reset: false },
    });

    const replacement = { ...file, name: "replacement.elf" };
    await workbench.loadFile(replacement);
    expect(send).toHaveBeenLastCalledWith({ type: "reset", requestId: resetId });
    reply();
    expect(workbench.getSnapshot().fileName).toBe(file.name);

    await workbench.loadFile(replacement);
    expect(requestId()).not.toBe(resetId);
    snapshot({}, resetId);
    expect(workbench.getSnapshot()).toMatchObject({ fileName: file.name, loading: true });
    reply();
    expect(workbench.getSnapshot()).toMatchObject({ fileName: replacement.name, loading: false });
  });

  it("preserves the loaded name and a load error across the following state", async () => {
    const { workbench, file, emit, reply, requestId } = setup();
    await workbench.loadFile(file);
    reply();
    await workbench.loadFile({ ...file, name: "bad.elf" });
    emit({
      type: "loadError",
      requestId: requestId(),
      code: "bad-magic",
      message: "bad.elf: Missing ELF magic",
    });
    reply();
    expect(workbench.getSnapshot()).toMatchObject({
      fileName: "add.elf",
      loadError: "bad.elf: Missing ELF magic",
      loading: false,
    });
    expect(workbench.getSnapshot().controls.step).toBe(true);
    workbench.command("reset");
    reply();
    expect(workbench.getSnapshot().loadError).toBe("");
  });

  it("waits for a rejected load's state before allowing another load", async () => {
    const { workbench, file, emit, snapshot, reply, requestId, send } = setup();
    await workbench.loadFile(file);
    const originalId = requestId();
    reply();
    await workbench.loadFile({ ...file, name: "bad.elf" });
    const rejectedId = requestId();
    emit({
      type: "loadError",
      requestId: originalId,
      code: "bad-magic",
      message: "Stale error",
    });
    expect(workbench.getSnapshot()).toMatchObject({ loadError: "", loading: true });
    emit({
      type: "loadError",
      requestId: rejectedId,
      code: "bad-magic",
      message: "bad.elf: Missing ELF magic",
    });
    snapshot();
    snapshot({}, originalId);
    expect(workbench.getSnapshot().controls.load).toBe(false);

    const replacement = { ...file, name: "fault.elf" };
    send.mockClear();
    await workbench.loadFile(replacement);
    expect(send).not.toHaveBeenCalled();

    snapshot({}, rejectedId);
    expect(workbench.getSnapshot().controls.load).toBe(true);
    await workbench.loadFile(replacement);
    expect(send).toHaveBeenLastCalledWith({
      type: "load",
      requestId: requestId(),
      name: "fault.elf",
      image: expect.any(ArrayBuffer),
    });
    reply({
      status: "fault",
      stopReason: { kind: "fatal", message: "Device initialization failed" },
    });
    expect(workbench.getSnapshot().fileName).toBe(file.name);
  });

  it.each([false, true])(
    "keeps the loaded file name after a load fault (previous load: %s)",
    async (hasPreviousFile) => {
      const { workbench, file, reply } = setup();
      if (hasPreviousFile) {
        await workbench.loadFile(file);
        reply();
      }

      await workbench.loadFile({ ...file, name: "fault.elf" });
      reply({
        status: "fault",
        stopReason: { kind: "fatal", message: "Device initialization failed" },
      });
      expect(workbench.getSnapshot()).toMatchObject({
        fileName: hasPreviousFile ? file.name : "No ELF loaded",
        loading: false,
        status: "fault · Device initialization failed",
        controls: { reset: hasPreviousFile },
      });
    },
  );

  it("blocks overlapping file reads and recovers from a read failure", async () => {
    const { workbench, file, send } = setup();
    let rejectRead: (reason: Error) => void = () => {};
    const read = new Promise<ArrayBuffer>((_, reject) => {
      rejectRead = reject;
    });
    const pending = workbench.loadFile({ name: "unreadable", arrayBuffer: () => read });
    await workbench.loadFile(file);
    expect(send).toHaveBeenCalledTimes(1);
    rejectRead(new Error("Access denied"));
    await pending;
    expect(workbench.getSnapshot()).toMatchObject({
      loading: false,
      loadError: "unreadable: Access denied",
    });
    expect(workbench.getSnapshot().controls.load).toBe(true);
  });

  it("disables controls after a Worker failure and does not send a pending file", async () => {
    const { workbench, file, emit, send } = setup();
    const pending = workbench.loadFile(file);
    emit({ type: "connectionError" });
    await pending;
    expect(workbench.getSnapshot().connection).toBe("Worker error");
    expect(Object.values(workbench.getSnapshot().controls)).toEqual(Array(5).fill(false));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("does not send file data after disconnect and unsubscribes listeners", async () => {
    const { workbench, file, disconnect, unsubscribe, send } = setup();
    const listener = vi.fn();
    const stop = workbench.subscribe(listener);
    const pending = workbench.loadFile(file);
    expect(listener).toHaveBeenCalledTimes(1);
    stop();
    disconnect();
    await pending;
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("shows an unavailable instruction without disassembling an absent word", () => {
    const { workbench, snapshot } = setup();
    snapshot({ instruction: undefined });
    expect(workbench.getSnapshot().instruction).toBe("0x80000000: unavailable");
  });
});

const boot: LinuxBoot = {
  type: "boot",
  firmware: { format: "raw", image: new ArrayBuffer(1), runtimeSize: 320512 },
  kernel: new ArrayBuffer(2),
  initramfs: new ArrayBuffer(3),
  bootargs: "console=ttyS0,115200",
};

describe("Linux controls", () => {
  it("downloads, boots, runs and reboots the guest with a fresh console", async () => {
    vi.mocked(fetchLinuxImages).mockResolvedValueOnce(boot);
    const { workbench, file, snapshot, reply, requestId, send, emit } = setup();
    const write = vi.fn();
    let type: (text: string) => void = () => {};
    workbench.guestConsole.attach({
      write,
      onData(listener) {
        type = listener;
        return { dispose() {} };
      },
    });

    const start = workbench.bootLinux("/linux/test/");
    expect(workbench.getSnapshot().linuxProgress).toBe("Downloading Linux images…");
    expect(workbench.getSnapshot().controls.load).toBe(false);
    await workbench.loadFile(file);
    await start;
    expect(fetchLinuxImages).toHaveBeenLastCalledWith("/linux/test/", expect.any(AbortSignal));
    expect(send.mock.calls.map(([message]) => message.type)).toEqual(["hello", "boot"]);
    expect(send).toHaveBeenLastCalledWith({ ...boot, requestId: requestId() });
    expect(workbench.getSnapshot().linuxProgress).toBe("Starting Linux…");
    reply();
    expect(send).toHaveBeenLastCalledWith({ type: "run", requestId: requestId() });
    expect(write).toHaveBeenCalledWith("\x1bc");
    reply({ status: "running" });
    expect(workbench.getSnapshot().linuxProgress).toBe("");
    type("a");
    expect(send).toHaveBeenLastCalledWith({ type: "consoleInput", bytes: Uint8Array.of(97) });
    emit({ type: "consoleOutput", bytes: Uint8Array.of(65) });
    expect(write).toHaveBeenLastCalledWith("A");

    workbench.command("reset");
    expect(workbench.getSnapshot().linuxProgress).toBe("Restarting Linux…");
    expect(send).toHaveBeenLastCalledWith({ type: "reset", requestId: requestId() });
    snapshot({ status: "running", instret: 100 });
    expect(workbench.getSnapshot().controls.pause).toBe(false);
    reply();
    expect(write).toHaveBeenLastCalledWith("\x1bc");
    expect(send).toHaveBeenLastCalledWith({ type: "run", requestId: requestId() });

    reply({ status: "running" });
    workbench.command("pause");
    reply({ status: "paused" });
    type("ignored");
    expect(send).toHaveBeenLastCalledWith({ type: "pause", requestId: requestId() });
    await workbench.loadFile(file);
    reply();
    expect(workbench.getSnapshot()).toMatchObject({ fileName: "add.elf", linuxLoaded: false });
    expect(write).toHaveBeenCalledTimes(4);
  });

  it.each(["boot", "reboot"] as const)(
    "finishes Linux %s only on the automatic run reply",
    async (kind) => {
      vi.mocked(fetchLinuxImages).mockResolvedValueOnce(boot);
      const { workbench, snapshot, reply, requestId, send } = setup();
      await workbench.bootLinux("/linux/test/");
      if (kind === "reboot") {
        reply();
        reply({ status: "running" });
        workbench.command("reset");
      }
      const loadId = requestId();
      reply();
      const runId = requestId();
      expect(runId).not.toBe(loadId);
      expect(send).toHaveBeenLastCalledWith({ type: "run", requestId: runId });

      if (kind === "reboot") {
        snapshot({ status: "fault", stopReason: { kind: "fatal", message: "Slice fault" } });
        expect(workbench.getSnapshot().status).toBe("fault · Slice fault");
      }
      snapshot({ status: "running", instret: 100 });
      snapshot({ status: "running", instret: 101 }, loadId);
      expect(workbench.getSnapshot()).toMatchObject({
        linuxProgress: "Starting Linux…",
        bootError: "",
        consoleInputEnabled: false,
        controls: { pause: false, reset: false },
      });

      reply({ status: "running" });
      expect(workbench.getSnapshot()).toMatchObject({
        linuxProgress: "",
        consoleInputEnabled: true,
        controls: { pause: true, reset: true },
      });
    },
  );

  it("reports download and Worker boot errors and allows retry", async () => {
    vi.mocked(fetchLinuxImages).mockRejectedValueOnce(new Error("Image.gz: HTTP 503"));
    const { workbench, send, reply, requestId } = setup();
    await workbench.bootLinux("/linux/test/");
    expect(send).toHaveBeenCalledTimes(1);
    expect(workbench.getSnapshot()).toMatchObject({
      bootError: "Image.gz: HTTP 503",
      linuxProgress: "",
      controls: { load: true, reset: false },
    });

    vi.mocked(fetchLinuxImages).mockResolvedValueOnce(boot);
    await workbench.bootLinux("/linux/test/");
    reply({ status: "fault", stopReason: { kind: "fatal", message: "Bad boot image" } });
    expect(workbench.getSnapshot()).toMatchObject({
      bootError: "Bad boot image",
      linuxProgress: "",
      controls: { load: true, reset: false },
    });
    expect(send).toHaveBeenLastCalledWith({ ...boot, requestId: requestId() });
  });

  it("cancels the download when the Worker disconnects", async () => {
    vi.mocked(fetchLinuxImages).mockResolvedValueOnce(boot);
    const { workbench, send, emit } = setup();
    const start = workbench.bootLinux("/linux/test/");
    emit({ type: "connectionError" });
    await start;
    expect(send).toHaveBeenCalledTimes(1);
    expect(workbench.getSnapshot()).toMatchObject({
      bootError: "The machine Worker disconnected",
      controls: { load: false, reset: false },
    });
  });
});

it("matches observation replies independently of workbench commands", () => {
  const { workbench, emit, snapshot, send, requestId } = setup();
  snapshot();
  workbench.command("step");
  const stepRequest = requestId();
  const armingRequest = workbench.setObservationMask(0);
  expect(send).toHaveBeenLastCalledWith({
    type: "setObservationMask",
    requestId: armingRequest,
    mask: 0,
  });
  expect(armingRequest).not.toBe(stepRequest);
  emit({
    type: "state",
    ...state(),
    requestId: armingRequest,
    observation: { generation: 0, entries: [], dropped: {}, nextSequence: 0n },
    observationArming: { mask: 0, changedMask: defaultObservationMask, sequence: 0n },
  });
  expect(workbench.getObservation().mask).toBe(0);
  expect(workbench.getSnapshot().controls.step).toBe(false);
  snapshot({ status: "paused" }, stepRequest);
  expect(workbench.getSnapshot().controls.step).toBe(true);
});

describe("translation walk requests", () => {
  const cpu: CpuSnapshot = {
    board: "test",
    privilege: 3,
    waiting: false,
    attemptCount: 0n,
    csrs: Object.fromEntries(
      Object.keys(cpuCsrAddresses).map((name) => [name, 0]),
    ) as CpuSnapshot["csrs"],
  };

  it("accepts only the newest walk for the current machine generation", () => {
    const { workbench, emit, snapshot, send, requestId } = setup();
    const hart = createTestBoard().hart;

    workbench.walkTranslation();
    expect(send).toHaveBeenLastCalledWith({ type: "hello" });
    snapshot({ cpu });
    workbench.walkTranslation();
    const first = requestId();
    expect(send).toHaveBeenLastCalledWith({
      type: "walkTranslation",
      requestId: first,
      access: "fetch",
    });

    workbench.setWalkAccess("store");
    workbench.setWalkAddress("0x80000004");
    workbench.walkTranslation();
    const second = requestId();
    const result = hart.debugWalkTranslation(0x8000_0004, "store");
    expect(send).toHaveBeenLastCalledWith({
      type: "walkTranslation",
      requestId: second,
      access: "store",
      address: 0x8000_0004,
    });
    const pending = workbench.getSnapshot().translation;
    expect(pending.pending).toBe(true);
    snapshot({ cpu, pc: 0x8000_0008 }, second);
    emit({ type: "translationWalk", requestId: first, generation: 0, walk: result });
    emit({ type: "translationWalk", requestId: second, generation: 1, walk: result });
    expect(workbench.getSnapshot().translation).toMatchObject({ pending: true, result: undefined });

    emit({ type: "translationWalk", requestId: second, generation: 0, walk: result });
    expect(workbench.getSnapshot().translation).toMatchObject({
      pending: false,
      addressPlaceholder: "0x80000008",
      result: { address: "0x80000004", access: "Store" },
    });

    snapshot({ cpu, status: "running" });
    expect(workbench.getSnapshot().translation.addressPlaceholder).toBe("Current PC");
    workbench.walkTranslation();
    const beforeReset = requestId();
    emit({ type: "translationWalk", requestId: beforeReset, generation: 0, walk: result });
    expect(workbench.getSnapshot().translation.result?.address).toBe("0x80000004");
    snapshot({ cpu }, undefined, 1);
    expect(workbench.getSnapshot().translation).toMatchObject({
      pending: false,
      result: undefined,
    });
  });

  it.each(["reset", "load"] as const)(
    "accepts a walk queued after %s before its state reply",
    async (command) => {
      const { workbench, emit, snapshot, send, requestId, file } = setup();
      await workbench.loadFile(file);
      snapshot({ cpu }, requestId(), 1);

      if (command === "reset") workbench.command("reset");
      else await workbench.loadFile(file);
      const changeRequestId = requestId();
      expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ type: command }));

      workbench.walkTranslation();
      const walkRequestId = requestId();
      expect(send).toHaveBeenLastCalledWith({
        type: "walkTranslation",
        requestId: walkRequestId,
        access: "fetch",
      });

      const newPc = 0x8000_0100;
      const walk = createTestBoard().hart.debugWalkTranslation(newPc, "fetch");
      snapshot({ cpu, pc: newPc }, changeRequestId, 2);
      emit({ type: "translationWalk", requestId: walkRequestId, generation: 1, walk });
      expect(workbench.getSnapshot().translation).toMatchObject({
        pending: true,
        result: undefined,
      });

      emit({ type: "translationWalk", requestId: walkRequestId, generation: 2, walk });
      expect(workbench.getSnapshot().translation).toMatchObject({
        pending: false,
        result: { address: "0x80000100" },
      });
    },
  );

  it("keeps inspection outside execution controls and clears it on Worker error", () => {
    const { workbench, emit, snapshot, send, requestId } = setup();
    snapshot({ cpu });

    workbench.setWalkAddress("0x100000000");
    workbench.walkTranslation();
    expect(send).toHaveBeenLastCalledWith({ type: "hello" });
    expect(workbench.getSnapshot().translation.error).toContain("32-bit address");
    workbench.setWalkAddress("0");
    workbench.walkTranslation();
    expect(workbench.getSnapshot().translation).toMatchObject({ pending: true, error: "" });
    expect(workbench.getSnapshot().controls.step).toBe(true);

    workbench.command("step");
    const step = requestId();
    emit({ type: "translationWalk", requestId: step, generation: 0, walk: undefined });
    expect(workbench.getSnapshot().controls.step).toBe(false);
    expect(workbench.getSnapshot().translation.pending).toBe(true);

    emit({ type: "connectionError" });
    expect(workbench.getSnapshot().translation).toMatchObject({
      pending: false,
      available: false,
      result: undefined,
    });
  });
});

it("clears a recording at its matching Worker reply and loads symbols only on opening the view", async () => {
  const { workbench, emit, reply, requestId, send } = setup();
  const directory = "/linux/test/";
  const mask = defaultObservationMask | pcSampleMask;
  const cpu: MachineState["cpu"] = {
    board: "virt",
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
  };
  const machineState = (
    id: number | undefined,
    generation: number,
    sequence: bigint,
    sample: boolean,
    changedMask?: number,
  ): MachineToUiMessage => ({
    type: "state",
    ...state({ cpu, status: generation === 0 ? "empty" : "running" }),
    ...(id !== undefined ? { requestId: id } : {}),
    observation: {
      generation,
      entries: sample
        ? [
            {
              kind: ObservationKind.PcSample,
              sequence,
              attempt: sequence * 4096n,
              waiting: false,
              privilege: 3,
              pc: 0x8000_0000,
              paged: false,
            },
          ]
        : [],
      nextSequence: sample ? sequence + 1n : sequence,
      dropped: {},
    },
    ...(changedMask === undefined
      ? {}
      : {
          observationArming: { mask, changedMask, sequence: sample ? sequence + 1n : sequence },
        }),
  });
  vi.mocked(fetchLinuxImages).mockResolvedValueOnce(boot);
  const symbols = parseGuestSymbols("00000000 4 firmware_entry\n");
  vi.mocked(fetchLinuxSymbols).mockResolvedValueOnce({ firmware: symbols, kernel: symbols });
  workbench.profileCommand("start");
  expect(send).toHaveBeenLastCalledWith({
    type: "setObservationMask",
    requestId: requestId(),
    mask,
  });
  emit(machineState(requestId(), 0, 0n, false, pcSampleMask));
  await workbench.bootLinux(directory);
  reply();
  emit(machineState(requestId(), 1, 0n, true));
  expect(workbench.getSnapshot().profile).toMatchObject({ recording: true, total: 1n });
  expect(fetchLinuxSymbols).not.toHaveBeenCalled();
  workbench.showKernelProfile(true, directory);
  await vi.waitFor(() =>
    expect(workbench.getSnapshot().profile.table?.[0]?.rows[0]?.name).toBe("firmware_entry"),
  );
  expect(fetchLinuxSymbols).toHaveBeenCalledExactlyOnceWith(directory, expect.any(AbortSignal));

  workbench.profileCommand("clear");
  const clear = requestId();
  expect(send).toHaveBeenLastCalledWith({ type: "setObservationMask", requestId: clear, mask });
  emit(machineState(undefined, 1, 1n, true));
  expect(workbench.getSnapshot().profile.total).toBe(2n);
  emit(machineState(clear, 1, 2n, true, 0));
  expect(workbench.getSnapshot().profile).toMatchObject({ recording: true, total: 0n });
  emit(machineState(undefined, 1, 3n, true));
  expect(workbench.getSnapshot().profile.total).toBe(1n);
});

it("opens the devices view after timer setup and shows the replacement snapshot on reset", async () => {
  const { workbench, emit, file, requestId, send } = setup();
  const devices = createTestBoard().inspectDevices();
  const observation = (generation: number) => ({
    generation,
    entries: [],
    dropped: {},
    nextSequence: 0n,
  });
  await workbench.loadFile(file);
  emit({
    type: "state",
    ...state({
      devices: {
        ...devices,
        attemptCount: 60n,
        clint: { ...devices.clint, mtime: 6n, mtimecmp: 5n, mtip: true },
      },
    }),
    requestId: requestId(),
    observation: observation(1),
  });
  expect(workbench.getSnapshot().devices).toBeUndefined();

  workbench.showDevices(true);
  expect(send).toHaveBeenLastCalledWith({
    type: "setObservationMask",
    requestId: requestId(),
    mask: defaultObservationMask | mmioAccessMask,
  });
  expect(workbench.getSnapshot().devices).toMatchObject({
    attemptCount: "60",
    timer: { mtime: "6", mtimecmp: "5", remaining: "0 ticks (due)" },
    lines: [
      { route: "CLINT → MTIP", asserted: true },
      { route: "CLINT → MSIP", asserted: false },
    ],
  });
  workbench.command("reset");
  emit({
    type: "state",
    ...state({ devices }),
    requestId: requestId(),
    observation: observation(2),
  });
  expect(workbench.getSnapshot().devices).toMatchObject({
    attemptCount: "0",
    timer: { mtime: "0", mtimecmp: "18446744073709551615" },
    lines: [
      { route: "CLINT → MTIP", asserted: false },
      { route: "CLINT → MSIP", asserted: false },
    ],
  });
});

it("keeps MMIO and PC sampling armed when their requests overlap", () => {
  const { workbench, send, requestId } = setup();
  workbench.profileCommand("start");
  workbench.showDevices(true);
  expect(send).toHaveBeenLastCalledWith({
    type: "setObservationMask",
    requestId: requestId(),
    mask: defaultObservationMask | pcSampleMask | mmioAccessMask,
  });
  workbench.showDevices(false);
  expect(send).toHaveBeenCalledTimes(3); // hello and two arming requests.
});
