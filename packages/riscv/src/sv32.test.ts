import { BusError } from "@benchtop-riscv/core";
import { describe, expect, it, vi } from "vitest";
import { encodeI, encodeR, encodeS } from "./encoding.test-support.js";
import { Hart } from "./hart.js";
import { FakeBus, snapshotCsrs } from "./hart.test-support.js";

const valid = 1;
const read = 1 << 1;
const write = 1 << 2;
const execute = 1 << 3;
const user = 1 << 4;
const accessed = 1 << 6;
const dirty = 1 << 7;
const sum = 1 << 18;
const mxr = 1 << 19;
const mprv = 1 << 17;

const machinePc = 0x1000;
const mtvec = 0x1100;
const root = 0x2000;
const codeTable = 0x3000;
const dataTable = 0x4000;
const code = 0x8040_1080;
const codePhysical = 0x5080;
const stvec = code + 0x100;
const data = 0xc0c0_20a0;
const dataPhysical = 0x60a0;
const sparePage = 0x8000;
const unmappedPage = 0x9000;
const aboveBus = 0x1_0000_0000;

const nop = encodeI(0x13, 0, 0, 0, 0);
const lw = encodeI(0x03, 2, 3, 1, 0);
const sw = encodeS(2, 1, 2, 0);
const lr = encodeR(0x2f, 2, 0x02 << 2, 3, 1, 0);
const sc = encodeR(0x2f, 2, 0x03 << 2, 3, 1, 2);
const amo = encodeR(0x2f, 2, 0x00 << 2, 3, 1, 2);
const source = 0x1234_5678;

const rootPte = (address: number) => root + (address >>> 22) * 4;
const leafPte = (table: number, address: number) => table + ((address >>> 12) & 0x3ff) * 4;
const codePte = leafPte(codeTable, code);
const dataPte = leafPte(dataTable, data);

function fixture(codeFlags = execute, direct = true) {
  const bus = new FakeBus(machinePc, 0x8000);
  const hart = new Hart(bus, direct ? bus : undefined);
  const wordAt = (address: number) => bus.view.getUint32(address - bus.base, true);
  const put = (address: number, value: number) =>
    bus.view.setUint32(address - bus.base, value, true);
  const pte = (address: number, target: number, flags: number) =>
    put(address, Math.floor(target / 4096) * 1024 + flags);
  const machine = (instruction: number, address = 0) => {
    put(machinePc, instruction);
    hart.pc = machinePc;
    hart.x[1] = address;
    hart.x[2] = source;
    hart.step();
  };
  const csr = (address: number, value: number) => machine(encodeI(0x73, 1, 0, 1, address), value);
  const enter = (privilege: "S" | "U", flags = 0) => {
    csr(0x341, code);
    csr(0x300, (privilege === "S" ? 1 << 11 : 0) | flags);
    machine(0x30200073); // mret
    expect(hart.pc).toBe(code);
  };
  const guest = (instruction: number, address = data) => {
    put(codePhysical, instruction);
    hart.pc = code;
    hart.x[1] = address;
    hart.x[2] = source;
    hart.step();
  };
  const expectTrap = (destination: "M" | "S", epc: number, cause: number, value: number) => {
    const [pc, physical, firstCsr] =
      destination === "S" ? [stvec, codePhysical + 0x100, 0x141] : [mtvec, mtvec, 0x341];
    expect(hart.pc).toBe(pc);
    for (let i = 0; i < 3; i++) {
      put(physical + 4 * i, encodeI(0x73, 2, 28 + i, 0, firstCsr + i));
    }
    hart.run(3);
    expect(hart.pc).toBe(pc + 12);
    expect([...hart.x.slice(28, 31)].map((register) => register >>> 0)).toEqual([
      epc,
      cause,
      value,
    ]);
  };

  hart.reset(machinePc);
  csr(0x305, mtvec);
  csr(0x105, stvec);
  csr(0x180, 0x8000_0000 + root / 4096);
  pte(rootPte(code), codeTable, valid);
  pte(rootPte(data), dataTable, valid);
  pte(codePte, codePhysical, valid | codeFlags);
  pte(dataPte, dataPhysical, valid | read | write);
  put(dataPhysical, 21);
  return { hart, bus, wordAt, put, pte, csr, enter, machine, guest, expectTrap };
}

