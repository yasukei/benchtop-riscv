import { expect, it } from "vitest";
import { MachineInterrupt, SupervisorInterrupt } from "@benchtop-riscv/core";
import { createVirtBoard } from "@benchtop-riscv/machine";
import { bootImages } from "../../packages/machine/src/virt-board.test-support.js";
import { encodeI, encodeS, encodeU } from "../../packages/riscv/src/encoding.test-support.js";

const ramBase = 0x8000_0000;
const trapOffset = 0x100;
const probeOffset = 0x140;
const scratchOffset = 0x200;
const loadUpper = (rd: number, address: number) => encodeU(0x37, rd, address);
const add = (rd: number, rs: number, imm: number) => encodeI(0x13, 0, rd, rs, imm);
const readWord = (rd: number, rs: number, offset: number) => encodeI(0x03, 2, rd, rs, offset);
const readByte = (rd: number, rs: number, offset: number) => encodeI(0x03, 4, rd, rs, offset);
const writeCsr = (address: number, rs: number) => encodeI(0x73, 1, 0, rs, address);
const readCsr = (rd: number, address: number) => encodeI(0x73, 2, rd, 0, address);

const setup = [
  loadUpper(1, 0x1000_0000), // UART.
  loadUpper(2, 0x0c00_0000), // PLIC priorities.
  add(3, 0, 1),
  encodeS(2, 2, 3, 40), // Priority of source 10.
  loadUpper(5, 0x0c00_2000), // PLIC enables.
  add(4, 0, 1 << 10),
  encodeS(2, 5, 4, 0),
  encodeS(2, 5, 4, 0x80),
  loadUpper(6, ramBase),
  add(6, 6, trapOffset),
  writeCsr(0x305, 6),
  loadUpper(7, 0x1000),
  add(7, 7, -2048), // mie.MEIE.
  writeCsr(0x304, 7),
  add(8, 0, 1 << 3),
  writeCsr(0x300, 8), // mstatus.MIE.
  loadUpper(9, 0x0c20_0000), // PLIC M-mode claim/complete page.
  encodeS(0, 1, 3, 1), // Enable UART receive interrupts.
  add(13, 0, "O".charCodeAt(0)),
  encodeS(0, 1, 13, 0),
  add(13, 0, "K".charCodeAt(0)),
  encodeS(0, 1, 13, 0),
  encodeS(0, 1, 13, 7), // Dirty UART scratch.
  encodeS(2, 6, 13, scratchOffset - trapOffset), // Dirty RAM.
  loadUpper(15, 0x0200_0000), // CLINT msip.
  encodeS(2, 15, 3, 0),
  loadUpper(16, 0x0200_4000), // CLINT mtimecmp.
  encodeS(2, 16, 0, 0),
  encodeS(2, 16, 0, 4),
  loadUpper(17, 0x0200_c000), // CLINT mtime low is eight bytes below.
  add(18, 0, 25),
  encodeS(2, 17, 18, -8),
];

const handler = [
  readCsr(10, 0x342), // mcause.
  readCsr(13, 0x344), // mip before the claim clears the PLIC outputs.
  readWord(11, 9, 4),
  readByte(12, 1, 0),
  encodeS(0, 1, 12, 0),
  encodeS(2, 9, 11, 4),
  0x3020_0073, // mret.
];

const probe = [
  readCsr(13, 0x344),
  loadUpper(17, 0x0200_c000),
  readWord(18, 17, -8),
  loadUpper(15, 0x0200_0000),
  readWord(19, 15, 0),
  loadUpper(16, 0x0200_4000),
  readWord(20, 16, 0),
  readWord(21, 16, 4),
  loadUpper(1, 0x1000_0000),
  readByte(22, 1, 1),
  readByte(23, 1, 5),
  readByte(24, 1, 7),
  loadUpper(2, 0x0c00_0000),
  readWord(25, 2, 40),
  loadUpper(5, 0x0c00_2000),
  readWord(26, 5, 0),
  readWord(27, 5, 0x80),
  loadUpper(6, 0x0c00_1000),
  readWord(28, 6, 0),
];

