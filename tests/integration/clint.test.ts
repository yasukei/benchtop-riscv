import { expect, it, vi } from "vitest";
import { MachineInterrupt } from "@benchtop-riscv/core";
import { Clint, PhysicalBus, Ram } from "@benchtop-riscv/devices";
import type { ElfFile } from "@benchtop-riscv/elf";
import { createTestBoard } from "@benchtop-riscv/machine";
import { Hart } from "@benchtop-riscv/riscv";
import {
  encodeB,
  encodeI,
  encodeJ,
  encodeS,
  encodeU,
} from "../../packages/riscv/src/encoding.test-support.js";

const ramBase = 0x8000_0000;
const clintBase = 0x0200_0000;
const lw = (rd: number, rs1: number, offset: number) => encodeI(0x03, 2, rd, rs1, offset);
const sw = (rs2: number, rs1: number, offset: number) => encodeS(2, rs1, rs2, offset);
const addi = (rd: number, rs1: number, imm: number) => encodeI(0x13, 0, rd, rs1, imm);
const csr = (address: number, funct3: number, rd: number, source: number) =>
  encodeI(0x73, funct3, rd, source, address);
const mret = 0x30200073;

function interruptGuest(): ElfFile {
  const words = [
    encodeU(0x37, 1, clintBase),
    encodeU(0x37, 2, clintBase + 0x4000),
    addi(3, 0, 3),
    sw(3, 2, 0), // mtimecmp = 3
    sw(0, 2, 4),
    encodeU(0x17, 4, 0),
    addi(4, 4, 0x40 - 5 * 4 + 1), // mtvec points at RAM + 0x40 in vectored mode.
    csr(0x305, 1, 0, 4),
    addi(5, 0, (1 << 3) | (1 << 7)),
    csr(0x304, 1, 0, 5), // Enable software and timer interrupts.
    csr(0x300, 6, 0, 8), // Set MIE.
    encodeB(0, 10, 0, 0), // Wait for the timer handler to record the tick.
    addi(6, 0, 1),
    sw(6, 1, 0), // Raise MSIP.
    addi(7, 7, 1), // Reached on return from the software interrupt.
    encodeU(0x37, 8, clintBase + 0xc000),
    lw(15, 8, -8), // Spin with a memory-mapped mtime read.
    encodeJ(0, -4),
    addi(0, 0, 0), // Pad to the machine software vector at 0x4c.
    csr(0x342, 2, 11, 0),
    sw(0, 1, 0),
    mret,
    addi(0, 0, 0), // Pad to the machine timer vector at 0x5c.
    csr(0xc01, 2, 10, 0), // Observe time on the first handler instruction.
    csr(0xb00, 2, 13, 0), // Observe the attempt count one instruction later.
    csr(0x342, 2, 12, 0),
    addi(14, 0, -1),
    sw(14, 2, 4), // Move mtimecmp into the future to clear MTIP.
    mret,
  ];
  const bytes = new Uint8Array(words.length * 4);
  const view = new DataView(bytes.buffer);
  words.forEach((word, index) => view.setUint32(index * 4, word, true));
  return {
    entry: ramBase,
    flags: 0,
    segments: [
      { paddr: ramBase, vaddr: ramBase, fileBytes: bytes, memSize: bytes.length, flags: 5 },
    ],
    symbols: [],
  };
}

it("takes and returns from both CLINT interrupts on the same attempts across run budgets", () => {
  const elf = interruptGuest();
  const attempts = 10_020;
  const whole = createTestBoard({ ramSize: 512 });
  const single = createTestBoard({ ramSize: 512 });
  whole.load(elf);
  single.load(elf);
  expect(whole.run(attempts)).toEqual({ kind: "budget" });
  for (let attempt = 0; attempt < attempts; attempt++) single.run(1);

  expect(whole.hart.x[10]).toBe(3);
  expect(whole.hart.x[13]).toBe(32); // Interrupt entry was attempt 30, at exactly mtimecmp.
  expect(whole.hart.x[12]! >>> 0).toBe(0x8000_0007);
  expect(whole.hart.x[11]! >>> 0).toBe(0x8000_0003);
  expect(whole.hart.x[7]).toBe(1);
  expect(whole.hart.instret).toBe(attempts - 2);
  expect(whole.hart.pc).toBe(ramBase + 16 * 4);
  expect(whole.hart.x[15]).toBe(1001);
  expect(single.hart.x).toEqual(whole.hart.x);
  expect(single.hart.pc).toBe(whole.hart.pc);
  expect(single.hart.instret).toBe(whole.hart.instret);

  // Observe mtime at the boundary reached by both runs, before consuming another attempt.
  for (const board of [whole, single]) {
    expect(board.run(1)).toEqual({ kind: "budget" });
    expect(board.hart.x[15]).toBe(1002);
  }
});

it("wakes from WFI on a real CLINT deadline ten billion attempts ahead", () => {
  const bus = new PhysicalBus();
  const ram = new Ram(ramBase, 64);
  const hart = new Hart(bus, ram);
  const timer = hart.connectInterruptSource(() => clint.updateTimerInterrupt());
  const clint = new Clint(clintBase, 10n, timer);
  bus.map(ram.base, ram);
  bus.map(clint.base, clint);
  hart.reset(ram.base);
  clint.reset();
  hart.connectTimeSource(clint);

  const words = [
    csr(0x305, 1, 0, 1), // mtvec
    csr(0x304, 1, 0, 2), // mie
    csr(0x300, 6, 0, 8), // Set MIE.
    0x10500073, // wfi
    addi(10, 10, 1),
    csr(0x341, 2, 11, 0), // Read mepc in the timer handler.
    csr(0x342, 2, 12, 0), // Read mcause.
  ];
  words.forEach((word, index) => ram.store(index * 4, 4, word));
  const handler = ram.base + 20;
  hart.x[1] = handler;
  hart.x[2] = 1 << MachineInterrupt.MTIP;
  hart.run(4);
  expect(hart.waiting).toBe(true);
  expect(hart.pc).toBe(ram.base + 16);

  bus.store(clintBase + 0xbff8, 4, 0); // Anchor mtime at the start of the wait.
  bus.store(clintBase + 0x4000, 4, 1_000_000_000);
  bus.store(clintBase + 0x4004, 4, 0);
  const deadline = 10_000_000_004n;
  expect(hart.nextDeadline).toBe(deadline);

  // Fail promptly if run falls back to calling step for every waiting attempt.
  const step = hart.step.bind(hart);
  let steps = 0;
  vi.spyOn(hart, "step").mockImplementation(() => {
    expect(++steps, "single steps while skipping to the CLINT deadline").toBeLessThan(100);
    return step();
  });
  expect(hart.run(10_000_000_001)).toEqual({ kind: "budget" });
  expect(timer.getAttemptCount()).toBe(deadline + 1n);
  expect(clint.readTime()).toBe(1_000_000_000n);
  expect(hart.waiting).toBe(false);
  expect(hart.pc).toBe(handler);
  expect(hart.instret).toBe(4);
  expect(hart.x[10]).toBe(0);
  hart.run(2);
  expect(hart.x[11]! >>> 0).toBe(ram.base + 16);
  expect(hart.x[12]! >>> 0).toBe(0x8000_0000 + MachineInterrupt.MTIP);
});
