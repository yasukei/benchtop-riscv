import { BusError } from "@benchtop-riscv/core";
import { describe, expect, it, vi } from "vitest";
import { Uart } from "./index.js";

const base = 0x1000_0000;
const rbrThrDll = 0;
const ierDlm = 1;
const iirFcr = 2;
const lcr = 3;
const mcr = 4;
const lsr = 5;
const msr = 6;
const scr = 7;

function setup(transmit = vi.fn<(byte: number) => void>()) {
  const setLevel = vi.fn<(asserted: boolean) => void>();
  const uart = new Uart(base, { setLevel }, transmit);
  return { uart, setLevel, transmit };
}

describe("ns16550a UART", () => {
  it("immediately sends each THR byte to the host sink", () => {
    const { uart, transmit, setLevel } = setup();
    uart.store(rbrThrDll, 1, 0x141);
    uart.store(rbrThrDll, 1, 0x00);
    expect(transmit.mock.calls).toEqual([[0x41], [0x00]]);
    expect(uart.load(lsr, 1)).toBe(0x60);
    expect(uart.load(iirFcr, 1)).toBe(0x01);
    expect(setLevel).toHaveBeenLastCalledWith(false);
  });

  it("sets LSR.DR while RBR can return input", () => {
    const { uart, setLevel } = setup();
    expect(uart.load(lsr, 1)).toBe(0x60);
    expect(uart.pushInput(Uint8Array.of(0x53, 0x00))).toBe(2);
    expect(uart.load(lsr, 1)).toBe(0x61);
    expect(uart.load(lsr, 1)).toBe(0x61);
    expect(uart.load(rbrThrDll, 1)).toBe(0x53);
    expect(uart.load(lsr, 1)).toBe(0x61);
    expect(uart.load(rbrThrDll, 1)).toBe(0x00);
    expect(uart.load(lsr, 1)).toBe(0x60);
    expect(uart.load(rbrThrDll, 1)).toBe(0x00);
    expect(setLevel).toHaveBeenLastCalledWith(false);
  });

  it("selects DLL and DLM with DLAB while preserving RBR, THR and IER behavior", () => {
    const { uart, transmit, setLevel } = setup();
    uart.store(ierDlm, 1, 0x01);
    uart.pushInput(Uint8Array.of(0x42));

    uart.store(lcr, 1, 0x83);
    uart.store(rbrThrDll, 1, 0x34);
    uart.store(ierDlm, 1, 0x12);
    expect(uart.load(lcr, 1)).toBe(0x83);
    expect(uart.load(rbrThrDll, 1)).toBe(0x34);
    expect(uart.load(ierDlm, 1)).toBe(0x12);
    expect(transmit).not.toHaveBeenCalled();
    expect(setLevel).toHaveBeenLastCalledWith(true);

    uart.store(lcr, 1, 0x03);
    expect(uart.load(ierDlm, 1)).toBe(0x01);
    expect(uart.load(rbrThrDll, 1)).toBe(0x42);
    uart.store(rbrThrDll, 1, 0x43);
    expect(transmit).toHaveBeenCalledWith(0x43);
  });

  it("prioritizes receive over THR empty and leaves receive pending until RBR is read", () => {
    const { uart, setLevel } = setup();
    uart.pushInput(Uint8Array.of(0x41));
    uart.store(ierDlm, 1, 0x03);
    expect(setLevel).toHaveBeenLastCalledWith(true);
    expect(uart.load(iirFcr, 1)).toBe(0x04);
    expect(uart.load(iirFcr, 1)).toBe(0x04);

    expect(uart.load(rbrThrDll, 1)).toBe(0x41);
    expect(setLevel).toHaveBeenLastCalledWith(true);
    expect(uart.load(iirFcr, 1)).toBe(0x02);
    expect(setLevel).toHaveBeenLastCalledWith(false);
    expect(uart.load(iirFcr, 1)).toBe(0x01);
  });

  it("raises receive for one byte at the Linux FIFO trigger and gates it with ERBFI", () => {
    const { uart, setLevel } = setup();
    uart.store(iirFcr, 1, 0x81);
    expect(uart.load(iirFcr, 1)).toBe(0xc1);
    uart.store(ierDlm, 1, 0x01);
    expect(setLevel).toHaveBeenLastCalledWith(false);

    uart.pushInput(Uint8Array.of(0x41));
    expect(setLevel).toHaveBeenLastCalledWith(true);
    expect(uart.load(iirFcr, 1)).toBe(0xc4);
    uart.store(ierDlm, 1, 0x00);
    expect(setLevel).toHaveBeenLastCalledWith(false);
    expect(uart.load(iirFcr, 1)).toBe(0xc1);

    uart.store(ierDlm, 1, 0x01);
    expect(setLevel).toHaveBeenLastCalledWith(true);
    expect(uart.load(rbrThrDll, 1)).toBe(0x41);
    expect(setLevel).toHaveBeenLastCalledWith(false);
  });

  it("re-arms acknowledged THR empty on an ETBEI rising edge", () => {
    const { uart, setLevel } = setup();
    uart.store(ierDlm, 1, 0x02);
    expect(setLevel).toHaveBeenLastCalledWith(true);
    expect(uart.load(lsr, 1)).toBe(0x60);
    expect(uart.load(iirFcr, 1)).toBe(0x02);
    expect(setLevel).toHaveBeenLastCalledWith(false);

    uart.store(ierDlm, 1, 0x02);
    expect(uart.load(iirFcr, 1)).toBe(0x01);
    uart.store(ierDlm, 1, 0x00);
    uart.store(ierDlm, 1, 0x02);
    expect(setLevel).toHaveBeenLastCalledWith(true);
    expect(uart.load(iirFcr, 1)).toBe(0x02);
  });

  it("clears THR empty on a THR write and raises it again when the sink returns", () => {
    const { uart, setLevel, transmit } = setup();
    uart.store(ierDlm, 1, 0x02);
    expect(setLevel).toHaveBeenLastCalledWith(true);
    transmit.mockImplementation(() => {
      expect(setLevel).toHaveBeenLastCalledWith(false);
      expect(uart.load(iirFcr, 1)).toBe(0x01);
      expect(uart.load(lsr, 1)).toBe(0x00);
    });

    uart.store(rbrThrDll, 1, 0x41);
    expect(setLevel).toHaveBeenLastCalledWith(true);
    expect(uart.load(lsr, 1)).toBe(0x60);
    expect(uart.load(iirFcr, 1)).toBe(0x02);
    expect(setLevel).toHaveBeenLastCalledWith(false);
  });

  it("drops excess input, preserves FIFO order and reuses freed space", () => {
    const { uart } = setup();
    const first = Uint8Array.from({ length: 16 }, (_, index) => index + 1);
    expect(uart.pushInput(first)).toBe(16);
    expect(uart.pushInput(Uint8Array.of(99))).toBe(0);
    expect(uart.load(rbrThrDll, 1)).toBe(1);
    expect(uart.load(rbrThrDll, 1)).toBe(2);
    expect(uart.pushInput(Uint8Array.of(17, 18, 99))).toBe(2);
    for (let byte = 3; byte <= 18; byte++) expect(uart.load(rbrThrDll, 1)).toBe(byte);
    expect(uart.load(lsr, 1)).toBe(0x60);
  });

  it("reports FCR FIFO enable in IIR and clears RX on the FCR receive reset bit", () => {
    const { uart, setLevel } = setup();
    uart.store(ierDlm, 1, 0x01);
    uart.store(iirFcr, 1, 0x01);
    uart.pushInput(Uint8Array.of(0x41));
    expect(uart.load(iirFcr, 1)).toBe(0xc4);

    uart.store(iirFcr, 1, 0x03);
    expect(uart.load(iirFcr, 1)).toBe(0xc1);
    expect(uart.load(lsr, 1)).toBe(0x60);
    expect(setLevel).toHaveBeenLastCalledWith(false);

    uart.store(iirFcr, 1, 0x00);
    expect(uart.load(iirFcr, 1)).toBe(0x01);
  });

  it("resets registers, divisor, FIFO and interrupt output", () => {
    const { uart, setLevel } = setup();
    uart.store(ierDlm, 1, 0xff);
    expect(uart.load(ierDlm, 1)).toBe(0x0f);
    uart.store(iirFcr, 1, 0x81);
    uart.store(lcr, 1, 0x83);
    uart.store(mcr, 1, 0xff);
    uart.store(scr, 1, 0xf0);
    uart.store(rbrThrDll, 1, 0x34);
    uart.store(ierDlm, 1, 0x12);
    uart.store(lsr, 1, 0xff);
    uart.store(msr, 1, 0xff);
    uart.pushInput(Uint8Array.of(0x42));
    expect(uart.load(mcr, 1)).toBe(0x1f);
    expect(uart.load(scr, 1)).toBe(0xf0);
    expect(uart.load(lsr, 1)).toBe(0x61);
    expect(uart.load(msr, 1)).toBe(0);
    expect(setLevel).toHaveBeenLastCalledWith(true);

    uart.reset();
    expect(setLevel).toHaveBeenLastCalledWith(false);
    expect(Array.from({ length: uart.size }, (_, offset) => uart.load(offset, 1))).toEqual([
      0x00, 0x00, 0x01, 0x00, 0x00, 0x60, 0x00, 0x00,
    ]);
    uart.store(lcr, 1, 0x80);
    expect(uart.load(rbrThrDll, 1)).toBe(0x00);
    expect(uart.load(ierDlm, 1)).toBe(0x00);
  });

  it("rejects halfword and word accesses without touching the registers", () => {
    const { uart, transmit } = setup();
    uart.pushInput(Uint8Array.of(0x42));
    expect(() => uart.load(rbrThrDll, 2)).toThrow(BusError);
    expect(() => uart.load(rbrThrDll, 4)).toThrow(BusError);
    expect(() => uart.store(rbrThrDll, 2, 0xffff)).toThrow(BusError);
    expect(() => uart.store(rbrThrDll, 4, 0xffff_ffff)).toThrow(BusError);
    expect(uart.load(rbrThrDll, 1)).toBe(0x42);
    expect(transmit).not.toHaveBeenCalled();
  });
});
