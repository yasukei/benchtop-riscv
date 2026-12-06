import { expect, it, vi } from "vitest";
import {
  BusError,
  MachineInterrupt,
  ObservedDevice,
  plicSourceLine,
  SupervisorInterrupt,
} from "@benchtop-riscv/core";
import type { DeviceObserver } from "@benchtop-riscv/core";
import {
  Clint,
  clintRegisterNames,
  DeviceObservation,
  Plic,
  plicRegisterNames,
  Uart,
  uartRegisterNames,
} from "./index.js";

const { MSIP, MTIP, MEIP } = MachineInterrupt;
const { SEIP } = SupervisorInterrupt;
const sourceId = 10;

function harness() {
  let attempt = 0n;
  const events: unknown[][] = [];
  const interrupt = {
    getAttemptCount: () => attempt,
    setDeadline: vi.fn(),
    setPending: vi.fn(),
  };
  const observer: DeviceObserver = {
    onMmioAccess: (...args) => events.push(args),
    onInterruptLine: (...args) => events.push(args),
  };
  const observation = new DeviceObservation(observer, interrupt.getAttemptCount);
  return {
    events,
    interrupt,
    observation,
    at: (count: bigint) => {
      attempt = count;
    },
  };
}

it("records CLINT accesses before the MSIP and MTIP transitions they cause", () => {
  const { observation, interrupt, events, at } = harness();
  const clint = new Clint(0, 10n, interrupt, observation);
  const device = ObservedDevice.Clint;
  at(7n);
  clint.store(0, 4, -1);
  expect(clint.load(0, 4)).toBe(1);
  clint.store(0x4000, 4, 2);
  clint.store(0x4004, 4, 0);
  expect(interrupt.setDeadline).toHaveBeenLastCalledWith(20n);
  at(20n);
  clint.updateTimerInterrupt();
  const deadlineCalls = interrupt.setDeadline.mock.calls.length;
  const pendingCalls = interrupt.setPending.mock.calls.length;
  expect(clint.inspect()).toEqual({
    mtime: 2n,
    mtimecmp: 2n,
    msip: 1,
    msipAsserted: true,
    mtip: true,
    attemptsPerTick: 10n,
    tickStartAttempt: 20n,
  });
  expect(clint.inspect()).toEqual(clint.inspect());
  expect(interrupt.setDeadline).toHaveBeenCalledTimes(deadlineCalls);
  expect(interrupt.setPending).toHaveBeenCalledTimes(pendingCalls);
  clint.store(0x4000, 4, 3);
  clint.store(0x4000, 4, 3);
  expect(() => clint.load(0, 1)).toThrow(BusError);
  expect(() => clint.store(4, 4, 0)).toThrow(BusError);
  clint.reset();
  expect(clint.inspect()).toEqual({
    mtime: 0n,
    mtimecmp: 0xffff_ffff_ffff_ffffn,
    msip: 0,
    msipAsserted: false,
    mtip: false,
    attemptsPerTick: 10n,
    tickStartAttempt: 20n,
  });
  expect(events).toEqual([
    [7n, device, 0, 4, 0xffff_ffff, true],
    [7n, device, MSIP, true, 0],
    [7n, device, 0, 4, 1, false],
    [7n, device, 0x4000, 4, 2, true],
    [7n, device, 0x4004, 4, 0, true],
    [20n, device, MTIP, true, 0],
    [20n, device, 0x4000, 4, 3, true],
    [20n, device, MTIP, false, 0],
    [20n, device, 0x4000, 4, 3, true],
    [20n, device, MSIP, false, 0],
  ]);
});

it("records PLIC MMIO and both line levels without claiming during inspection", () => {
  const { observation, interrupt, events, at } = harness();
  const plic = new Plic(0, interrupt, observation);
  const uart = new Uart(0, plic.source(sourceId), () => {});
  const device = ObservedDevice.Plic;
  const claim = 0x201004;
  const enabled = 1 << sourceId;

  plic.store(4 * sourceId, 4, 5);
  plic.store(0x2000, 4, enabled);
  plic.store(0x2080, 4, enabled);
  plic.store(0x201000, 4, 2);
  uart.store(1, 1, 1);
  events.length = 0;
  at(42n);
  uart.pushInput(Uint8Array.of(0x83));
  const wasPending = plic.inspect();
  const pendingCalls = interrupt.setPending.mock.calls.length;
  expect(wasPending).toMatchObject({
    meip: true,
    seip: true,
    claimedSources: [],
    machine: { enable: [enabled, 0, 0], threshold: 0 },
    supervisor: { enable: [enabled, 0, 0], threshold: 2 },
  });
  expect(wasPending.sources[sourceId - 1]).toEqual({ id: sourceId, pending: true, priority: 5 });
  expect(plic.inspect()).toEqual(wasPending);
  expect(interrupt.setPending).toHaveBeenCalledTimes(pendingCalls);
  at(43n);
  expect(plic.load(claim, 4)).toBe(sourceId);
  const claimed = plic.inspect();
  expect(claimed).toMatchObject({ meip: false, seip: false, claimedSources: [sourceId] });
  expect(claimed.sources[sourceId - 1]).toEqual({ id: sourceId, pending: false, priority: 5 });
  expect(wasPending.sources[sourceId - 1]?.pending).toBe(true);
  expect(uart.load(0, 1)).toBe(0x83);
  plic.store(claim, 4, sourceId);
  expect(() => plic.store(claim, 2, sourceId)).toThrow(BusError);
  expect(() => plic.load(claim + 2, 4)).toThrow(BusError);
  plic.reset();
  expect(plic.inspect()).toMatchObject({
    meip: false,
    seip: false,
    claimedSources: [],
    machine: { enable: [0, 0, 0], threshold: 0 },
    supervisor: { enable: [0, 0, 0], threshold: 0 },
  });
  expect(plic.inspect().sources.every(({ pending, priority }) => !pending && priority === 0)).toBe(
    true,
  );
  expect(events).toEqual([
    [42n, device, MEIP, true, 0],
    [42n, device, SEIP, true, 0],
    [43n, device, claim, 4, sourceId, false],
    [43n, device, MEIP, false, 0],
    [43n, device, SEIP, false, 0],
    [43n, device, claim, 4, sourceId, true],
  ]);
});

