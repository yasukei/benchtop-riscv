import { ObservationKind } from "@benchtop-riscv/core";
import type { MachineToUiMessage, UiToMachineMessage } from "@benchtop-riscv/core";
import { describe, expect, it } from "vitest";
import { MachineClient, type ClientEvent, type MachineWorker } from "./machine-client.js";

class FakeWorker implements MachineWorker {
  readonly sent: UiToMachineMessage[] = [];
  readonly transfers: (Transferable[] | undefined)[] = [];
  readonly listeners = new Map<string, Set<EventListener>>();
  terminated = false;

  postMessage(message: UiToMachineMessage, transfer?: Transferable[]): void {
    this.sent.push(message);
    this.transfers.push(transfer);
  }
  addEventListener(type: string, listener: EventListener): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)?.add(listener);
  }
  removeEventListener(type: string, listener: EventListener): void {
    this.listeners.get(type)?.delete(listener);
  }
  terminate(): void {
    this.terminated = true;
  }
  dispatch(type: string, data?: MachineToUiMessage): void {
    for (const listener of this.listeners.get(type) ?? []) listener({ data } as MessageEvent);
  }
}

describe("MachineClient", () => {
  it("forwards messages in both directions", () => {
    const worker = new FakeWorker();
    const client = new MachineClient(worker);
    const events: ClientEvent[] = [];
    client.subscribe((event) => events.push(event));

    client.send({ type: "hello" });
    worker.dispatch("message", { type: "ready", isa: "rv32i" });

    expect(worker.sent).toEqual([{ type: "hello" }]);
    expect(events).toEqual([{ type: "ready", isa: "rv32i" }]);
  });

  it("transfers ELF buffers and forwards execution commands and responses", () => {
    const worker = new FakeWorker();
    const client = new MachineClient(worker);
    const events: ClientEvent[] = [];
    client.subscribe((event) => events.push(event));
    const image = new ArrayBuffer(16);
    const commands = [
      { type: "load", requestId: client.allocateRequestId(), name: "test.elf", image },
      { type: "run", requestId: client.allocateRequestId() },
      { type: "pause", requestId: client.allocateRequestId() },
      { type: "step", requestId: client.allocateRequestId(), count: 2 },
      { type: "reset", requestId: client.allocateRequestId() },
    ] satisfies UiToMachineMessage[];
    commands.forEach((command) => client.send(command));
    expect(commands.map((command) => command.requestId)).toEqual([1, 2, 3, 4, 5]);
    expect(worker.sent).toEqual(commands);
    expect(worker.transfers).toEqual([[image], undefined, undefined, undefined, undefined]);
    // Model the structured clone that postMessage performs in a real Worker.
    const received = structuredClone(worker.sent[0], { transfer: worker.transfers[0] });
    expect(image.byteLength).toBe(0);
    expect(received).toMatchObject({ type: "load", requestId: 1, name: "test.elf" });
    if (received?.type === "load") expect(received.image.byteLength).toBe(16);
    const messages: MachineToUiMessage[] = [
      {
        type: "state",
        observation: { generation: 1, entries: [], dropped: {}, nextSequence: 0n },
        requestId: 4,
        status: "paused",
        pc: 0x8000_0004,
        x: Array(32).fill(0),
        instret: 1,
        cpu: undefined,
        devices: undefined,
        instruction: undefined,
        stopReason: { kind: "budget" },
      },
      { type: "loadError", requestId: 1, code: "bad-magic", message: "Missing ELF magic" },
    ];
    messages.forEach((message) => worker.dispatch("message", message));
    expect(events).toEqual(messages);
  });

  it("transfers boot images and carries console bytes in both directions", () => {
    const worker = new FakeWorker();
    const client = new MachineClient(worker);
    const events: ClientEvent[] = [];
    client.subscribe((event) => events.push(event));
    const firmware = Uint8Array.of(1).buffer;
    const kernel = Uint8Array.of(2).buffer;
    const initramfs = Uint8Array.of(3).buffer;
    const boot = {
      type: "boot",
      requestId: 2,
      firmware: { format: "raw", image: firmware, runtimeSize: 4096 },
      kernel,
      initramfs,
      bootargs: "console=ttyS0",
    } as const;
    client.send(boot);
    expect(worker.transfers[0]).toEqual([firmware, kernel, initramfs]);
    const received = structuredClone(worker.sent[0], { transfer: worker.transfers[0] });
    expect([firmware.byteLength, kernel.byteLength, initramfs.byteLength]).toEqual([0, 0, 0]);
    expect(received).toEqual({
      type: "boot",
      requestId: 2,
      firmware: { format: "raw", image: Uint8Array.of(1).buffer, runtimeSize: 4096 },
      kernel: Uint8Array.of(2).buffer,
      initramfs: Uint8Array.of(3).buffer,
      bootargs: "console=ttyS0",
    });

    const input = { type: "consoleInput", bytes: Uint8Array.of(0x0d) } as const;
    const output = { type: "consoleOutput", bytes: Uint8Array.of(0x0d, 0x0a) } as const;
    client.send(input);
    worker.dispatch("message", output);
    expect(worker.sent[1]).toEqual(input);
    expect(worker.transfers[1]).toBeUndefined();
    expect(events).toEqual([output]);
  });

  it("transfers a buffer only once if boot images share it", () => {
    const worker = new FakeWorker();
    const client = new MachineClient(worker);
    const firmware = new ArrayBuffer(64);
    const shared = new ArrayBuffer(64);

    client.send({
      type: "boot",
      requestId: 2,
      firmware: { format: "raw", image: firmware, runtimeSize: 4096 },
      kernel: shared,
      initramfs: shared,
      bootargs: "",
    });

    expect(worker.transfers[0]).toEqual([firmware, shared]);
    const received = structuredClone(worker.sent[0], { transfer: worker.transfers[0] });
    expect(received?.type).toBe("boot");
    if (received?.type === "boot") expect(received.kernel).toBe(received.initramfs);
  });

  it("reports Worker errors as connection errors", () => {
    const worker = new FakeWorker();
    const client = new MachineClient(worker);
    const events: ClientEvent[] = [];
    client.subscribe((event) => events.push(event));

    worker.dispatch("error");
    worker.dispatch("messageerror");

    expect(events).toEqual([{ type: "connectionError" }, { type: "connectionError" }]);
  });

  it("stops delivering events after unsubscribe and close", () => {
    const worker = new FakeWorker();
    const client = new MachineClient(worker);
    const events: ClientEvent[] = [];
    const unsubscribe = client.subscribe((event) => events.push(event));

    unsubscribe();
    worker.dispatch("message", { type: "ready", isa: "rv32i" });
    client.close();

    expect(events).toEqual([]);
    expect(worker.terminated).toBe(true);
    expect([...worker.listeners.values()].every((set) => set.size === 0)).toBe(true);
  });
});