describe("Sv32 translation", () => {
  it.each([true, false])(
    "translates 4 KiB pages and updates A/D bits with direct RAM=%s",
    (direct) => {
      const { hart, wordAt, enter, guest } = fixture(execute, direct);
      const initialCodePte = wordAt(codePte);
      const initialDataPte = wordAt(dataPte);
      enter("S");

      guest(lw);
      expect(hart.pc).toBe(code + 4);
      expect(hart.x[3]).toBe(21);
      expect(wordAt(codePte)).toBe(initialCodePte | accessed);
      expect(wordAt(dataPte)).toBe(initialDataPte | accessed);

      guest(sw);
      expect(hart.pc).toBe(code + 4);
      expect(wordAt(dataPhysical)).toBe(source);
      expect(wordAt(dataPte)).toBe(initialDataPte | accessed | dirty);
    },
  );

  it("uses the low virtual VPN and byte offset for a 4 MiB megapage", () => {
    const { hart, put, pte, enter, guest } = fixture();
    const address = 0xc0c0_70a0;
    pte(rootPte(address), 0, valid | read);
    put(0x70a0, 47);
    enter("S");

    guest(lw, address);
    expect(hart.pc).toBe(code + 4);
    expect(hart.x[3]).toBe(47);
  });

  it("uses the current PTE after sfence.vma", () => {
    const { hart, pte, put, enter, guest } = fixture();
    enter("S");
    guest(lw);
    expect(hart.x[3]).toBe(21);

    put(sparePage + 0xa0, 47);
    pte(dataPte, sparePage, valid | read);
    guest(0x12000073); // sfence.vma
    expect(hart.pc).toBe(code + 4);
    guest(lw);
    expect(hart.x[3]).toBe(47);
  });

  it("translates both pages of a misaligned load and store", () => {
    const { hart, bus, pte, enter, guest } = fixture();
    const boundary = ((data & ~0xfff) + 0x1000) >>> 0;
    const physicalEnd = 0x6fff - bus.base;
    const physicalStart = sparePage - bus.base;
    pte(leafPte(dataTable, boundary), sparePage, valid | read | write);
    bus.bytes[physicalEnd] = 0x44;
    bus.bytes.set([0x33, 0x22, 0x11], physicalStart);
    enter("S");

    guest(lw, boundary - 1);
    expect(hart.x[3]).toBe(0x1122_3344);
    guest(sw, boundary - 1);
    expect(hart.pc).toBe(code + 4);
    expect(bus.bytes[physicalEnd]).toBe(0x78);
    expect([...bus.bytes.subarray(physicalStart, physicalStart + 3)]).toEqual([0x56, 0x34, 0x12]);
  });

  it("reports the virtual byte on the second page that faults", () => {
    const { enter, guest, expectTrap } = fixture();
    const boundary = ((data & ~0xfff) + 0x1000) >>> 0;
    enter("S");
    guest(lw, boundary - 1);
    expectTrap("M", code, 13, boundary);
  });
});

