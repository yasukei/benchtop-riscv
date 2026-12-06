import {
  allObservationMask,
  ObservationKind,
  ObservedDevice,
  plicSourceLine,
  SupervisorInterrupt,
} from "@benchtop-riscv/core";
import { createVirtBoard } from "@benchtop-riscv/machine";
import { expect, it } from "vitest";
import { bootImages } from "../../packages/machine/src/virt-board.test-support.js";
import { encodeI, encodeS } from "../../packages/riscv/src/encoding.test-support.js";
import { DeviceInspector } from "../../packages/web/src/observation/device-inspector.js";
import { ObservationRecorder } from "../../packages/web/src/observation/recorder.js";

const { InterruptLine, MmioAccess, TrapEntry } = ObservationKind;
const { Plic, Uart } = ObservedDevice;
const { SEIP } = SupervisorInterrupt;
const ramBase = 0x8000_0000;
const sourceId = 10;
const claimOffset = 0x201004;
const loop = 0x0000_006f; // jal x0, 0

it("records one UART byte through the PLIC and an S-mode handler in causal order", () => {
  const recorder = new ObservationRecorder(undefined, allObservationMask);
  const board = createVirtBoard({ ramSize: 8 * 1024 * 1024, observer: recorder.observer });
  const writeCsr = (address: number, rs: number) => encodeI(0x73, 1, 0, rs, address);
  const setup = [
    encodeS(2, 1, 2, 4 * sourceId), // PLIC priority
    encodeS(2, 3, 4, 0), // Source enable for S-mode
    encodeS(0, 5, 2, 1), // UART IER
    writeCsr(0x105, 6), // stvec
    writeCsr(0x303, 7), // mideleg
    writeCsr(0x304, 7), // mie
    writeCsr(0x300, 8), // mstatus
    writeCsr(0x341, 9), // mepc
    0x3020_0073, // mret
  ];
  const handler = [
    encodeI(0x03, 2, 13, 12, 0), // Claim.
    encodeI(0x03, 4, 14, 5, 0), // Read RBR, releasing the UART line.
    encodeS(2, 12, 13, 0), // Complete.
    0x1020_0073, // sret
  ];
  const handlerWord = 16;
  const words = Array<number>(handlerWord).fill(loop);
  words.splice(0, setup.length, ...setup);
  board.load(bootImages([...words, ...handler]));
  board.hart.x.set(
    [
      0x0c00_0000,
      1,
      0x0c00_2080,
      1 << sourceId,
      0x1000_0000,
      ramBase + 4 * handlerWord,
      1 << SEIP,
      (1 << 11) | (1 << 1),
      ramBase + 4 * setup.length,
    ],
    1,
  );
  board.hart.x[12] = 0x0c00_0000 + claimOffset;
  board.run(setup.length);
  recorder.clear();
  const inspector = new DeviceInspector();
  inspector.accept(recorder.drain(1), allObservationMask, undefined, board.inspectDevices());

  const attempt = BigInt(setup.length);
  expect(board.pushInput(Uint8Array.of(0xa5))).toBe(1);
  expect(board.inspectDevices()).toMatchObject({
    attemptCount: attempt,
    plic: { seip: true, claimedSources: [] },
    uart: { asserted: true, receivePending: true },
  });
  board.run(2); // Interrupt entry and the claim instruction.
  expect(board.inspectDevices()).toMatchObject({
    attemptCount: attempt + 2n,
    plic: { seip: false, claimedSources: [sourceId] },
    uart: { asserted: true, receivePending: true },
  });
  board.run(2); // RBR read and completion.
  expect(board.hart.x[14]).toBe(0xa5);
  expect(board.inspectDevices()).toMatchObject({
    attemptCount: attempt + 4n,
    plic: { seip: false, claimedSources: [] },
    uart: { asserted: false, receivePending: false },
  });
  const batch = recorder.drain(1);
  expect(batch.entries).toMatchObject([
    {
      kind: InterruptLine,
      sequence: 0n,
      attempt,
      device: Uart,
      line: plicSourceLine,
      source: sourceId,
      asserted: true,
    },
    { kind: InterruptLine, sequence: 1n, attempt, device: Plic, line: SEIP, asserted: true },
    {
      kind: TrapEntry,
      sequence: 2n,
      attempt,
      interrupt: true,
      cause: SEIP,
      previousPrivilege: 1,
      privilege: 1,
    },
    {
      kind: MmioAccess,
      sequence: 3n,
      attempt: attempt + 1n,
      device: Plic,
      offset: claimOffset,
      size: 4,
      value: sourceId,
      write: false,
    },
    {
      kind: InterruptLine,
      sequence: 4n,
      attempt: attempt + 1n,
      device: Plic,
      line: SEIP,
      asserted: false,
    },
    {
      kind: MmioAccess,
      sequence: 5n,
      attempt: attempt + 2n,
      device: Uart,
      offset: 0,
      size: 1,
      value: 0xa5,
      write: false,
    },
    {
      kind: InterruptLine,
      sequence: 6n,
      attempt: attempt + 2n,
      device: Uart,
      line: plicSourceLine,
      source: sourceId,
      asserted: false,
    },
    {
      kind: MmioAccess,
      sequence: 7n,
      attempt: attempt + 3n,
      device: Plic,
      offset: claimOffset,
      size: 4,
      value: sourceId,
      write: true,
    },
  ]);
  inspector.accept(batch, allObservationMask, undefined, board.inspectDevices());
  expect(inspector.view(allObservationMask)?.receive).toMatchObject({
    complete: true,
    steps: [
      { stage: "rise" },
      { stage: "route" },
      { stage: "trap" },
      { stage: "claim" },
      { stage: "read", byte: "0xa5" },
      { stage: "complete" },
    ],
  });

  board.reset();
  expect(board.inspectDevices()).toMatchObject({
    attemptCount: 0n,
    clint: { mtime: 0n, mtip: false },
    plic: { seip: false, claimedSources: [] },
    uart: { asserted: false, ier: 0, receivePending: false },
  });
});