it("collects events without subscribers and clears them only on a new machine generation", () => {
  const worker = new FakeWorker();
  const client = new MachineClient(worker);
  const state = {
    type: "state",
    status: "paused",
    pc: 0x8000_0004,
    x: Array<number>(32).fill(0),
    instret: 1,
    cpu: undefined,
    devices: undefined,
    instruction: undefined,
    stopReason: { kind: "budget" },
  } as const;
  const satp = {
    kind: ObservationKind.SatpWrite,
    sequence: 0n,
    attempt: 0n,
    privilege: 3,
    oldValue: 0,
    newValue: 0,
  } as const;
  const gap = {
    kind: "gap",
    firstSequence: 1n,
    lastSequence: 1n,
    dropped: { [ObservationKind.WfiWake]: 1n },
  } as const;
  const observation = {
    generation: 1,
    entries: [satp, gap],
    dropped: gap.dropped,
    nextSequence: 2n,
  };
  worker.dispatch("message", { ...state, observation });
  expect(client.getObservation()).toMatchObject({
    generation: 1,
    entries: [satp, { kind: "discontinuity", dropped: gap.dropped }],
    dropped: gap.dropped,
  });

  const events: ClientEvent[] = [];
  client.subscribe((event) => events.push(event));
  worker.dispatch("message", {
    ...state,
    observation: { ...observation, entries: [], dropped: {} },
  });
  expect(client.getObservation().dropped).toEqual(gap.dropped);
  worker.dispatch("message", {
    ...state,
    status: "loaded",
    observation: { generation: 2, entries: [], dropped: {}, nextSequence: 0n },
  });
  worker.dispatch("message", { ...state, observation });
  expect(events).toHaveLength(2);
  expect(client.getObservation()).toMatchObject({ generation: 2, entries: [], dropped: {} });
});
