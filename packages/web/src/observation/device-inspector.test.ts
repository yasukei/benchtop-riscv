import {
  defaultObservationMask,
  MachineInterrupt,
  ObservedDevice,
  ObservationKind,
  plicSourceLine,
  SupervisorInterrupt,
} from "@benchtop-riscv/core";
import type { ObservationBatch, ObservationEvent } from "@benchtop-riscv/core";
import {
  createTestBoard,
  createVirtBoard,
  plicSupervisorClaimComplete,
} from "@benchtop-riscv/machine";
import { describe, expect, it } from "vitest";
import { DeviceInspector } from "./device-inspector.js";
import type { LineChange, MmioAccess } from "./device-state.js";
import { uartReceiveMask } from "./uart-receive.js";

const mask = defaultObservationMask | uartReceiveMask;

function mmio(
  sequence: number,
  device: MmioAccess["device"],
  offset: number,
  value: number,
  write = false,
  attempt = 20n,
): MmioAccess {
  return {
    kind: ObservationKind.MmioAccess,
    sequence: BigInt(sequence),
    attempt,
    device,
    offset,
    size: device === ObservedDevice.Uart ? 1 : 4,
    write,
    value,
  };
}

function line(
  sequence: number,
  device: LineChange["device"],
  line: LineChange["line"],
  source = 0,
): LineChange {
  return {
    kind: ObservationKind.InterruptLine,
    sequence: BigInt(sequence),
    attempt: 20n,
    device,
    line,
    source,
    asserted: true,
  };
}

function batch(entries: ObservationBatch["entries"], nextSequence: number): ObservationBatch {
  return { generation: 1, entries, nextSequence: BigInt(nextSequence), dropped: {} };
}

const uart = ObservedDevice.Uart;
const plic = ObservedDevice.Plic;
const clint = ObservedDevice.Clint;

const prefix: ObservationEvent[] = [
  line(0, uart, plicSourceLine, 10),
  line(1, plic, MachineInterrupt.MEIP),
  line(2, plic, SupervisorInterrupt.SEIP),
  {
    kind: ObservationKind.TrapEntry,
    sequence: 3n,
    attempt: 20n,
    interrupt: true,
    cause: SupervisorInterrupt.SEIP,
    privilege: 1,
    previousPrivilege: 0,
    epc: 0,
    tval: 0,
    satp: 0,
    sscratch: 0,
  },
  mmio(4, plic, plicSupervisorClaimComplete, 10),
  mmio(5, uart, 2, 0xc4), // IIR reports RX.
  mmio(6, uart, 0, 0x78),
];
const complete = mmio(7, plic, plicSupervisorClaimComplete, 10, true);

function virtInspector() {
  const inspector = new DeviceInspector();
  // The MMIO arming reply seeds the UART register bank before the first observed access.
  inspector.accept(
    batch([], 0),
    mask,
    undefined,
    createVirtBoard({ ramSize: 8 << 20 }).inspectDevices(),
  );
  return inspector;
}

