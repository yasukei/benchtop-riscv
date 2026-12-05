import { SupervisorInterrupt } from "@benchtop-riscv/core";
import { describe, expect, it } from "vitest";
import { encodeI } from "./encoding.test-support.js";
import { program, snapshotCsrs } from "./hart.test-support.js";

const status = 0x300;
const sstatus = 0x100;
const medeleg = 0x302;
const mideleg = 0x303;
const mie = 0x304;
const mip = 0x344;
const sie = 0x104;
const sip = 0x144;
const satp = 0x180;
const sieBit = 1 << 1;
const mieBit = 1 << 3;
const mpie = 1 << 7;
const spie = 1 << 5;
const spp = 1 << 8;
const mprv = 1 << 17;
const sum = 1 << 18;
const mxr = 1 << 19;
const tvm = 1 << 20;
const tw = 1 << 21;
const tsr = 1 << 22;

const { SSIP, STIP, SEIP } = SupervisorInterrupt;
const ssip = 1 << SSIP;
const stip = 1 << STIP;
const seip = 1 << SEIP;
const supervisorPending = ssip | stip | seip;
const mode = { U: 0, S: 1, M: 3 } as const;
type Mode = keyof typeof mode;

const workPc = 0x1000;
const entryPc = 0x1080;
const mtvec = 0x1100;
const stvec = 0x1180;
const ecall = 0x00000073;
const sret = 0x10200073;
const wfi = 0x10500073;
const sfenceVma = 0x12c58073; // sfence.vma a1,a2
const nop = 0x00000013;

const csr = (address: number, op: number, rd: number, source: number) =>
  encodeI(0x73, op, rd, source, address);
const readCsr = (address: number) => csr(address, 2, 2, 0);
const writeCsr = (address: number) => csr(address, 1, 0, 1);

function fixture(vectorMode = 0) {
  const { hart, bus } = program([]);
  const stepAt = (instruction: number, pc = workPc) => {
    bus.view.setUint32(pc - bus.base, instruction, true);
    hart.pc = pc;
    hart.step();
  };
  const write = (address: number, value: number) => {
    hart.x[1] = value;
    stepAt(writeCsr(address));
    expect(hart.pc).toBe(workPc + 4);
  };
  const read = (address: number) => {
    stepAt(readCsr(address));
    expect(hart.pc).toBe(workPc + 4);
    return hart.x[2]! >>> 0;
  };
  const enter = (privilege: Mode, statusBits = 0) => {
    write(status, (mode[privilege] << 11) | statusBits);
    write(0x341, entryPc);
    stepAt(0x30200073); // mret
    expect(hart.pc).toBe(entryPc);
  };
  const trap = (destination: "M" | "S") => {
    const [epc, cause, val, statusCsr] =
      destination === "M" ? [0x341, 0x342, 0x343, status] : [0x141, 0x142, 0x143, sstatus];
    return { epc: read(epc), cause: read(cause), val: read(val), status: read(statusCsr) };
  };

  write(0x305, mtvec | vectorMode);
  write(0x105, stvec | vectorMode);
  return { hart, stepAt, write, read, enter, trap };
}

describe("hart CSR inspection", () => {
  it.each(["M", "S", "U"] as const)("reads the current CSR values in %s-mode", (privilege) => {
    const { hart, write, enter } = fixture();
    const source = hart.connectInterruptSource(() => {});
    hart.connectTimeSource({ readTime: () => 0x2_0000_0000n + source.getAttemptCount() });

    const initialCsrs = [
      [0x180, 0x8000_0001], // satp
      [0x342, 0x8000_0007], // mcause
      [0x142, 8], // scause
      [0x340, 0x8000_0100], // mscratch
      [0xb80, 5], // mcycleh
      [0xb82, 4], // minstreth
      [0xb00, 0xffff_fffd], // mcycle
      [0xb02, 8], // minstret
    ] as const;
    for (const [address, value] of initialCsrs) write(address, value);
    // TVM blocks S-mode satp reads. Both counter-enable CSRs are still zero.
    enter(privilege, sum | tvm);

    const before = snapshotCsrs(hart);
    const attempts = hart.getAttemptCount();
    const retired = hart.instret;
    expect(hart.privilege).toBe(mode[privilege]);
    expect(attempts).toBe(BigInt(2 + initialCsrs.length + 3));
    expect(attempts).toBe(source.getAttemptCount());

    for (const [address, value] of [
      [status, sum | tvm | mpie],
      [sstatus, sum],
      ...initialCsrs.slice(0, 4),
      [0xb00, 1], // The four attempts after writing mcycle wrap the low word.
      [0xc00, 1],
      [0xb80, 6],
      [0xc80, 6],
      [0xb02, 11],
      [0xc02, 11],
      [0xb82, 4],
      [0xc82, 4],
      [0xc01, Number(attempts)],
      [0xc81, 2],
      [0x306, 0],
      [0x106, 0],
    ] as const) {
      expect(hart.debugReadCsr(address), `CSR 0x${address.toString(16)}`).toBe(value);
    }
    expect(hart.debugReadCsr(0x307)).toBeUndefined();
    expect(hart.debugReadCsr(0x3a0 + 0.25)).toBeUndefined();
    expect({ ...hart["csrs"] }).toEqual(before);
    expect(hart.pc).toBe(entryPc);
    expect(hart.instret).toBe(retired);
    expect(hart.getAttemptCount()).toBe(attempts);
    expect(hart.privilege).toBe(mode[privilege]);
  });
});