describe("Sv32 permissions", () => {
  it.each([
    ["S", lw, valid | read | user, 0, 13],
    ["S", sw, valid | read | write | user, 0, 15],
    ["S", lw, valid | read | user, sum, undefined],
    ["S", sw, valid | read | write | user, sum, undefined],
    ["U", lw, valid | read, sum, 13],
    ["U", lw, valid | read | user, 0, undefined],
    ["S", lw, valid | execute, 0, 13],
    ["S", lw, valid | execute, mxr, undefined],
    ["S", sw, valid | execute, mxr, 15],
  ] as const)(
    "checks %s data instruction %i with PTE flags %i and status %i",
    (mode, word, flags, status, cause) => {
      const { hart, pte, wordAt, enter, guest, expectTrap } = fixture(
        execute | (mode === "U" ? user : 0),
      );
      pte(dataPte, dataPhysical, flags);
      const initialPte = wordAt(dataPte);
      enter(mode, status);

      guest(word);
      if (cause !== undefined) {
        expectTrap("M", code, cause, data);
        expect(wordAt(dataPhysical)).toBe(21);
        expect(wordAt(dataPte)).toBe(initialPte);
      } else {
        expect(hart.pc).toBe(code + 4);
        if (word === sw) expect(wordAt(dataPhysical)).toBe(source);
        else expect(hart.x[3]).toBe(21);
      }
    },
  );

  it.each([
    ["S", execute | user, sum],
    ["S", read, mxr],
    ["U", execute, sum],
  ] as const)(
    "rejects %s instruction fetch with PTE flags %i and status %i",
    (mode, flags, status) => {
      const { enter, guest, expectTrap } = fixture(flags);
      enter(mode, status);
      guest(nop);
      expectTrap("M", code, 12, code);
    },
  );

  it.each([
    ["S", 1 << 11, 0],
    ["U", 0, user],
  ] as const)(
    "uses MPP=%s for MPRV data accesses and fetches instructions in M-mode",
    (_mode, mpp, pageFlags) => {
      const { hart, pte, wordAt, csr, machine } = fixture();
      pte(dataPte, dataPhysical, valid | read | write | pageFlags);
      csr(0x300, mprv | mpp);

      machine(lw, data);
      expect(hart.pc).toBe(machinePc + 4);
      expect(hart.x[3]).toBe(21);
      machine(sw, data);
      expect(hart.pc).toBe(machinePc + 4);
      expect(wordAt(dataPhysical)).toBe(source);
    },
  );

  it("keeps a fault from an MPRV access in M-mode with page-fault delegation enabled", () => {
    const { put, csr, machine, expectTrap } = fixture();
    put(dataPte, 0);
    csr(0x302, 1 << 13);
    csr(0x300, mprv | (1 << 11));
    machine(lw, data);
    expectTrap("M", machinePc, 13, data);
  });
});

describe("Sv32 debug translation", () => {
  it.each([
    ["4 KiB page", false, codePte, codePhysical],
    ["megapage", true, rootPte(code), code & 0x3f_ffff],
  ] as const)("matches a guest fetch through a %s", (_name, megapage, leaf, physical) => {
    const { hart, bus, pte, put, wordAt, enter } = fixture();
    if (megapage) pte(leaf, 0, valid | execute);
    put(physical, nop);
    enter("S");
    const original = wordAt(leaf);
    bus.loads.length = 0;

    expect(hart.debugTranslate(hart.pc)).toBe(physical);
    expect(wordAt(leaf)).toBe(original);
    expect(bus.loads).toEqual(
      (megapage ? [rootPte(code)] : [rootPte(code), codePte]).map((address) => ({
        address,
        size: 4,
        kind: "page-table",
      })),
    );
    hart.step();
    expect(hart.pc).toBe(code + 4);
    expect(wordAt(leaf)).toBe(original | accessed);
  });

  it("leaves PTEs, CSRs and the hart unchanged when inspecting stores and faults", () => {
    const { hart, bus, put, pte, wordAt, enter } = fixture();
    enter("S");
    put(codePte, 0);
    pte(rootPte(0x1000_0000), aboveBus, valid);
    const original = wordAt(dataPte);
    const csrs = { ...hart["csrs"] };
    const registers = hart.x.slice();
    const retired = hart.instret;

    expect(hart.debugTranslate(data, "store")).toBe(dataPhysical);
    expect(hart.debugTranslate(data)).toBeUndefined(); // Data page lacks execute permission.
    expect(hart.debugTranslate(code)).toBeUndefined(); // Invalid leaf.
    expect(hart.debugTranslate(0x1000_0000)).toBeUndefined(); // PTE outside the bus width.
    expect(wordAt(dataPte)).toBe(original);
    expect(bus.stores).toEqual([]);
    expect({ ...hart["csrs"] }).toEqual(csrs);
    expect(hart.x).toEqual(registers);
    expect(hart.instret).toBe(retired);
    expect(hart.pc).toBe(code);
  });

  it("does not touch a device when the page table points to MMIO", () => {
    const { hart, bus, pte, enter } = fixture();
    const mmio = 0x1000_0000;
    pte(rootPte(code), mmio, valid);
    enter("S");
    const load = bus.load.bind(bus);
    const readDevice = vi.fn();
    vi.spyOn(bus, "load").mockImplementation((address, size, kind) => {
      if (address === leafPte(mmio, code)) {
        if (kind === "page-table") throw new BusError(address, "load");
        readDevice();
        return 0;
      }
      return load(address, size, kind);
    });

    expect(hart.debugTranslate(code)).toBeUndefined();
    expect(hart.debugWalkTranslation(code, "fetch")).toMatchObject({
      steps: [
        { level: 1, pteAddress: rootPte(code), nextTable: mmio },
        { level: 0, pteAddress: leafPte(mmio, code) },
      ],
      outcome: { kind: "fault", reason: "pte-unreadable", cause: 1 },
    });
    expect(readDevice).not.toHaveBeenCalled();
  });

  it("uses physical addresses for M-mode fetches even with MPRV and Sv32 enabled", () => {
    const { hart, bus, csr } = fixture();
    csr(0x300, mprv | (1 << 11));
    bus.loads.length = 0;

    expect(hart.debugTranslate(code)).toBe(code);
    expect(bus.loads).toEqual([]);
  });
});