describe("UART receive chain", () => {
  it("follows a receive interrupt across batches and displays an incomplete chain until completion", () => {
    const inspector = virtInspector();
    inspector.accept(batch(prefix.slice(0, 6), 6), mask);
    expect(inspector.view(mask)?.receive).toMatchObject({
      complete: false,
      steps: [{ stage: "rise" }, { stage: "route" }, { stage: "trap" }, { stage: "claim" }],
    });
    inspector.accept(batch(prefix.slice(6), 7), mask);
    expect(inspector.view(mask)?.receive).toMatchObject({
      complete: false,
      steps: [
        { stage: "rise" },
        { stage: "route" },
        { stage: "trap" },
        { stage: "claim" },
        { stage: "read", byte: "0x78" },
      ],
    });
    inspector.accept(batch([complete], 8), mask);
    expect(inspector.view(mask)?.receive).toMatchObject({
      complete: true,
      steps: [
        { stage: "rise" },
        { stage: "route" },
        { stage: "trap" },
        { stage: "claim" },
        { stage: "read", byte: "0x78" },
        { stage: "complete" },
      ],
    });
  });

  it("keeps a receive while a different UART interrupt rises during the claim", () => {
    const inspector = virtInspector();
    inspector.accept(
      batch([...prefix, line(7, uart, plicSourceLine, 10), { ...complete, sequence: 8n }], 9),
      mask,
    );
    expect(inspector.view(mask)?.receive?.complete).toBe(true);
  });

  it("does not pair a completion across MMIO loss", () => {
    const inspector = virtInspector();
    const lost = { [ObservationKind.MmioAccess]: 1n };
    inspector.accept(
      {
        ...batch(
          [
            ...prefix,
            { kind: "gap", firstSequence: 7n, lastSequence: 7n, dropped: lost },
            { ...complete, sequence: 8n },
          ],
          9,
        ),
        dropped: lost,
      },
      mask,
    );
    expect(inspector.view(mask)).toMatchObject({
      receive: { complete: false },
      workerDropped: 1n,
    });
  });

  it("recognizes a direct NUL read when it releases the UART line", () => {
    const inspector = virtInspector();
    const zero = mmio(5, uart, 0, 0);
    inspector.accept(batch([...prefix.slice(0, 5), zero], 6), mask);
    expect(inspector.view(mask)?.receive).toEqual({ complete: false, steps: [] });
    inspector.accept(
      batch([{ ...line(6, uart, plicSourceLine, 10), asserted: false }, complete], 8),
      mask,
    );
    expect(inspector.view(mask)?.receive).toMatchObject({
      complete: true,
      steps: [
        { stage: "rise" },
        { stage: "route" },
        { stage: "trap" },
        { stage: "claim" },
        { stage: "read", byte: "0x00" },
        { stage: "complete" },
      ],
    });
  });

  it("does not attribute transmit IIR, unrelated claims or a divisor-latch read to receive", () => {
    const transmit = virtInspector();
    transmit.accept(batch(prefix.slice(0, 3), 3), mask);
    expect(transmit.view(mask)?.receive).toEqual({ complete: false, steps: [] });
    transmit.accept(batch(prefix.slice(3, 5), 5), mask);
    expect(transmit.view(mask)?.receive).toEqual({ complete: false, steps: [] });
    transmit.accept(batch([mmio(5, uart, 2, 0xc2), mmio(6, uart, 0, 0)], 7), mask);
    expect(transmit.view(mask)?.receive).toEqual({ complete: false, steps: [] });
    transmit.accept(batch([complete], 8), mask);
    expect(transmit.view(mask)?.receive).toEqual({ complete: false, steps: [] });

    const unclaimed = virtInspector();
    unclaimed.accept(
      batch(
        [
          ...prefix.slice(0, 4),
          mmio(4, plic, plicSupervisorClaimComplete, 11),
          ...prefix.slice(5),
          complete,
        ],
        8,
      ),
      mask,
    );
    expect(unclaimed.view(mask)?.receive).toEqual({ complete: false, steps: [] });

    const divisorLatch = virtInspector();
    divisorLatch.accept(
      batch(
        [
          ...prefix.slice(0, 6),
          mmio(6, uart, 3, 0x80, true),
          mmio(7, uart, 0, 0x78),
          { ...complete, sequence: 8n },
        ],
        9,
      ),
      mask,
    );
    expect(divisorLatch.view(mask)?.receive?.steps.at(-1)?.stage).toBe("claim");
    expect(
      divisorLatch.view(mask)?.mmio.find(({ device }) => device === uart)?.rows[0],
    ).toMatchObject({
      register: "DLL",
      value: "0x78",
      operation: "Read",
    });
  });
});

