import { MachineInterrupt, pcSampleInterval } from "@benchtop-riscv/core";
import { describe, expect, it, vi } from "vitest";
import { encodeI } from "./encoding.test-support.js";
import { FakeBus, program, snapshotCsrs } from "./hart.test-support.js";
import { Hart } from "./index.js";
import type { HartObserver, Privilege } from "./index.js";

const satp = 0x180;
const sscratch = 0x140;
const mstatus = 0x300;
const mie = 0x304;
const mtvec = 0x305;
const mepc = 0x341;
const mret = 0x30200073;
const sret = 0x10200073;
const wfi = 0x10500073;
const ecall = 0x00000073;
const increment = encodeI(0x13, 0, 10, 10, 1);
const writeCsr = (address: number, source = 1) => encodeI(0x73, 1, 0, source, address);

describe("hart observation", () => {
  it.each<{
    mode: Privilege;
    cause: number;
    target: Privilege;
  }>([
    { mode: 0, cause: 8, target: 1 },
    { mode: 1, cause: 9, target: 3 },
    { mode: 3, cause: 11, target: 3 },
  ])(
    "captures an ecall from privilege $mode before its handler runs",
    ({ mode, cause, target }) => {
      const bus = new FakeBus(0x1000, 0x6000);
      const hart = new Hart(bus, bus);
      hart.reset(bus.base);
      const put = (address: number, word: number) =>
        bus.view.setUint32(address - bus.base, word, true);
      const setCsr = (address: number, value: number) => {
        put(bus.base, writeCsr(address));
        hart.pc = bus.base;
        hart.x[1] = value;
        hart.step();
      };

      const entry = 0x4000;
      const handler = 0x5000;
      const address = 0x7000;
      const scratch = 0xfeed_beef;
      const addressSpace = 0x8000_0002;
      put(0x2000, (3 << 10) | 1); // Root PTE points to the leaf table.
      put(0x3010, (4 << 10) | (mode === 0 ? 0x19 : 0x09)); // Caller code.
      put(0x3014, (5 << 10) | 0x09); // Supervisor handler code.
      put(0x301c, (6 << 10) | 0x13); // User data, readable with A clear.
      put(0x6000, 0x5a);
      put(entry, ecall);
      put(handler, increment);
      setCsr(satp, addressSpace);
      setCsr(sscratch, scratch);
      setCsr(mtvec, handler);
      setCsr(0x105, handler); // stvec
      setCsr(0x302, 1 << 8); // Delegate only U-mode ecalls.
      if (mode !== 3) {
        setCsr(mepc, entry);
        setCsr(mstatus, mode << 11);
        put(bus.base, mret);
        hart.pc = bus.base;
        hart.step();
      }
      hart.pc = entry;
      const registers = [address, 0xffff_ffff, 2, 3, 4, 5, 6, 0x8000_0000];
      hart.x.set(registers, 10);

      const copied = new Uint8Array(1);
      const committed: unknown[][] = [];
      const onTrapEntry = vi.fn<NonNullable<HartObserver["onTrapEntry"]>>(
        (_epoch, _offset, _interrupt, _cause, _tval, _epc, from, _to, _satp, _sscratch, a0) => {
          committed.push([
            hart.privilege,
            hart.pc,
            hart.debugReadCsr(target === 1 ? 0x142 : 0x342),
          ]);
          if (from === 0 && a0 !== undefined) hart.debugReadVirtualMemory(a0, copied, from);
        },
      );
      hart.connectObserver({ onTrapEntry });
      hart.run(2);

      expect(onTrapEntry.mock.calls).toEqual([
        [
          0n,
          mode === 3 ? 5 : 8,
          false,
          cause,
          0,
          entry,
          mode,
          target,
          addressSpace,
          scratch,
          ...registers,
        ],
      ]);
      expect(committed).toEqual([[target, handler, cause]]);
      expect(hart.pc).toBe(handler + 4);
      expect(hart.x[10]).toBe(address + 1);
      if (mode === 0) {
        expect(copied[0]).toBe(0x5a);
        expect(bus.view.getUint32(0x301c - bus.base, true)).toBe((6 << 10) | 0x13);
      }
    },
  );

  it.each([false, true])("reports an illegal instruction with delegation=%s", (delegated) => {
    const illegal = 0xffff_ffff;
    const { hart, bus } = program([writeCsr(0x302), writeCsr(mepc, 2), mret, illegal]);
    hart.x[1] = delegated ? 1 << 2 : 0;
    hart.x[2] = bus.base + 12;
    hart.run(3);
    const onTrapEntry = vi.fn<NonNullable<HartObserver["onTrapEntry"]>>();
    hart.connectObserver({ onTrapEntry });

    hart.step();

    expect(onTrapEntry.mock.calls).toEqual([
      [0n, 3, false, 2, illegal, bus.base + 12, 0, delegated ? 1 : 3, 0, 0],
    ]);
  });

  it("reports committed mret and sret state and results", () => {
    const { hart, bus } = program([
      writeCsr(satp),
      writeCsr(sscratch, 2),
      writeCsr(mepc, 3),
      writeCsr(0x141, 4), // sepc
      writeCsr(mstatus, 5),
      sret,
      mret,
    ]);
    hart.x.set([0x8000_0002, 0xfeed_beef, 0x3000, 0x4000, 1 << 8], 1);
    hart.x.set([-1, -2], 10);
    hart.run(5);

    // M-mode may execute sret, including returning to S via the saved SPP.
    const committed: number[][] = [];
    const onTrapReturn = vi.fn<NonNullable<HartObserver["onTrapReturn"]>>(() => {
      committed.push([hart.pc, hart.privilege, hart.instret]);
    });
    hart.connectObserver({ onTrapReturn });
    hart.step();
    hart.reset(bus.base);
    hart.x.set([0x8000_0002, 0xfeed_beef, 0x3000, 0x4000, 1 << 11], 1);
    hart.x.set([-1, -2], 10);
    hart.run(5);
    hart.pc = bus.base + 24;
    hart.step();

    expect(onTrapReturn.mock.calls).toEqual([
      [0n, 5, "sret", 3, 1, 0x4000, 0x8000_0002, 0xfeed_beef, 0xffff_ffff, 0xffff_fffe],
      [0n, 5, "mret", 3, 1, 0x3000, 0x8000_0002, 0xfeed_beef, 0xffff_ffff, 0xffff_fffe],
    ]);
    expect(committed).toEqual([
      [0x4000, 1, 6],
      [0x3000, 1, 6],
    ]);
  });

  it("reports every satp write, including unchanged writes, and skips read-only accesses", () => {
    const csrAccess = (funct3: number, source: number) => encodeI(0x73, funct3, 3, source, satp);
    const { hart } = program([
      csrAccess(1, 1), // csrrw strips unsupported ASID bits
      csrAccess(2, 2), // csrrs
      csrAccess(3, 2), // csrrc
      csrAccess(2, 0), // csrrs with x0 does not write
      csrAccess(3, 4), // csrrc with a zero-valued register still writes
      csrAccess(6, 8), // csrrsi
      csrAccess(7, 8), // csrrci
      csrAccess(5, 0), // csrrwi with immediate zero still writes
    ]);
    hart.x.set([0xffc0_0001, 2], 1);
    const onSatpWrite = vi.fn<NonNullable<HartObserver["onSatpWrite"]>>();
    hart.connectObserver({ onSatpWrite });

    hart.run(8);

    expect(onSatpWrite.mock.calls).toEqual([
      [0n, 0, 3, 0, 0x8000_0001],
      [0n, 1, 3, 0x8000_0001, 0x8000_0003],
      [0n, 2, 3, 0x8000_0003, 0x8000_0001],
      [0n, 4, 3, 0x8000_0001, 0x8000_0001],
      [0n, 5, 3, 0x8000_0001, 0x8000_0009],
      [0n, 6, 3, 0x8000_0009, 0x8000_0001],
      [0n, 7, 3, 0x8000_0001, 0],
    ]);
  });

  it.each([false, true])("reports a WFI wake before continuing with MIE=%s", (enabled) => {
    const { hart, bus } = program([
      writeCsr(mie),
      writeCsr(mstatus, 2),
      writeCsr(mtvec, 3),
      wfi,
      increment,
    ]);
    const epoch = 2n ** 52n;
    const wakeAt = epoch + 5n;
    hart.x.set([1 << MachineInterrupt.MTIP, enabled ? 1 << 3 : 0, bus.base + 0x101], 1);
    const source = hart.connectInterruptSource(() =>
      source.setPending(MachineInterrupt.MTIP, true),
    );
    source.setDeadline(wakeAt);
    const events: unknown[][] = [];
    const observer: HartObserver = {
      onWfiWait: (...event) => events.push(["wait", ...event, hart.waiting, hart.instret]),
      onWfiWake: (...event) => events.push(["wake", ...event, hart.waiting, hart.instret]),
      onTrapEntry: (...event) => events.push(["trap", ...event]),
    };
    hart.connectObserver(observer);

    hart.run(Number(wakeAt));
    const resumedPc = bus.base + 16;
    const wait = ["wait", 0n, 3, 3, resumedPc, true, 4];
    expect(hart.waiting).toBe(true);
    expect(hart.getAttemptCount()).toBe(wakeAt);
    expect(events).toEqual([wait]);

    hart.step();

    const wake = ["wake", epoch, 5, 3, resumedPc, false, 4];
    expect(events).toEqual(
      enabled
        ? [wait, wake, ["trap", epoch, 5, true, MachineInterrupt.MTIP, 0, resumedPc, 3, 3, 0, 0]]
        : [wait, wake],
    );
    expect(hart.pc).toBe(enabled ? bus.base + 0x100 + 4 * MachineInterrupt.MTIP : resumedPc + 4);
    expect(hart.x[10]).toBe(enabled ? 0 : 1);
  });

  it("emits neither WFI event if a locally enabled line is already pending", () => {
    const { hart, bus } = program([writeCsr(mie), wfi, increment]);
    hart.x[1] = 1 << MachineInterrupt.MTIP;
    const source = hart.connectInterruptSource(() => undefined);
    source.setPending(MachineInterrupt.MTIP, true);
    const onWfiWait = vi.fn();
    const onWfiWake = vi.fn();
    hart.connectObserver({ onWfiWait, onWfiWake });

    hart.run(3);

    expect(hart.pc).toBe(bus.base + 12);
    expect(hart.x[10]).toBe(1);
    expect(onWfiWait).not.toHaveBeenCalled();
    expect(onWfiWake).not.toHaveBeenCalled();
  });

  it.each([false, true])("preserves machine state when observer throws=%s", (throws) => {
    const onEvent = vi.fn(() => {
      if (throws) throw new Error("Recorder failure");
    });
    const observer: HartObserver = {
      onTrapEntry: onEvent,
      onTrapReturn: onEvent,
      onSatpWrite: onEvent,
      onWfiWait: onEvent,
      onWfiWake: onEvent,
    };
    const run = (sink?: HartObserver) => {
      const { hart, bus } = program(
        [
          writeCsr(mtvec),
          writeCsr(mie, 2),
          writeCsr(mstatus, 3),
          writeCsr(satp, 4),
          wfi,
          increment,
          encodeI(0x67, 0, 0, 5, 0), // Loop at the increment.
        ],
        false,
      );
      bus.view.setUint32(0x100, mret, true);
      hart.x.set(
        [bus.base + 0x100, 1 << MachineInterrupt.MTIP, 1 << 3, 0x8000_0004, bus.base + 20],
        1,
      );
      const source = hart.connectInterruptSource(() => {
        source.setPending(MachineInterrupt.MTIP, hart.getAttemptCount() === 20n);
        if (hart.getAttemptCount() === 20n) source.setDeadline(21n);
      });
      source.setDeadline(20n);
      hart.connectObserver(sink);
      hart.run(32);
      return {
        pc: hart.pc,
        privilege: hart.privilege,
        registers: hart.x.slice(),
        csrs: snapshotCsrs(hart),
        attempts: hart.getAttemptCount(),
        retired: hart.instret,
        nextDeadline: hart.nextDeadline,
        waiting: hart.waiting,
        loads: bus.loads,
        stores: bus.stores,
        memory: bus.bytes,
      };
    };

    expect(run(observer)).toEqual(run());
    expect(onEvent).toHaveBeenCalledTimes(5);
  });
});