function startGuest() {
  const words = [...setup, readWord(14, 17, -8)]; // Resume after mret by reading mtime.
  while (words.length < trapOffset / 4) words.push(0);
  words.push(...handler);
  while (words.length < probeOffset / 4) words.push(0);
  words.push(...probe);

  const images = bootImages(words);
  const output: number[] = [];
  const board = createVirtBoard({
    ramSize: 8 * 1024 * 1024,
    onTransmit: (byte) => output.push(byte),
  });
  board.load(images);
  expect(board.run(setup.length)).toEqual({ kind: "budget" });
  expect(String.fromCharCode(...output)).toBe("OK");
  expect(board.pushInput(Uint8Array.of("!".charCodeAt(0)))).toBe(1);
  return { board, images, output };
}

it("runs a bare-metal guest and preserves it across a rejected load with a UART IRQ pending", () => {
  const { board, images, output } = startGuest();
  const pc = board.hart.pc;
  const regs = [...board.hart.x];
  expect(() =>
    board.load({ ...images, initramfs: Uint8Array.of(7), bootargs: "invalid\0bootargs" }),
  ).toThrow("FDT strings cannot contain NUL");
  expect(board.hart.pc).toBe(pc);
  expect(board.hart.instret).toBe(setup.length);
  expect([...board.hart.x]).toEqual(regs);
  expect(board.readWord(ramBase + scratchOffset)).toBe("K".charCodeAt(0));

  expect(board.run(1 + handler.length + 1)).toEqual({ kind: "budget" });
  expect(board.hart.x[10]! >>> 0).toBe(0x8000_0000 + MachineInterrupt.MEIP);
  expect(board.hart.x[11]).toBe(10);
  expect(board.hart.x[13]).toBe(
    (1 << MachineInterrupt.MEIP) |
      (1 << SupervisorInterrupt.SEIP) |
      (1 << MachineInterrupt.MSIP) |
      (1 << MachineInterrupt.MTIP),
  );
  expect(board.hart.x[14]).toBe(25);
  expect(board.hart.pc).toBe(pc + 4);
  expect(String.fromCharCode(...output)).toBe("OK!");
});

it("resets the loaded guest, UART, both PLIC contexts and the CLINT together", () => {
  const { board, output } = startGuest();
  const dtb = board.hart.x[11];
  const info = board.hart.x[12];
  board.reset();
  expect(board.hart.pc).toBe(ramBase);
  expect(board.hart.instret).toBe(0);
  expect([...board.hart.x.slice(10, 13)]).toEqual([0, dtb, info]);
  expect(board.readWord(ramBase + scratchOffset)).toBe(0);

  board.hart.pc = ramBase + probeOffset;
  expect(board.run(probe.length)).toEqual({ kind: "budget" });
  expect([...board.hart.x.slice(18, 29)]).toEqual([0, 0, -1, -1, 0, 0x60, 0, 0, 0, 0, 0]);
  expect(board.hart.x[13]).toBe(0);
  expect(String.fromCharCode(...output)).toBe("OK");
});

it("rejects board lifecycle calls made inside the UART transmit callback", () => {
  const program = [loadUpper(1, 0x1000_0000), add(2, 0, 42), encodeS(0, 1, 2, 0)];
  const images = bootImages(program);
  let output: number | undefined;
  const board = createVirtBoard({
    ramSize: 8 * 1024 * 1024,
    onTransmit: (byte) => {
      const error = "Cannot load, reset or run the virt board inside its UART transmit callback";
      expect(() => board.load(bootImages())).toThrow(error);
      expect(() => board.reset()).toThrow(error);
      expect(() => board.run(1)).toThrow(error);
      expect(board.pushInput(Uint8Array.of(byte))).toBe(1);
      output = byte;
    },
  });

  board.load(images);
  expect(board.run(program.length)).toEqual({ kind: "budget" });
  expect(board.hart.pc).toBe(ramBase + program.length * 4);
  expect(board.hart.instret).toBe(program.length);
  expect(output).toBe(42);
  board.reset();
  expect(board.hart.pc).toBe(ramBase);
});
