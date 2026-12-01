import { describe, expect, it, vi } from "vitest";
import { Clint, PhysicalBus, Ram } from "@benchtop-riscv/devices";
import { Hart } from "@benchtop-riscv/riscv";
import { encodeI } from "../../packages/riscv/src/encoding.test-support.js";

describe("hart with real RAM and physical bus", () => {
  it.each([true, false])("runs a program with direct RAM enabled: %s", (direct) => {
    const bus = new PhysicalBus();
    const code = new Ram(0x1000, 128);
    const data = new Ram(0x2000, 32);
    bus.map(code.base, code);
    bus.map(data.base, data);
    // x1 = code base; x2 = data base; x3 = -128; misaligned stores and loads.
    const words = [
      0x000010b7, // lui x1, 0x1
      0x00002137, // lui x2, 0x2
      0xf8000193, // addi x3, x0, -128
      0x0430a0a3, // sw x3, 65(x1)
      0x0410a203, // lw x4, 65(x1)
      0x003110a3, // sh x3, 1(x2)
      0x00115283, // lhu x5, 1(x2): outside the RAM window
      0x00412023, // sw x4, 0(x2)
      0x00100073, // ebreak
    ];
    words.forEach((word, index) => code.store(index * 4, 4, word));
    const hart = new Hart(bus, direct ? code : undefined);
    hart.reset(code.base);
    expect(hart.run(8)).toEqual({ kind: "budget" });
    expect(hart.x[4]).toBe(-128);
    expect(hart.x[5]).toBe(0xff80);
    expect(code.load(65, 4)).toBe(0xffffff80);
    expect(data.load(0, 4)).toBe(0xffffff80);
    expect(hart.instret).toBe(8);
    expect(hart.step()).toEqual({ kind: "budget" });
    expect(hart.instret).toBe(8);
    expect(hart.pc).toBe(0);
  });

  it.each(["load", "store"])("preserves state when a %s crosses the RAM mapping", (access) => {
    const bus = new PhysicalBus();
    const ram = new Ram(0x1000, 16);
    bus.map(ram.base, ram);
    ram.store(0, 4, access === "load" ? 0x0000a103 : 0x0020a023); // lw x2, 0(x1) / sw x2, 0(x1)
    const hart = new Hart(bus, ram);
    hart.reset(ram.base);
    hart.x[1] = 0x100f;
    hart.x[2] = -1;
    expect(hart.run(1)).toEqual({ kind: "budget" });
    expect(hart.pc).toBe(0);
    expect(hart.instret).toBe(0);
    expect(hart.x[2]).toBe(-1);
    expect(ram.bytes[15]).toBe(0);
  });

  it("raises an access fault without touching MMIO during a page-table walk", () => {
    const bus = new PhysicalBus();
    const ram = new Ram(0x8000_0000, 0x1000);
    const hart = new Hart(bus, ram);
    const clintBase = 0x0200_0000;
    const timerOffset = 0x4000;
    const interrupt = hart.connectInterruptSource(() => clint.updateTimerInterrupt());
    const clint = new Clint(clintBase, 10n, interrupt);
    bus.map(ram.base, ram);
    bus.map(clint.base, clint);

    const pc = 0x84;
    const setupOffset = 0x100;
    const trapOffset = 0x200;
    const setup = [
      encodeI(0x73, 1, 0, 1, 0x180), // satp
      encodeI(0x73, 1, 0, 2, 0x300), // mstatus
      encodeI(0x73, 1, 0, 3, 0x341), // mepc
      encodeI(0x73, 1, 0, 4, 0x305), // mtvec
      0x30200073, // mret
    ];
    setup.forEach((word, index) => ram.store(setupOffset + index * 4, 4, word));
    ram.store(pc, 4, 0x00000013); // nop if the MMIO value were treated as a PTE
    ram.store(trapOffset, 4, encodeI(0x73, 2, 5, 0, 0x342)); // mcause
    ram.store(trapOffset + 4, 4, encodeI(0x73, 2, 6, 0, 0x343)); // mtval
    hart.reset(ram.base + setupOffset);
    clint.store(timerOffset, 4, 0x2000_000b); // Looks like an executable megapage with A clear.
    const readDevice = vi.spyOn(clint, "load");
    const writeDevice = vi.spyOn(clint, "store");
    hart.x[1] = 0x8000_0000 + (clint.base + timerOffset) / 4096;
    hart.x[2] = 1 << 11; // MPP=S
    hart.x[3] = pc;
    hart.x[4] = ram.base + trapOffset;

    hart.run(setup.length);
    expect(hart.pc).toBe(pc);
    hart.step();
    expect(hart.pc).toBe(ram.base + trapOffset);
    expect(hart.instret).toBe(setup.length);
    hart.run(2);
    expect(hart.x[5]).toBe(1);
    expect(hart.x[6]).toBe(pc);
    expect(readDevice).not.toHaveBeenCalled();
    expect(writeDevice).not.toHaveBeenCalled();
  });
});