describe("Sv32 walk inspection", () => {
  describe.each(["S", "U"] as const)("%s-mode", (mode) => {
    const cases = [
      ["fetch", false],
      ["load", false],
      ["store", false],
      ["fetch", true],
      ["load", true],
      ["store", true],
    ] as const;

    it.each(cases)("matches a guest %s with megapage=%s", (access, megapage) => {
      const f = fixture(execute | (mode === "U" ? user : 0));
      const { hart, bus, pte, wordAt, put, enter, guest } = f;
      const leaf = megapage ? rootPte(data) : dataPte;
      const physical = megapage ? data & 0x3f_ffff : dataPhysical;
      const global = 1 << 5;
      pte(
        leaf,
        megapage ? 0 : physical,
        valid | read | write | execute | global | (mode === "U" ? user : 0),
      );
      const setRegister = encodeI(0x13, 0, 3, 0, 21);
      put(physical, access === "fetch" ? setRegister : 21);
      enter(mode);

      const initial = wordAt(leaf);
      const memory = bus.bytes.slice();
      const registers = hart.x.slice();
      const csrs = snapshotCsrs(hart);
      const attempts = hart.getAttemptCount();
      const retired = hart.instret;
      const waiting = hart.waiting;
      bus.loads.length = 0;

      const walk = hart.debugWalkTranslation(data, access)!;
      expect(walk).toMatchObject({
        address: data,
        access,
        mode: "Sv32",
        rootPpn: root / 4096,
        privilege: mode === "U" ? 0 : 1,
        pagedPrivilege: mode === "U" ? 0 : 1,
        outcome: {
          kind: "translated",
          address: physical,
          megapage,
          setAccessed: true,
          setDirty: access === "store",
        },
      });
      expect(walk.steps.map(({ pteAddress }) => pteAddress)).toEqual(
        megapage ? [rootPte(data)] : [rootPte(data), dataPte],
      );
      if (!megapage) {
        expect(walk.steps[0]).toMatchObject({
          level: 1,
          nextTable: dataTable,
          pte: { value: wordAt(rootPte(data)) },
        });
      }
      expect(walk.steps.at(-1)).toEqual({
        level: megapage ? 1 : 0,
        pteAddress: leaf,
        pte: {
          value: initial,
          ppn: megapage ? 0 : physical >>> 12,
          flags: {
            V: true,
            R: true,
            W: true,
            X: true,
            U: mode === "U",
            G: true,
            A: false,
            D: false,
          },
        },
      });
      expect(bus.loads).toEqual(
        walk.steps.map(({ pteAddress }) => ({ address: pteAddress, size: 4, kind: "page-table" })),
      );
      expect(bus.stores).toEqual([]);
      expect(bus.bytes).toEqual(memory);
      expect(hart.x).toEqual(registers);
      expect(snapshotCsrs(hart)).toEqual(csrs);
      expect(hart.privilege).toBe(walk.privilege);
      expect(hart.waiting).toBe(waiting);
      expect(hart.pc).toBe(code);
      expect(hart.getAttemptCount()).toBe(attempts);
      expect(hart.instret).toBe(retired);
      expect(hart.debugTranslate(data, access)).toBe(physical);

      if (access === "fetch") {
        hart.pc = data;
        hart.step();
        expect(hart.pc).toBe(data + 4);
      } else {
        guest(access === "load" ? lw : sw);
        expect(hart.pc).toBe(code + 4);
      }
      if (access === "store") expect(wordAt(physical)).toBe(source);
      else expect(hart.x[3]).toBe(21);
      expect(wordAt(leaf)).toBe(initial | accessed | (access === "store" ? dirty : 0));
      expect(hart.debugWalkTranslation(data, access)?.outcome).toMatchObject({
        setAccessed: false,
        setDirty: false,
      });
    });
  });

  it.each([
    ["S", "load", 0, 0, "invalid-pte", 13],
    ["S", "store", valid | write, 0, "write-without-read", 15],
    ["S", "load", valid | accessed, 0, "reserved-pointer-flags", 13],
    ["S", "load", valid, 0, "pointer-at-last-level", 13],
    ["U", "fetch", valid | execute, 0, "user-needs-user-page", 12],
    ["S", "load", valid | read | user, 0, "sum-clear", 13],
    ["S", "fetch", valid | execute | user, sum, "supervisor-fetch-from-user-page", 12],
    ["S", "fetch", valid | read, mxr, "permission-denied", 12],
    ["S", "load", valid | execute, 0, "permission-denied", 13],
    ["S", "store", valid | execute, mxr, "permission-denied", 15],
  ] as const)(
    "reports %s-mode %s flags %i status %i as %s",
    (mode, access, flags, status, reason, cause) => {
      const { hart, bus, pte, enter } = fixture();
      pte(dataPte, dataPhysical, flags);
      enter(mode, status);

      const walk = hart.debugWalkTranslation(data, access);
      expect(walk?.outcome).toEqual({ kind: "fault", reason, cause });
      expect(walk?.steps).toHaveLength(2);
      expect(bus.stores).toEqual([]);
    },
  );

  it("shows what permits an S-mode load from an executable-only user page", () => {
    const { hart, pte, enter } = fixture();
    pte(dataPte, dataPhysical, valid | execute | user);
    enter("S", sum | mxr);

    expect(hart.debugWalkTranslation(data, "load")).toMatchObject({
      sum: true,
      mxr: true,
      outcome: { kind: "translated", address: dataPhysical },
    });
  });

  it.each([
    ["misaligned-megapage", dataPhysical, 13],
    ["pte-address-width", aboveBus + dataTable, 5],
    ["physical-address-width", aboveBus, 5],
  ] as const)("reports %s while preserving full physical addresses", (reason, target, cause) => {
    const { hart, pte, enter } = fixture();
    pte(rootPte(data), target, reason === "pte-address-width" ? valid : valid | read);
    enter("S");

    const walk = hart.debugWalkTranslation(data, "load")!;
    expect(walk.outcome).toEqual({ kind: "fault", reason, cause });
    if (reason === "pte-address-width") {
      expect(walk.steps[1]).toEqual({ level: 0, pteAddress: aboveBus + dataPte });
    } else {
      expect(walk.steps).toHaveLength(1);
    }
  });

  it.each([
    ["S", 1 << 11, 0, 1],
    ["U", 0, user, 0],
  ] as const)(
    "uses MPP=%s for MPRV data walks while M-mode fetch stays physical",
    (_mode, mpp, pageFlags, pagedPrivilege) => {
      const { hart, bus, csr, pte, machine } = fixture();
      pte(dataPte, dataPhysical, valid | read | write | pageFlags);
      csr(0x300, mprv | mpp);
      bus.loads.length = 0;

      expect(hart.debugWalkTranslation(data, "fetch")).toMatchObject({
        mode: "Sv32",
        mprv: true,
        privilege: 3,
        pagedPrivilege: undefined,
        steps: [],
        outcome: { kind: "physical", reason: "machine", address: data },
      });
      expect(bus.loads).toEqual([]);
      for (const [access, instruction] of [
        ["load", lw],
        ["store", sw],
      ] as const) {
        expect(hart.debugWalkTranslation(data, access)).toMatchObject({
          privilege: 3,
          pagedPrivilege,
          outcome: { kind: "translated", address: dataPhysical },
        });
        machine(instruction, data);
        expect(hart.pc).toBe(machinePc + 4);
      }
      csr(0x300, mprv | (3 << 11));
      expect(hart.debugWalkTranslation(data, "store")?.outcome).toEqual({
        kind: "physical",
        reason: "machine",
        address: data,
      });
      csr(0x300, 1 << 11);
      expect(hart.debugWalkTranslation(data, "load")?.outcome).toEqual({
        kind: "physical",
        reason: "machine",
        address: data,
      });
    },
  );

  it("uses a physical address in Bare mode without reading the bus", () => {
    const { hart, bus, csr, enter } = fixture();
    csr(0x180, 0);
    enter("S");
    bus.loads.length = 0;

    expect(hart.debugWalkTranslation(data, "load")).toMatchObject({
      mode: "Bare",
      rootPpn: 0,
      privilege: 1,
      steps: [],
      outcome: { kind: "physical", reason: "bare", address: data },
    });
    expect(hart.debugWalkTranslation(-1, "load")).toBeUndefined();
    expect(bus.loads).toEqual([]);
  });
});