describe("passive PC sampling", () => {
  const interval = pcSampleInterval;
  const loop = 0x0000006f; // jal x0, 0

  it("uses the attempt grid across slices, arming changes and reset", () => {
    const { hart, bus } = program([increment, loop]);
    const onPcSample = vi.fn<NonNullable<HartObserver["onPcSample"]>>();
    hart.connectObserver({ onPcSample });
    hart.step();
    hart.setPcSampling(true);
    hart.run(interval - 1);
    expect(onPcSample).not.toHaveBeenCalled();
    hart.step();
    expect(onPcSample.mock.calls).toEqual([[0n, interval, 3, bus.base + 4, false]]);
    hart.setPcSampling(false);
    hart.run(interval - 1);
    hart.setPcSampling(true);
    hart.run(1);
    expect(onPcSample.mock.lastCall).toEqual([0n, 2 * interval, 3, bus.base + 4, false]);
    hart.reset(bus.base);
    hart.run(1);
    expect(onPcSample.mock.lastCall).toEqual([0n, 0, 3, bus.base, false]);
    expect(onPcSample).toHaveBeenCalledTimes(3);
  });

  it.each([false, true])(
    "preserves an idle skip and its deadlines (device scheduled: %s)",
    (scheduled) => {
      function wait(sampling: boolean) {
        const { hart, bus } = program([writeCsr(mie), wfi, increment, loop]);
        const samples: unknown[][] = [];
        const order: string[] = [];
        const source = hart.connectInterruptSource(() => {
          order.push("device");
          source.setPending(MachineInterrupt.MTIP, true);
        });
        const onPcSample: NonNullable<HartObserver["onPcSample"]> = (...fields) => {
          samples.push(fields);
          order.push("sample");
        };
        const onWaitingSamples: NonNullable<HartObserver["onWaitingSamples"]> = (...fields) => {
          samples.push(fields);
        };
        hart.connectObserver({ onPcSample, onWaitingSamples, onWfiWake: () => order.push("wake") });
        hart.x[1] = 1 << MachineInterrupt.MTIP;
        hart.run(2);
        hart.setPcSampling(sampling);
        if (scheduled) source.setDeadline(BigInt(4 * interval));
        const deadline = hart.nextDeadline;
        hart.run(4 * interval - 2);
        const before = [hart.getAttemptCount(), hart.waiting, hart.nextDeadline];
        expect(hart.getAttemptCount()).toBe(BigInt(4 * interval));
        expect(hart.waiting).toBe(true);
        expect(hart.nextDeadline).toBe(deadline);
        expect(order).toEqual([]);
        hart.step();
        const after = [
          hart.getAttemptCount(),
          hart.waiting,
          hart.nextDeadline,
          hart.pc,
          snapshotCsrs(hart),
        ];
        return { before, after, samples, order, resumePc: bus.base + 8 };
      }

      const disabled = wait(false);
      const enabled = wait(true);
      expect(enabled.before).toEqual(disabled.before);
      expect(enabled.after).toEqual(disabled.after);
      expect(disabled.samples).toEqual([]);
      expect(enabled.samples).toEqual([
        [0n, interval, 3],
        scheduled ? [0n, 4 * interval, 3, enabled.resumePc, false] : [0n, 4 * interval, 1],
      ]);
      expect(enabled.order).toEqual(scheduled ? ["device", "wake", "sample"] : []);
    },
  );

  it("samples the interrupted PC before an interrupt entry at the same boundary", () => {
    const { hart, bus } = program([writeCsr(mstatus), writeCsr(mie, 2), wfi, loop]);
    const events: unknown[][] = [];
    const source = hart.connectInterruptSource(() =>
      source.setPending(MachineInterrupt.MTIP, true),
    );
    hart.connectObserver({
      onWfiWake: () => events.push(["wake"]),
      onPcSample: (_epoch, attempt, privilege, pc) =>
        events.push(["sample", attempt, privilege, pc]),
      onTrapEntry: () => events.push(["trap"]),
    });
    hart.x[1] = 1 << 3; // MIE
    hart.x[2] = 1 << MachineInterrupt.MTIP;
    hart.run(3);
    hart.setPcSampling(true);
    source.setDeadline(BigInt(interval));
    hart.run(interval - 2);
    expect(events).toEqual([["wake"], ["sample", interval, 3, bus.base + 12], ["trap"]]);
  });

  it("keeps exact sample points across the attempt epoch", () => {
    const { hart, bus } = program([wfi]);
    const onWaitingSamples = vi.fn<NonNullable<HartObserver["onWaitingSamples"]>>();
    hart.connectObserver({ onWaitingSamples });
    hart.step();
    const boundary = 2 ** 52;
    hart["attemptOffset"] = boundary - interval;
    hart.setPcSampling(true);
    hart.run(2 * interval + 1);
    expect(onWaitingSamples.mock.calls).toEqual([
      [0n, boundary - interval, 1],
      [BigInt(boundary), 0, 1],
      [BigInt(boundary), interval, 1],
    ]);
    expect(hart.getAttemptCount()).toBe(BigInt(boundary + interval + 1));
    expect(hart.pc).toBe(bus.base + 4);
    expect(hart.nextDeadline).toBeUndefined();
  });
});
