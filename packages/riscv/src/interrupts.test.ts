import { MachineInterrupt, SupervisorInterrupt } from "@benchtop-riscv/core";
import type { AccessSize, BusAccessKind } from "@benchtop-riscv/core";
import { describe, expect, it, vi } from "vitest";
import { encodeI, encodeS } from "./encoding.test-support.js";
import { Hart } from "./hart.js";
import { FakeBus, program, readTrapState } from "./hart.test-support.js";

const { MSIP, MTIP, MEIP } = MachineInterrupt;
const mtvec = 0x1100;
const enableAll = 0x888;
const ecall = 0x00000073;
const mret = 0x30200073;
const wfi = 0x10500073;
const increment = encodeI(0x13, 0, 10, 10, 1);
const csr = (address: number, op: number, rd: number, source: number) =>
  encodeI(0x73, op, rd, source, address);
const writeCsr = (address: number, source: number) => csr(address, 1, 0, source);
const readCsr = (address: number, rd: number) => csr(address, 2, rd, 0);
const setMtvec = writeCsr(0x305, 1);
const setMie = writeCsr(0x304, 2);
const setMstatus = csr(0x300, 5, 0, 8);

function interruptProgram(words: readonly number[], mode = 0, enable = enableAll) {
  const { hart, bus } = program([setMtvec, setMie, ...words], false);
  const source = hart.connectInterruptSource(vi.fn());
  hart.x[1] = mtvec | mode;
  hart.x[2] = enable;
  return { hart, bus, source };
}

describe("machine interrupts", () => {
  it.each([
    [[MEIP, MSIP, MTIP], MEIP, 0],
    [[MEIP, MSIP, MTIP], MEIP, 1],
    [[MSIP, MTIP], MSIP, 1],
    [[MTIP], MTIP, 1],
  ] as const)("takes pending lines %j as cause %i in mtvec mode %i", (lines, cause, mode) => {
    const { hart, bus, source } = interruptProgram([setMstatus, increment], mode);
    for (const line of lines) source.setPending(line, true);
    expect(hart.run(4)).toEqual({ kind: "budget" });
    expect(source.getAttemptCount()).toBe(4n);
    expect(hart.instret).toBe(3);
    expect(hart.x[10]).toBe(0);
    expect(bus.loads).toHaveLength(3);
    expect(hart.pc).toBe(mtvec + mode * 4 * cause);
    bus.view.setUint32(hart.pc - bus.base, readCsr(0xb00, 11), true);
    hart.step();
    expect(hart.x[11]).toBe(4);
    expect(readTrapState(hart, bus)).toEqual({
      mepc: bus.base + 12,
      mcause: 0x8000_0000 + cause,
      mtval: 0,
      mstatus: 0x1880,
    });
  });

  it("masks interrupts in M-mode until MIE is set and skips disabled lines", () => {
    const { hart, bus, source } = interruptProgram(
      [increment, setMstatus, increment],
      0,
      1 << MTIP,
    );
    source.setPending(MEIP, true);
    source.setPending(MTIP, true);
    hart.run(4);
    expect(hart.pc).toBe(bus.base + 16);
    expect(hart.x[10]).toBe(1);
    hart.step();
    expect(hart.pc).toBe(mtvec);
    expect(hart.x[10]).toBe(1);
    expect(readTrapState(hart, bus)).toMatchObject({ mcause: 0x8000_0000 + MTIP });
  });

  it("refreshes the interrupt check when mie is written with MIE already set", () => {
    const { hart, bus } = program([setMtvec, setMstatus, increment, setMie, increment]);
    const source = hart.connectInterruptSource(vi.fn());
    hart.x[1] = mtvec;
    hart.x[2] = 1 << MSIP;
    source.setPending(MSIP, true);
    hart.run(5);
    expect(hart.pc).toBe(mtvec);
    expect(hart.x[10]).toBe(1);
    expect(readTrapState(hart, bus)).toMatchObject({ mepc: bus.base + 16 });
  });

  it("takes an interrupt in U-mode with MIE clear and returns to the interrupted instruction", () => {
    const { hart, bus, source } = interruptProgram([writeCsr(0x341, 3), mret, increment]);
    const userPc = bus.base + 16;
    hart.x[3] = userPc;
    source.setPending(MSIP, true);
    hart.run(4);
    expect(hart.pc).toBe(userPc);
    hart.step();
    expect(hart.pc).toBe(mtvec);
    expect(hart.x[10]).toBe(0);
    expect(readTrapState(hart, bus)).toEqual({
      mepc: userPc,
      mcause: 0x8000_0000 + MSIP,
      mtval: 0,
      mstatus: 0,
    });

    source.setPending(MSIP, false);
    bus.view.setUint32(mtvec - bus.base, mret, true);
    hart.pc = mtvec;
    hart.step();
    expect(hart.pc).toBe(userPc);
    hart.step();
    expect(hart.x[10]).toBe(1);
  });

  it("sends a synchronous trap to BASE in vectored mode", () => {
    const { hart, bus, source } = interruptProgram([ecall], 1);
    hart.run(3);
    expect(hart.pc).toBe(mtvec);
    expect(hart.instret).toBe(2);
    expect(source.getAttemptCount()).toBe(3n);
    expect(readTrapState(hart, bus)).toMatchObject({ mcause: 11, mepc: bus.base + 8 });
  });

  it.each([1, 2, 3, 5, 6, 7])(
    "preserves machine pending bits on mip writes with CSR funct3=%i",
    (op) => {
      const sourceReg = op >= 5 ? 8 : 1;
      const { hart, bus } = program([csr(0x344, op, 2, sourceReg), readCsr(0x344, 3)]);
      const source = hart.connectInterruptSource(vi.fn());
      hart.x[1] = enableAll;
      if (op === 3 || op === 7) source.setPending(MSIP, true);
      source.setPending(MTIP, true);
      source.setPending(MEIP, true);
      const pending = op === 3 || op === 7 ? enableAll : enableAll & ~(1 << MSIP);
      hart.run(2);
      expect(hart.pc).toBe(bus.base + 8);
      expect(hart.x[2]).toBe(pending);
      expect(hart.x[3]).toBe(pending);
    },
  );
});