describe("supervisor CSRs", () => {
  it("masks status fields and aliases only the supervisor fields", () => {
    const { read, write } = fixture();
    const machineBits = (3 << 11) | mprv | tvm | tw | tsr;
    const supervisorBits = sieBit | spie | spp | sum | mxr;

    write(status, machineBits | supervisorBits);
    expect(read(status)).toBe(machineBits | supervisorBits);
    expect(read(sstatus)).toBe(supervisorBits);
    write(sstatus, sum);
    expect(read(status)).toBe(machineBits | sum);
    write(sstatus, -1);
    expect(read(status)).toBe(machineBits | supervisorBits);
  });

  it("retains only delegatable bits and resets the supervisor CSRs", () => {
    const { hart, read, write } = fixture();
    write(medeleg, -1);
    write(mideleg, -1);
    write(mip, -1);
    expect(read(medeleg)).toBe(0xb3ff);
    expect(read(mideleg)).toBe(supervisorPending);

    const state = [
      [0x105, 0xffff_fffd],
      [0x106, 7],
      [0x140, 0xffff_ffff],
      [0x141, 0xffff_fffc],
      [0x142, 0xffff_ffff],
      [0x143, 0xffff_ffff],
    ] as const;
    for (const [address, expected] of state) {
      write(address, -1);
      expect(read(address)).toBe(expected);
    }
    hart.reset(workPc);
    for (const address of [medeleg, mideleg, mip, ...state.map(([address]) => address)]) {
      expect(read(address)).toBe(0);
    }
  });

  it("retains the Sv32 root PPN, masks ASID bits and resets to Bare", () => {
    const { hart, read, write } = fixture();
    write(satp, -1);
    expect(read(satp)).toBe(0x803f_ffff);
    write(satp, 0x7fff_ffff);
    expect(read(satp)).toBe(0);
    write(satp, 0x8040_0123);
    expect(read(satp)).toBe(0x8000_0123);
    hart.reset(workPc);
    expect(read(satp)).toBe(0);
  });

  it("exposes only delegated bits via sie and sip and allows only SSIP writes through sip", () => {
    const { hart, read, write, enter } = fixture();
    const machineTimer = 1 << 7;
    write(mie, machineTimer | supervisorPending);
    write(mip, supervisorPending);
    expect(read(sie)).toBe(0);
    expect(read(sip)).toBe(0);
    write(sie, -1);
    write(sip, 0);
    expect(read(mie)).toBe(machineTimer | supervisorPending);
    expect(read(mip)).toBe(supervisorPending);

    write(mideleg, ssip | stip);
    // Clear machine enable bits before entering S with non-delegated SEIP pending.
    write(mie, ssip | stip);
    enter("S");
    expect(read(sip)).toBe(ssip | stip);
    expect(read(sie)).toBe(ssip | stip);
    write(sie, -1);
    expect(read(sie)).toBe(ssip | stip);
    write(sie, 0);
    expect(read(sie)).toBe(0);
    write(sip, 0);
    expect(read(sip)).toBe(stip);
    write(sip, -1);
    expect(read(sip)).toBe(ssip | stip);
    expect(hart.pc).toBe(workPc + 4);
  });
});

