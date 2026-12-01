import { expect, it } from "vitest";
import { MachineInterrupt, SupervisorInterrupt } from "@benchtop-riscv/core";
import { PhysicalBus, Plic, Ram } from "@benchtop-riscv/devices";
import { Hart } from "@benchtop-riscv/riscv";
import { encodeI, encodeS } from "../../packages/riscv/src/encoding.test-support.js";

const ramBase = 0x8000_0000;
const plicBase = 0x0c00_0000;
const deviceBase = 0x1000_0000;
const trapOffset = 0x40;
const sourceId = 10;
const writeCsr = (address: number, rs: number) => encodeI(0x73, 1, 0, rs, address);
const readCsr = (rd: number, address: number) => encodeI(0x73, 2, rd, 0, address);

it.each([
  ["M", MachineInterrupt.MEIP, 0x002000, 0x200004, 0x342, 0x341],
  ["S", SupervisorInterrupt.SEIP, 0x002080, 0x201004, 0x142, 0x141],
] as const)(
  "takes a PLIC interrupt in %s-mode on the attempt after a device MMIO write",
  (mode, cause, enable, claim, causeCsr, epcCsr) => {
    const bus = new PhysicalBus();
    const ram = new Ram(ramBase, 256);
    bus.map(ram.base, ram);
    const hart = new Hart(bus, ram);
    const interrupt = hart.connectInterruptSource(() => {});
    const plic = new Plic(plicBase, interrupt);
    bus.map(plic.base, plic);
    const line = plic.source(sourceId);
    bus.map(deviceBase, {
      size: 4,
      load: () => 0,
      store: (_offset, _size, value) => line.setLevel(value !== 0),
    });

    bus.store(plicBase + 4 * sourceId, 4, 1);
    bus.store(plicBase + enable, 4, 1 << sourceId);
    hart.reset(ramBase);
    hart.x[1] = 1 << cause;
    hart.x[2] = ramBase + trapOffset;
    hart.x[3] = deviceBase;
    hart.x[4] = plicBase + claim;
    hart.x[5] = 1;
    hart.x[6] = mode === "M" ? 1 << 3 : (1 << 11) | (1 << 1); // MIE or MPP=S with SIE.

    const setup =
      mode === "M"
        ? [writeCsr(0x305, 2), writeCsr(0x304, 1), writeCsr(0x300, 6)]
        : [
            writeCsr(0x105, 2),
            writeCsr(0x303, 1),
            writeCsr(0x304, 1),
            writeCsr(0x341, 7),
            writeCsr(0x300, 6),
            0x3020_0073, // mret into S-mode.
          ];
    const triggerOffset = setup.length * 4;
    hart.x[7] = ramBase + triggerOffset;
    const guest = [
      ...setup,
      encodeS(2, 3, 5, 0), // Assert the fake device's line.
      encodeI(0x13, 0, 13, 0, 1), // The interrupt must be taken before this instruction.
    ];
    guest.forEach((instruction, index) => ram.store(index * 4, 4, instruction));
    const handler = [
      readCsr(10, causeCsr),
      readCsr(11, epcCsr),
      encodeI(0x03, 2, 12, 4, 0), // Claim the source.
    ];
    handler.forEach((instruction, index) => ram.store(trapOffset + index * 4, 4, instruction));

    const guestAttempts = setup.length + 1;
    expect(hart.run(guestAttempts + 1 + handler.length)).toEqual({ kind: "budget" });
    expect(hart.instret).toBe(guestAttempts + handler.length);
    expect(hart.x[10]! >>> 0).toBe(0x8000_0000 + cause);
    expect(hart.x[11]! >>> 0).toBe(ramBase + triggerOffset + 4);
    expect(hart.x[12]).toBe(sourceId);
    expect(hart.x[13]).toBe(0);
    expect(hart.pc).toBe(ramBase + trapOffset + handler.length * 4);
  },
);