describe("WFI", () => {
  it("retires without waiting when an enabled line is already pending", () => {
    const { hart, source } = interruptProgram([wfi, increment]);
    source.setPending(MTIP, true);
    expect(hart.run(4)).toEqual({ kind: "budget" });
    expect(hart.waiting).toBe(false);
    expect(hart.instret).toBe(4);
    expect(hart.x[10]).toBe(1);
  });

  it("traps from the next PC on the deadline attempt and clears the wait", () => {
    const { hart, bus } = interruptProgram([setMstatus, wfi, increment]);
    const timer = hart.connectInterruptSource(() => {
      expect(hart.nextDeadline).toBe(60n);
      timer.setPending(MTIP, true);
    });
    const later = hart.connectInterruptSource(vi.fn());
    expect(hart.waiting).toBe(false);
    expect(hart.nextDeadline).toBeUndefined();
    later.setDeadline(60n);
    timer.setDeadline(10n);
    hart.run(4);
    expect(hart.waiting).toBe(true);
    expect(hart.nextDeadline).toBe(10n);

    hart.run(6);
    expect(timer.getAttemptCount()).toBe(10n);
    expect(hart.waiting).toBe(true);
    expect(hart.pc).toBe(bus.base + 16);
    expect(bus.loads).toHaveLength(4);
    expect(hart.instret).toBe(4);
    expect(hart.step()).toEqual({ kind: "budget" });
    expect(timer.getAttemptCount()).toBe(11n);
    expect(hart.waiting).toBe(false);
    expect(hart.nextDeadline).toBe(60n);
    expect(hart.pc).toBe(mtvec);
    expect(hart.instret).toBe(4);
    expect(readTrapState(hart, bus)).toMatchObject({
      mepc: bus.base + 16,
      mcause: 0x8000_0000 + MTIP,
    });

    hart.reset(bus.base);
    expect(hart.nextDeadline).toBeUndefined();
    expect(hart.waiting).toBe(false);
  });

  it.each([8n, 20n, undefined])("matches stepping with deadline %s", (deadline) => {
    const waitingHart = () => {
      const { hart, bus } = program([
        setMie,
        writeCsr(0xb80, 3),
        writeCsr(0xb00, 4),
        wfi,
        ...Array<number>(8).fill(increment),
      ]);
      const source = hart.connectInterruptSource(() => source.setPending(MTIP, true));
      const clock = { readTime: () => source.getAttemptCount() / 2n };
      hart.connectTimeSource(clock);
      hart.x[2] = 1 << MTIP;
      hart.x[3] = -1;
      hart.x[4] = -6;
      hart.run(4);
      expect(hart.waiting).toBe(true);
      source.setDeadline(deadline);
      return { hart, bus, source, clock };
    };
    const whole = waitingHart();
    const single = waitingHart();
    const budget = 8;
    const stop = whole.hart.run(budget);
    for (let attempt = 0; attempt < budget; attempt++) expect(single.hart.step()).toEqual(stop);

    const woke = deadline === 8n;
    expect(stop).toEqual({ kind: "budget" });
    expect(whole.hart.waiting).toBe(!woke);
    expect(whole.hart.pc).toBe(whole.bus.base + (woke ? 32 : 16));
    expect(whole.hart.x[10]).toBe(woke ? 4 : 0);
    expect(whole.hart.instret).toBe(woke ? 8 : 4);
    expect(single.hart.waiting).toBe(whole.hart.waiting);
    expect(single.hart.pc).toBe(whole.hart.pc);
    expect(single.hart.x).toEqual(whole.hart.x);
    expect(single.hart.instret).toBe(whole.hart.instret);
    expect(single.hart["csrs"]).toEqual(whole.hart["csrs"]);
    for (const { hart, source, clock } of [whole, single]) {
      expect(source.getAttemptCount()).toBe(12n);
      expect(clock.readTime()).toBe(6n);
      expect(hart["csrs"].read(0xc01, clock)).toBe(6);
      expect(hart["csrs"].read(0xb00)).toBe(3);
      expect(hart["csrs"].read(0xb80)).toBe(0);
      expect(hart["csrs"].read(0xb02)).toBe(hart.instret);
    }
  });

  it("wakes on the next attempt even when the asserted line is delegated away", () => {
    const { SEIP } = SupervisorInterrupt;
    const { hart, source } = interruptProgram(
      [writeCsr(0x303, 2), setMstatus, wfi, increment],
      0,
      1 << SEIP,
    );
    hart.run(5);
    source.setPending(MTIP, true); // Disabled locally.
    hart.run(20);
    expect(hart.waiting).toBe(true);
    expect(hart.instret).toBe(5);
    source.setPending(SEIP, true);
    hart.run(0);
    expect(hart.waiting).toBe(true);
    expect(hart.run(1)).toEqual({ kind: "budget" });
    expect(hart.waiting).toBe(false);
    expect(source.getAttemptCount()).toBe(26n);
    expect(hart.x[10]).toBe(1);
    expect(hart.instret).toBe(6);
  });

  it("skips across numeric clock epochs and keeps the full device deadline", () => {
    const { hart, bus } = interruptProgram([wfi, increment]);
    const deadline = 2n ** 53n + 5n;
    const callback = vi.fn(() => {
      expect(timer.getAttemptCount()).toBe(deadline);
      timer.setPending(MTIP, true);
    });
    const timer = hart.connectInterruptSource(callback);
    timer.setDeadline(deadline);
    expect(hart.nextDeadline).toBe(deadline);
    hart.run(3);
    // A synchronous test timeout cannot interrupt a regression to per-attempt work.
    const step = hart.step.bind(hart);
    let steps = 0;
    vi.spyOn(hart, "step").mockImplementation(() => {
      expect(++steps, "single steps while skipping across clock epochs").toBeLessThan(100);
      return step();
    });
    hart.run(Number.MAX_SAFE_INTEGER);
    expect(timer.getAttemptCount()).toBe(deadline - 3n);
    expect(hart.waiting).toBe(true);
    expect(hart["csrs"].read(0xb00)).toBe(2);
    expect(hart["csrs"].read(0xb80)).toBe(2 ** 21);
    expect(hart.nextDeadline).toBe(deadline);

    hart.run(4);
    expect(callback).toHaveBeenCalledOnce();
    expect(timer.getAttemptCount()).toBe(deadline + 1n);
    expect(hart.waiting).toBe(false);
    expect(hart.nextDeadline).toBeUndefined();
    expect(hart.pc).toBe(bus.base + 16);
    expect(hart.x[10]).toBe(1);
  });

  it("clears an active wait on reset", () => {
    const { hart, bus, source } = interruptProgram([wfi, increment]);
    source.setDeadline(10n);
    hart.run(3);
    expect(hart.waiting).toBe(true);
    hart.reset(bus.base);
    expect(hart.waiting).toBe(false);
    expect(hart.nextDeadline).toBeUndefined();
    expect(source.getAttemptCount()).toBe(0n);
    hart.step();
    expect(hart.pc).toBe(bus.base + 4);
  });
});