describe("supervisor exceptions and return", () => {
  it.each([
    ["U", false, "M", 8],
    ["U", true, "S", 8],
    ["S", false, "M", 9],
    ["S", true, "S", 9],
    ["M", false, "M", 11],
    ["M", true, "M", 11],
  ] as const)(
    "routes %s ecall with delegation=%s to %s",
    (origin, delegate, destination, cause) => {
      const { hart, stepAt, write, enter, trap } = fixture(1);
      const initialStatus = sieBit | mxr;
      write(medeleg, delegate ? -1 : 0);
      enter(origin, initialStatus);

      stepAt(ecall, entryPc);
      expect(hart.pc).toBe(destination === "M" ? mtvec : stvec);
      const expectedStatus =
        destination === "S"
          ? mxr | spie | (mode[origin] << 8)
          : initialStatus | (mode[origin] << 11);
      expect(trap(destination)).toEqual({
        epc: entryPc,
        cause,
        val: 0,
        status: expectedStatus,
      });
    },
  );

  it.each(["S", "M"] as const)(
    "records a breakpoint from %s with its delegation bit set",
    (origin) => {
      const { hart, stepAt, write, enter, trap } = fixture();
      write(medeleg, 1 << 3);
      enter(origin);
      stepAt(0x00100073, entryPc);
      expect(hart.pc).toBe(origin === "S" ? stvec : mtvec);
      expect(trap(origin)).toMatchObject({ epc: entryPc, cause: 3, val: entryPc });
    },
  );

  it.each([
    [0, 0, 8],
    [spie, sieBit, 8],
    [spp | spie, sieBit, 9],
  ])("sret returns from SPP/SPIE=%i and restores SIE=%i", (saved, restored, cause) => {
    const { hart, stepAt, write, read, enter } = fixture();
    write(0x141, entryPc);
    enter("S", saved | (restored ^ sieBit));
    stepAt(sret);
    expect(hart.pc).toBe(entryPc);

    stepAt(ecall, entryPc);
    expect(hart.pc).toBe(mtvec);
    expect(read(0x342)).toBe(cause);
    expect(read(sstatus)).toBe(spie | restored);
  });

  it("allows sret from M with TSR set and clears MPRV", () => {
    const { hart, stepAt, write, trap } = fixture();
    write(0x141, entryPc);
    write(status, mprv | tsr | spp | spie);
    stepAt(sret);
    expect(hart.pc).toBe(entryPc);
    stepAt(ecall, entryPc);
    expect(hart.pc).toBe(mtvec);
    expect(trap("M")).toMatchObject({ cause: 9, status: tsr | (1 << 11) | spie | sieBit });
  });

  it.each([
    ["U", sret, 0],
    ["S", sret, tsr],
    ["U", wfi, 0],
    ["S", wfi, tw],
    ["U", sfenceVma, 0],
    ["S", sfenceVma, tvm],
    ["S", readCsr(satp), tvm],
    ["S", writeCsr(satp), tvm],
  ] as const)("traps %s instruction %i with mstatus flags %i", (origin, instruction, flags) => {
    const { hart, stepAt, enter, trap } = fixture();
    enter(origin, flags);
    hart.x[2] = 42;
    const retired = hart.instret;
    stepAt(instruction, entryPc);
    expect(hart.pc).toBe(mtvec);
    expect(hart.instret).toBe(retired);
    expect(hart.x[2]).toBe(42);
    expect(trap("M")).toMatchObject({ epc: entryPc, cause: 2, val: instruction });
    expect(hart.waiting).toBe(false);
  });

  it.each([
    ["S", wfi, 0],
    ["S", sfenceVma, 0],
    ["M", sfenceVma, tvm],
    ["M", readCsr(satp), tvm],
  ] as const)("retires %s instruction %i with mstatus flags %i", (origin, instruction, flags) => {
    const { hart, stepAt, enter } = fixture();
    enter(origin, flags);
    const retired = hart.instret;
    stepAt(instruction, entryPc);
    expect(hart.pc).toBe(entryPc + 4);
    expect(hart.instret).toBe(retired + 1);
  });
});

