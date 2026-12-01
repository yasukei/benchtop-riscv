import { expect, it } from "vitest";
import { MachineInterrupt } from "@benchtop-riscv/core";
import { PhysicalBus, Plic, Ram, Uart } from "@benchtop-riscv/devices";
import { Hart } from "@benchtop-riscv/riscv";
import { encodeI, encodeS } from "../../packages/riscv/src/encoding.test-support.js";

it("echoes a UART byte from a guest PLIC interrupt handler", () => {
  const bus = new PhysicalBus();
  const ram = new Ram(0x8000_0000, 256);
  bus.map(ram.base, ram);
  const hart = new Hart(bus, ram);
  hart.reset(ram.base);

  const plic = new Plic(
    0x0c00_0000,
    hart.connectInterruptSource(() => {}),
  );
  const sourceId = 10;
  const output: number[] = [];
  const uart = new Uart(0x1000_0000, plic.source(sourceId), (byte) => output.push(byte));
  bus.map(plic.base, plic);
  bus.map(uart.base, uart);
  bus.store(plic.base + 4 * sourceId, 4, 1);
  bus.store(plic.base + 0x002000, 4, 1 << sourceId);

  const trapOffset = 0x40;
  hart.x[1] = 1 << MachineInterrupt.MEIP;
  hart.x[2] = ram.base + trapOffset;
  hart.x[3] = uart.base;
  hart.x[4] = plic.base + 0x200004;
  hart.x[5] = 1; // IER.ERBFI
  hart.x[6] = 1 << 3; // mstatus.MIE
  hart.x[7] = 0x81; // FCR with the FIFO enabled and an eight-byte trigger.

  const setup = [
    encodeI(0x73, 1, 0, 2, 0x305), // csrw mtvec, x2
    encodeI(0x73, 1, 0, 1, 0x304), // csrw mie, x1
    encodeI(0x73, 1, 0, 6, 0x300), // csrw mstatus, x6
    encodeS(0, 3, 7, 2), // sb x7, FCR(x3)
    encodeS(0, 3, 5, 1), // sb x5, IER(x3)
  ];
  const resume = encodeI(0x13, 0, 13, 0, 1); // addi x13, x0, 1
  const handler = [
    encodeI(0x73, 2, 10, 0, 0x342), // csrr x10, mcause
    encodeI(0x03, 2, 11, 4, 0), // lw x11, claim(x4)
    encodeI(0x03, 4, 12, 3, 0), // lbu x12, RBR(x3)
    encodeS(0, 3, 12, 0), // sb x12, THR(x3)
    encodeS(2, 4, 11, 0), // sw x11, complete(x4)
    0x3020_0073, // mret
  ];
  [...setup, resume].forEach((instruction, index) => ram.store(index * 4, 4, instruction));
  handler.forEach((instruction, index) => ram.store(trapOffset + index * 4, 4, instruction));

  expect(hart.run(setup.length)).toEqual({ kind: "budget" });
  expect(uart.pushInput(Uint8Array.of(0xa5))).toBe(1);

  expect(hart.run(1 + handler.length + 1)).toEqual({ kind: "budget" });
  expect(hart.x[10]! >>> 0).toBe(0x8000_0000 + MachineInterrupt.MEIP);
  expect(hart.x[11]).toBe(sourceId);
  expect(output).toEqual([0xa5]);
  expect(hart.x[13]).toBe(1);
  expect(hart.instret).toBe(setup.length + handler.length + 1);
});