it("records the actual UART RBR and IIR values without consuming either during inspection", () => {
  const { observation, events, at } = harness();
  const line = { setLevel: vi.fn() };
  const uart = new Uart(0, line, () => {}, { sink: observation, source: sourceId });
  const device = ObservedDevice.Uart;
  uart.pushInput(Uint8Array.of(0x9c));
  expect(uart.inspect()).toEqual({
    asserted: false,
    ier: 0,
    lcr: 0,
    receivePending: true,
    transmitPending: false,
  });
  at(3n);
  uart.store(1, 1, 0x103);
  const lineCalls = line.setLevel.mock.calls.length;
  expect(uart.inspect()).toEqual({
    asserted: true,
    ier: 3,
    lcr: 0,
    receivePending: true,
    transmitPending: true,
  });
  expect(line.setLevel).toHaveBeenCalledTimes(lineCalls);
  expect(uart.load(0, 1)).toBe(0x9c);
  expect(uart.inspect()).toEqual({
    asserted: true,
    ier: 3,
    lcr: 0,
    receivePending: false,
    transmitPending: true,
  });
  expect(uart.load(2, 1)).toBe(2);
  expect(uart.load(2, 1)).toBe(1);
  expect(() => uart.load(2, 4)).toThrow(BusError);
  expect(() => uart.store(8, 1, 0)).toThrow(BusError);
  uart.reset();
  expect(uart.inspect()).toEqual({
    asserted: false,
    ier: 0,
    lcr: 0,
    receivePending: false,
    transmitPending: false,
  });
  expect(events).toEqual([
    [3n, device, 1, 1, 3, true],
    [3n, device, plicSourceLine, true, sourceId],
    [3n, device, 0, 1, 0x9c, false],
    [3n, device, 2, 1, 2, false],
    [3n, device, plicSourceLine, false, sourceId],
    [3n, device, 2, 1, 1, false],
  ]);
});

it("preserves UART behavior when disconnected or when the observer throws", () => {
  const fail = (): never => {
    throw new Error("observer failed");
  };
  const observation = new DeviceObservation(
    { onMmioAccess: fail, onInterruptLine: fail },
    () => 0n,
  );
  const throwingGetters = new DeviceObservation(
    {
      get onMmioAccess() {
        return fail();
      },
      get onInterruptLine() {
        return fail();
      },
    },
    () => 0n,
  );
  for (const sink of [
    undefined,
    { sink: observation, source: sourceId },
    { sink: throwingGetters, source: sourceId },
  ]) {
    const line = { setLevel: vi.fn() };
    const transmit = vi.fn();
    const uart = new Uart(0, line, transmit, sink);
    uart.store(1, 1, 1);
    uart.pushInput(Uint8Array.of(0xa5));
    expect(line.setLevel).toHaveBeenLastCalledWith(true);
    expect(uart.load(0, 1)).toBe(0xa5);
    expect(line.setLevel).toHaveBeenLastCalledWith(false);
    uart.store(0, 1, 0xa5);
    expect(transmit).toHaveBeenCalledExactlyOnceWith(0xa5);
  }
});

it("records an accepted THR write even when the host transmit callback throws", () => {
  const { observation, events } = harness();
  const failure = new Error("host transmit failed");
  const uart = new Uart(
    0,
    { setLevel: () => {} },
    () => {
      throw failure;
    },
    {
      sink: observation,
      source: sourceId,
    },
  );
  expect(() => uart.store(0, 1, 0x141)).toThrow(failure);
  expect(events).toEqual([[0n, ObservedDevice.Uart, 0, 1, 0x41, true]]);
  expect(uart.load(5, 1)).toBe(0x60);
});

it("names the CLINT, PLIC and aliased UART registers by offset", () => {
  expect(clintRegisterNames).toEqual({
    0: "msip",
    0x4000: "mtimecmp",
    0x4004: "mtimecmp high",
    0xbff8: "mtime",
    0xbffc: "mtime high",
  });
  expect(plicRegisterNames).toMatchObject({
    40: "priority[10]",
    380: "priority[95]",
    0x1008: "pending[2]",
    0x2000: "enable[M][0]",
    0x2088: "enable[S][2]",
    0x200000: "threshold[M]",
    0x200004: "claim/complete[M]",
    0x201000: "threshold[S]",
    0x201004: "claim/complete[S]",
  });
  expect(plicRegisterNames[0x208c]).toBeUndefined();
  expect(uartRegisterNames).toMatchObject({
    0: { read: "RBR", write: "THR", divisorLatch: "DLL" },
    1: { read: "IER", write: "IER", divisorLatch: "DLM" },
    2: { read: "IIR", write: "FCR" },
    5: { read: "LSR", write: "LSR" },
  });
});