describe("virtual memory inspection", () => {
  const nextPage = ((data & ~0xfff) >>> 0) + 0x1000;
  const readStart = nextPage - 2;
  const firstPhysical = dataPhysical & ~0xfff;

  it.each([true, false])(
    "reads across noncontiguous U pages from S-mode with direct RAM=%s",
    (direct) => {
      const { hart, bus, pte, enter } = fixture(execute, direct);
      pte(dataPte, firstPhysical, valid | read | user);
      pte(leafPte(dataTable, nextPage), sparePage, valid | read | user);
      bus.bytes.set([0x11, 0x82], firstPhysical + 0xffe - bus.base);
      bus.bytes.set([0x33, 0x44], sparePage - bus.base);
      enter("S"); // SUM is clear.
      const memory = bus.bytes.slice();
      const csrs = snapshotCsrs(hart);
      const attempts = hart.getAttemptCount();
      const retired = hart.instret;
      const buffer = new Uint8Array(6).fill(0xff);

      expect(hart.debugReadVirtualMemory(readStart, buffer, 1)).toBe(0);
      expect(buffer).toEqual(new Uint8Array(6).fill(0xff));
      expect(hart.debugReadVirtualMemory(readStart, buffer.subarray(1, 5), 0)).toBe(4);
      expect([...buffer]).toEqual([0xff, 0x11, 0x82, 0x33, 0x44, 0xff]);
      expect(bus.bytes).toEqual(memory);
      expect(bus.stores).toEqual([]);
      expect({ ...hart["csrs"] }).toEqual(csrs);
      expect(hart.pc).toBe(code);
      expect(hart.privilege).toBe(1);
      expect(hart.instret).toBe(retired);
      expect(hart.getAttemptCount()).toBe(attempts);
    },
  );

  it.each([
    ["unmapped", 0, 0],
    ["execute-only with MXR clear", sparePage, valid | execute | user],
    ["supervisor-only", sparePage, valid | read],
    ["outside RAM", unmappedPage, valid | read | user],
  ] as const)("stops at a second page that is %s", (_name, target, flags) => {
    const { hart, bus, pte, enter } = fixture();
    pte(dataPte, firstPhysical, valid | read | user);
    pte(leafPte(dataTable, nextPage), target, flags);
    bus.bytes.set([0x11, 0x82], firstPhysical + 0xffe - bus.base);
    enter("S");
    bus.loads.length = 0;
    const buffer = new Uint8Array(4).fill(0xff);

    expect(hart.debugReadVirtualMemory(readStart, buffer, 0)).toBe(2);
    expect([...buffer]).toEqual([0x11, 0x82, 0xff, 0xff]);
    expect(bus.loads.every(({ kind }) => kind === "page-table")).toBe(true);
    expect(bus.stores).toEqual([]);
  });

  it("leaves MMIO untouched when a readable PTE points to a device", () => {
    const { hart, bus, pte, enter } = fixture();
    const mmio = 0x1000_0000;
    pte(dataPte, mmio, valid | read | user);
    enter("S");
    const load = bus.load.bind(bus);
    const readDevice = vi.fn(() => 0x12);
    vi.spyOn(bus, "load").mockImplementation((address, size, kind) => {
      if (address >= mmio && address < mmio + 0x1000) {
        if (kind === "page-table") throw new BusError(address, "load");
        return readDevice();
      }
      return load(address, size, kind);
    });
    const buffer = new Uint8Array([0xff]);

    expect(hart.debugReadVirtualMemory(data, buffer, 0)).toBe(0);
    expect(buffer[0]).toBe(0xff);
    expect(readDevice).not.toHaveBeenCalled();
  });

  it("uses SUM and MXR for supervisor inspection loads", () => {
    const { hart, pte, enter } = fixture();
    pte(dataPte, dataPhysical, valid | execute | user);
    enter("S", sum | mxr);
    const buffer = new Uint8Array(1);

    expect(hart.debugReadVirtualMemory(data, buffer, 1)).toBe(1);
    expect(buffer[0]).toBe(21);
  });

  it("rejects destination views that overlap RAM or registers", () => {
    const bus = new FakeBus();
    const hart = new Hart(bus, bus);
    bus.bytes.set([1, 2, 3, 4, 5]);
    const memory = bus.bytes.slice();

    expect(hart.debugReadVirtualMemory(bus.base, bus.bytes.subarray(1, 5), 0)).toBe(0);
    expect(hart.debugReadVirtualMemory(bus.base, new Uint8Array(hart.x.buffer, 4, 4), 0)).toBe(0);
    expect(bus.bytes).toEqual(memory);
    expect(hart.x[1]).toBe(0);
    expect(bus.loads).toEqual([]);
  });

  it("reads physical RAM in Bare mode and stops at the end of the address space", () => {
    const bus = new FakeBus(0xffff_fffe, 2);
    const hart = new Hart(bus, bus);
    bus.bytes.set([0x12, 0x34]);
    const buffer = new Uint8Array(3).fill(0xff);

    expect(hart.debugReadVirtualMemory(bus.base, new Uint8Array(0), 0)).toBe(0);
    expect(hart.debugReadVirtualMemory(-1, buffer, 0)).toBe(0);
    expect(hart.debugReadVirtualMemory(bus.base, buffer, 0)).toBe(2);
    expect([...buffer]).toEqual([0x12, 0x34, 0xff]);
    expect(bus.loads).toEqual([]);
  });
});

