import type { MachineToUiMessage, UiToMachineMessage } from "@benchtop-riscv/core";
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** ELF32 with one PT_LOAD segment containing jal x0, 0. */
function loopImage(): ArrayBuffer {
  const image = new ArrayBuffer(88);
  const bytes = new Uint8Array(image);
  const view = new DataView(image);
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1]);
  view.setUint16(16, 2, true);
  view.setUint16(18, 243, true);
  view.setUint32(20, 1, true);
  view.setUint32(24, 0x8000_0000, true);
  view.setUint32(28, 52, true);
  view.setUint16(40, 52, true);
  view.setUint16(42, 32, true);
  view.setUint16(44, 1, true);
  view.setUint32(52, 1, true);
  view.setUint32(56, 84, true);
  view.setUint32(60, 0x8000_0000, true);
  view.setUint32(64, 0x8000_0000, true);
  view.setUint32(68, 4, true);
  view.setUint32(72, 4, true);
  view.setUint32(76, 5, true);
  view.setUint32(84, 0x0000006f, true);
  return image;
}

it("runs and handles an incoming pause without timer callbacks", async () => {
  // Freeze the clock so periodic state reports do not depend on test duration.
  vi.useFakeTimers({ toFake: ["setTimeout", "performance"] });
  const deliveries: (() => void)[] = [];
  function deliverSlice(): void {
    const deliver = deliveries.shift();
    if (!deliver) throw new Error("No Worker slice queued");
    deliver();
  }

  vi.stubGlobal(
    "MessageChannel",
    class {
      readonly port1 = { onmessage: null as ((event: MessageEvent<unknown>) => void) | null };
      readonly port2 = {
        postMessage: (data: unknown) => {
          deliveries.push(() => this.port1.onmessage?.(new MessageEvent("message", { data })));
        },
      };
    },
  );
  let handle: ((event: MessageEvent<UiToMachineMessage>) => void) | undefined;
  vi.stubGlobal("addEventListener", (type: string, listener: typeof handle) => {
    if (type === "message") handle = listener;
  });
  const posted: MachineToUiMessage[] = [];
  vi.stubGlobal("postMessage", (message: MachineToUiMessage) => {
    posted.push(message);
  });
  await import("./machine.worker.js");

  const listener = handle;
  if (!listener) throw new Error("Worker did not register a message listener");
  const send = (data: UiToMachineMessage) => listener(new MessageEvent("message", { data }));

  send({ type: "load", requestId: 1, name: "loop.elf", image: loopImage() });
  expect(posted.at(-1)).toMatchObject({ type: "state", status: "loaded" });

  send({ type: "run", requestId: 3 });
  expect(posted.at(-1)).toMatchObject({ type: "state", status: "running", instret: 0 });
  expect(deliveries).toHaveLength(1);
  deliverSlice();
  expect(deliveries).toHaveLength(1);

  send({ type: "pause", requestId: 4 });
  const paused = posted.at(-1);
  expect(paused).toMatchObject({
    type: "state",
    status: "paused",
    pc: 0x8000_0000,
    instret: 10_000,
    stopReason: { kind: "budget" },
  });

  deliverSlice();
  expect(deliveries).toHaveLength(0);
  posted.length = 0;
  // Pausing again posts a fresh state while the Worker is already paused.
  send({ type: "pause", requestId: 7 });
  expect(posted.at(-1)).toEqual({ ...paused, requestId: 7 });
  expect(vi.getTimerCount()).toBe(0);
});