describe("device attempt clock and deadlines", () => {
  it("counts every budget unit independently of writes to mcycle", () => {
    const { hart, bus } = program([writeCsr(0xb00, 1), ecall]);
    const source = hart.connectInterruptSource(vi.fn());
    hart.x[1] = 1234;
    expect(source.getAttemptCount()).toBe(0n);
    hart.run(0);
    expect(source.getAttemptCount()).toBe(0n);
    hart.step();
    expect(source.getAttemptCount()).toBe(1n);
    hart.run(1);
    expect(source.getAttemptCount()).toBe(2n);
    expect(hart.instret).toBe(1);
    expect(readTrapState(hart, bus)).toMatchObject({ mcause: 11 });
  });

  it.each([5n, 7n])("moves a deadline to attempt %s from MMIO during run", (deadline) => {
    class DeadlineBus extends FakeBus {
      onStore: () => void = () => {};

      override store(address: number, size: AccessSize, value: number, kind?: BusAccessKind): void {
        super.store(address, size, value, kind);
        if (kind === undefined) this.onStore();
      }
    }

    const bus = new DeadlineBus();
    const hart = new Hart(bus);
    const callbacks: bigint[] = [];
    const source = hart.connectInterruptSource(() => {
      callbacks.push(source.getAttemptCount());
      source.setPending(MTIP, true);
    });
    const store = encodeS(2, 3, 0, 0);
    const words = [setMtvec, setMie, setMstatus, store, increment, increment, increment, increment];
    words.forEach((word, index) => bus.view.setUint32(index * 4, word, true));
    hart.reset(bus.base);
    hart.x[1] = mtvec;
    hart.x[2] = 1 << MTIP;
    hart.x[3] = bus.base + 192;
    bus.onStore = () => {
      expect(source.getAttemptCount()).toBe(3n);
      source.setDeadline(deadline);
    };
    source.setDeadline(6n);

    const attempt = Number(deadline);
    expect(hart.run(attempt + 1)).toEqual({ kind: "budget" });
    expect(callbacks).toEqual([deadline]);
    expect(source.getAttemptCount()).toBe(deadline + 1n);
    expect(hart.instret).toBe(attempt);
    expect(hart.x[10]).toBe(attempt - 4);
    expect(hart.pc).toBe(mtvec);
    expect(readTrapState(hart, bus)).toMatchObject({
      mepc: bus.base + 4 * attempt,
      mcause: 0x8000_0000 + MTIP,
    });
    expect(callbacks).toEqual([deadline]);
  });

  it("processes both due sources before checking their combined pending lines", () => {
    const { hart, bus } = interruptProgram([setMstatus, readCsr(0x344, 10)], 1);
    const first = hart.connectInterruptSource(() => first.setPending(MSIP, true));
    const second = hart.connectInterruptSource(() => second.setPending(MEIP, true));
    first.setDeadline(3n);
    second.setDeadline(3n);
    hart.run(4);
    expect(hart.pc).toBe(mtvec + 4 * MEIP);
    first.setPending(MEIP, false);
    second.setPending(MSIP, false);
    hart.pc = bus.base + 12;
    hart.step();
    expect(hart.x[10]).toBe((1 << MSIP) | (1 << MEIP));
  });

  it("cancels deadlines explicitly and clears source state on reset", () => {
    const { hart, bus } = program([readCsr(0x344, 2), readCsr(0x344, 2)]);
    const callback = vi.fn();
    const source = hart.connectInterruptSource(callback);
    source.setPending(MEIP, true);
    source.setDeadline(0n);
    source.setDeadline(undefined);
    hart.step();
    expect(hart.x[2]).toBe(1 << MEIP);
    expect(callback).not.toHaveBeenCalled();

    source.setDeadline(1n);
    hart.reset(bus.base);
    expect(source.getAttemptCount()).toBe(0n);
    hart.run(2);
    expect(hart.x[2]).toBe(0);
    expect(callback).not.toHaveBeenCalled();
    source.setDeadline(2n);
    hart.step();
    expect(callback).toHaveBeenCalledOnce();
  });

  it("preserves exact deadlines and counts across the numeric offset boundary", () => {
    const { hart } = program([increment, increment, increment, increment]);
    const callbacks: bigint[] = [];
    const source = hart.connectInterruptSource(() => {
      callbacks.push(source.getAttemptCount());
      source.setDeadline(source.getAttemptCount() + 1n);
    });
    const boundary = 2 ** 52;
    // Start near the boundary without executing quadrillions of attempts.
    hart["attemptOffset"] = boundary - 1;
    source.setDeadline(BigInt(boundary) + 1n);
    hart.run(4);
    expect(source.getAttemptCount()).toBe(BigInt(boundary) + 3n);
    expect(callbacks).toEqual([BigInt(boundary) + 1n, BigInt(boundary) + 2n]);
  });
});