describe("Sv32 traps", () => {
  const accessCases = [
    ["fetch", nop, 12, 1],
    ["load", lw, 13, 5],
    ["store", sw, 15, 7],
    ["LR", lr, 13, 5],
    ["SC", sc, 15, 7],
    ["AMO", amo, 15, 7],
  ] as const;

  describe.each(accessCases)("%s", (access, word, pageCause, busCause) => {
    const epc = access === "fetch" ? data : code;
    const attempt = ({ hart, guest }: ReturnType<typeof fixture>) => {
      if (access === "fetch") {
        hart.pc = data;
        hart.step();
      } else {
        guest(word);
      }
    };

    it.each(["M", "S"] as const)("reports an invalid PTE to %s-mode", (destination) => {
      const f = fixture();
      f.put(dataPte, 0);
      if (destination === "S") f.csr(0x302, 1 << pageCause);
      f.enter("S");
      const retired = f.hart.instret;
      f.hart.x[3] = 99;
      attempt(f);
      expect(f.hart.instret).toBe(retired);
      expect(f.hart.x[3]).toBe(99);
      f.expectTrap(destination, epc, pageCause, data);
    });

    it("reports a failed page-table read with the original access cause and address", () => {
      const f = fixture();
      f.pte(rootPte(data), unmappedPage, valid);
      f.enter("S");
      attempt(f);
      expect(f.bus.loads).toContainEqual({
        address: leafPte(unmappedPage, data),
        size: 4,
        kind: "page-table",
      });
      f.expectTrap("M", epc, busCause, data);
    });

    it.each(["non-leaf", "leaf"] as const)(
      "rejects a %s PPN above the bus address width",
      (level) => {
        const f = fixture();
        if (level === "non-leaf") f.pte(rootPte(data), aboveBus + dataTable, valid);
        else f.pte(dataPte, aboveBus + dataPhysical, valid | read | write | execute);
        f.enter("S");
        attempt(f);
        if (level === "non-leaf") {
          expect(f.bus.loads).not.toContainEqual({ address: dataPte, size: 4, kind: "page-table" });
        }
        f.expectTrap("M", epc, busCause, data);
      },
    );
  });

  it("rejects a root PPN above the bus address width without reading its low alias", () => {
    const { hart, bus, csr, enter, expectTrap } = fixture();
    csr(0x180, 0x8000_0000 + (aboveBus + root) / 4096);
    enter("S");
    hart.step();
    expect(bus.loads).toEqual([]);
    expectTrap("M", code, 1, code);
  });

  it.each([
    ["misaligned megapage", rootPte(data), dataPhysical, valid | read],
    ["write-only PTE", dataPte, dataPhysical, valid | write],
    ["pointer at last level", dataPte, dataTable, valid],
    ["non-leaf with A set", rootPte(data), dataTable, valid | accessed],
  ] as const)("rejects a %s", (_name, address, target, flags) => {
    const { pte, enter, guest, expectTrap } = fixture();
    pte(address, target, flags);
    enter("S");
    guest(lw);
    expectTrap("M", code, 13, data);
  });

  it("reports an A/D update failure as the original access fault", () => {
    const { bus, wordAt, enter, guest, expectTrap } = fixture();
    const initialPte = wordAt(dataPte);
    enter("S");
    guest(nop); // Set the instruction PTE's A bit before blocking the update.
    const failStore = vi.spyOn(bus, "store").mockImplementation((address) => {
      throw new BusError(address, "store");
    });
    guest(lw);
    expect(failStore).toHaveBeenCalledWith(dataPte, 4, initialPte | accessed, "page-table");
    expect(wordAt(dataPte)).toBe(initialPte);
    expectTrap("M", code, 5, data);
  });

  it("reports the virtual address when the translated AMO read faults", () => {
    const { pte, enter, guest, expectTrap } = fixture();
    pte(dataPte, unmappedPage, valid | read | write | accessed | dirty);
    enter("S");
    guest(amo);
    expectTrap("M", code, 7, data);
  });
});