it("formats device registers and keeps the most recent accesses with per-device bounds", () => {
  const inspector = virtInspector();
  const writes = Array.from({ length: 20 }, (_, index) => mmio(index, clint, 0x4000, index, true));
  inspector.accept(
    batch(
      [...writes, mmio(20, uart, 2, 0x07, true), mmio(21, plic, plicSupervisorClaimComplete, 10)],
      22,
    ),
    mask,
  );
  const devices = inspector.view(mask)!.mmio;
  expect(devices.find(({ device }) => device === clint)).toMatchObject({
    dropped: 4n,
    rows: writes
      .slice(4)
      .reverse()
      .map(({ value }) => ({
        register: "mtimecmp",
        operation: "Write",
        value: `0x${value.toString(16).padStart(8, "0")}`,
        attempt: "20",
      })),
  });
  expect(devices.find(({ device }) => device === plic)).toMatchObject({
    dropped: 0n,
    rows: [{ register: "claim/complete[S]", value: "0x0000000a", operation: "Read" }],
  });
  expect(devices.find(({ device }) => device === uart)?.rows[0]).toMatchObject({
    register: "FCR",
    value: "0x07",
    operation: "Write",
  });
});

it("uses the snapshot watermark for newer writes and line changes at the same attempt", () => {
  const inspector = new DeviceInspector();
  const snapshot = createTestBoard({ ramSize: 4096 }).inspectDevices();
  inspector.accept(batch([mmio(0, clint, 0x4000, 1, true)], 1), mask, undefined, {
    ...snapshot,
    attemptCount: 25n,
    clint: { ...snapshot.clint, mtime: 2n, mtimecmp: 9n, tickStartAttempt: 22n },
  });
  expect(inspector.view(mask)?.timer).toEqual({ mtime: "2", mtimecmp: "9", remaining: "7 ticks" });

  inspector.accept(
    batch(
      [
        mmio(1, clint, 0x4000, 3, true, 25n),
        mmio(2, clint, 0xbff8, 3, true, 27n),
        { ...line(3, clint, MachineInterrupt.MTIP), attempt: 27n },
        mmio(4, clint, 0xbff8, 4, false, 38n),
      ],
      5,
    ),
    mask,
  );
  expect(inspector.view(mask)).toMatchObject({
    attemptCount: "38",
    timer: { mtime: "4", mtimecmp: "3", remaining: "0 ticks (due)" },
    lines: [
      { route: "CLINT → MTIP", asserted: true },
      { route: "CLINT → MSIP", asserted: false },
    ],
    regions: [{ name: "RAM", range: "0x80000000–0x80000fff" }, { name: "CLINT" }],
  });
});

it("holds the last reliable timer state through a gap until a new snapshot arrives", () => {
  const inspector = new DeviceInspector();
  const snapshot = createTestBoard({ ramSize: 4096 }).inspectDevices();
  inspector.accept(batch([], 0), mask, undefined, snapshot);
  const lost = { [ObservationKind.MmioAccess]: 1n };
  inspector.accept(
    {
      ...batch(
        [
          mmio(0, clint, 0x4000, 2, true, 2n),
          { kind: "gap", firstSequence: 1n, lastSequence: 1n, dropped: lost },
          line(2, clint, MachineInterrupt.MTIP),
        ],
        3,
      ),
      dropped: lost,
    },
    mask,
  );
  expect(inspector.view(mask)).toMatchObject({
    attemptCount: "2",
    timer: { mtime: "0", mtimecmp: "18446744069414584322" },
    lines: [
      { route: "CLINT → MTIP", asserted: false },
      { route: "CLINT → MSIP", asserted: false },
    ],
  });
  inspector.accept(batch([mmio(3, clint, 0x4004, 0, true, 21n)], 4), mask);
  expect(inspector.view(mask)?.attemptCount).toBe("2");
  inspector.accept(batch([], 4), mask, undefined, {
    ...snapshot,
    attemptCount: 21n,
    clint: { ...snapshot.clint, mtime: 2n, mtimecmp: 2n, mtip: true, tickStartAttempt: 20n },
  });
  expect(inspector.view(mask)).toMatchObject({
    attemptCount: "21",
    timer: { mtime: "2", mtimecmp: "2" },
    lines: [
      { route: "CLINT → MTIP", asserted: true },
      { route: "CLINT → MSIP", asserted: false },
    ],
  });
});