describe("supervisor interrupts", () => {
  it.each([false, true])("wakes on delegated SEIP with SIE=%s", (enabled) => {
    const { hart, stepAt, write, enter, trap } = fixture();
    const source = hart.connectInterruptSource(() => source.setPending(SEIP, true));
    write(mie, seip);
    write(mideleg, seip);
    enter("S", enabled ? sieBit : 0);
    stepAt(wfi, entryPc);
    expect(hart.waiting).toBe(true);

    const now = source.getAttemptCount();
    source.setDeadline(now + 3n);
    hart.run(3);
    expect(hart.waiting).toBe(true);
    expect(hart.pc).toBe(entryPc + 4);
    stepAt(nop, entryPc + 4);
    expect(hart.waiting).toBe(false);
    expect(source.getAttemptCount()).toBe(now + 4n);
    if (enabled) {
      expect(hart.pc).toBe(stvec);
      expect(trap("S")).toMatchObject({ epc: entryPc + 4, cause: 0x8000_0000 + SEIP });
    } else {
      expect(hart.pc).toBe(entryPc + 8);
      expect(hart["csrs"].scause).toBe(0);
    }
  });

  it.each([
    ["U", 0, seip | ssip, supervisorPending, "M", STIP],
    ["U", 0, supervisorPending, supervisorPending, "S", SEIP],
    ["U", 0, ssip | stip, ssip | stip, "S", SSIP],
    ["U", 0, stip, stip, "S", STIP],
    ["S", sieBit, seip, seip, "S", SEIP],
    ["S", 0, seip, seip, undefined, undefined],
    ["S", sieBit, seip, 0, undefined, undefined],
    ["S", 0, 0, seip, "M", SEIP],
    ["M", mpie, seip, seip, undefined, undefined],
    ["M", mpie, 0, seip, "M", SEIP],
  ] as const)(
    "checks %s interrupts with status %i, delegation %i and enables %i",
    (origin, statusBits, delegation, enabled, destination, cause) => {
      const { hart, stepAt, write, enter, trap } = fixture(1);
      const source = hart.connectInterruptSource(() => {});
      write(mideleg, delegation);
      write(mie, enabled);
      write(mip, ssip | stip);
      enter(origin, statusBits);
      source.setPending(SEIP, true);
      const retired = hart.instret;
      stepAt(nop, entryPc);
      if (destination === undefined || cause === undefined) {
        expect(hart.pc).toBe(entryPc + 4);
        expect(hart.instret).toBe(retired + 1);
        return;
      }
      expect(hart.pc).toBe((destination === "M" ? mtvec : stvec) + 4 * cause);
      expect(hart.instret).toBe(retired);
      source.setPending(SEIP, false);
      const trapState = trap(destination);
      expect(trapState).toMatchObject({ epc: entryPc, cause: 0x8000_0000 + cause, val: 0 });
      if (destination === "S") {
        expect(trapState.status).toBe(origin === "S" ? spp | spie : 0);
      } else {
        expect(trapState.status & (mieBit | mpie)).toBe(origin === "M" ? mpie : 0);
      }
    },
  );

  it("recognizes a pending delegated interrupt after an S-mode sstatus write", () => {
    const { hart, stepAt, write, enter, trap } = fixture();
    write(mideleg, ssip);
    enter("S");
    write(sie, ssip);
    write(sip, ssip);
    write(sstatus, sieBit);
    stepAt(nop, entryPc);
    expect(hart.pc).toBe(stvec);
    expect(trap("S")).toEqual({
      epc: entryPc,
      cause: 0x8000_0000 + SSIP,
      val: 0,
      status: spp | spie,
    });
  });

  it.each([
    ["csrrs", 2, 0, ssip, ssip],
    ["csrrc", 3, ssip, ssip, 0],
    ["csrrw", 1, 0, ssip, ssip],
    ["csrrc SEIP", 3, seip, seip, 0],
    ["csrrs preserves software SEIP", 2, seip, ssip, seip | ssip],
  ])("keeps the SEIP device line out of %s writeback", (_name, op, initial, operand, expected) => {
    const { hart, stepAt, write, read } = fixture();
    const source = hart.connectInterruptSource(() => {});
    write(mip, initial);
    source.setPending(SEIP, true);
    hart.x[1] = operand;
    stepAt(csr(mip, op, 2, 1));
    expect(hart.x[2]).toBe(initial | seip);
    expect(read(mip)).toBe(expected | seip);
    source.setPending(SEIP, false);
    expect(read(mip)).toBe(expected);
  });
});

describe("supervisor counter enables", () => {
  it.each([
    ["M", 0, 0, true],
    ["S", 0, 1, false],
    ["S", 1, 0, true],
    ["U", 0, 1, false],
    ["U", 1, 0, false],
    ["U", 1, 1, true],
  ] as const)("gates %s cycleh with mcounteren=%i and scounteren=%i", (origin, m, s, allowed) => {
    const { hart, stepAt, write, enter, trap } = fixture();
    write(0x306, m);
    write(0x106, s);
    enter(origin);
    const instruction = readCsr(0xc80);
    hart.x[2] = 42;
    stepAt(instruction, entryPc);
    if (allowed) {
      expect(hart.pc).toBe(entryPc + 4);
      expect(hart.x[2]).toBe(0);
    } else {
      expect(hart.pc).toBe(mtvec);
      expect(hart.x[2]).toBe(42);
      expect(trap("M")).toMatchObject({ epc: entryPc, cause: 2, val: instruction });
    }
  });
});