describe("Sv32 word atomics", () => {
  it("traps when an SC without a reservation translates to an unmapped word", () => {
    const { hart, bus, pte, enter, guest, expectTrap } = fixture(execute | accessed);
    pte(dataPte, unmappedPage, valid | read | write | accessed | dirty);
    enter("S");
    const retired = hart.instret;
    hart.x[3] = 99;
    guest(sc);

    expect(hart.x[3]).toBe(99);
    expect(hart.instret).toBe(retired);
    expect(bus.loads).toEqual(
      [rootPte(code), codePte, rootPte(data), dataPte].map((address) => ({
        address,
        size: 4,
        kind: "page-table",
      })),
    );
    expect(bus.stores).toEqual([]);
    expectTrap("M", code, 7, data);
  });

  it("uses the physical word for LR/SC reservations and the AMO data access", () => {
    const { hart, pte, wordAt, enter, guest } = fixture();
    const alias = data + 0x1000;
    pte(leafPte(dataTable, alias), dataPhysical, valid | read | write);
    enter("S");

    guest(lr);
    expect(hart.x[3]).toBe(21);
    expect(wordAt(dataPte) & (accessed | dirty)).toBe(accessed);
    guest(sc, alias);
    expect(hart.x[3]).toBe(0);
    expect(wordAt(dataPhysical)).toBe(source);
    expect(wordAt(leafPte(dataTable, alias)) & (accessed | dirty)).toBe(accessed | dirty);
    guest(amo);
    expect(hart.x[3]).toBe(source);
    expect(wordAt(dataPhysical)).toBe(source * 2);
    expect(wordAt(dataPte) & (accessed | dirty)).toBe(accessed | dirty);
  });

  it("fails SC when the same virtual address maps a different physical word", () => {
    const { hart, pte, wordAt, enter, guest } = fixture();
    enter("S");
    guest(lr);

    pte(dataPte, sparePage, valid | read | write);
    guest(0x12000073); // sfence.vma
    guest(sc);
    expect(hart.x[3]).toBe(1);
    expect(wordAt(sparePage + 0xa0)).toBe(0);
    expect(wordAt(dataPhysical)).toBe(21);
  });
});
