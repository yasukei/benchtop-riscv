import { MachineInterrupt, SupervisorInterrupt } from "@benchtop-riscv/core";
import { FdtNode, serializeDtb } from "./dtb.js";

interface MemoryRegion {
  readonly base: number;
  readonly size: number;
}

export interface VirtDtbDescription {
  readonly ram: MemoryRegion;
  readonly isa: string;
  /** Nominal instruction attempts per guest second, independent of host execution speed. */
  readonly virtualAttemptsPerSecond: bigint;
  /** Use the same attempts-per-tick ratio as the CLINT (ADR 0008). */
  readonly attemptsPerTick: bigint;
  readonly clint: MemoryRegion;
  readonly plic: MemoryRegion & { readonly sourceCount: number };
  readonly uart: MemoryRegion & {
    readonly clockFrequency: number;
    readonly interruptSource: number;
  };
  readonly bootargs: string;
  /** Physical bounds with an exclusive end. */
  readonly initramfs?: { readonly start: number; readonly end: number };
}

/** Describe the single-hart RV32 virt board using its actual memory map and wiring. */
export function createVirtDtb(board: VirtDtbDescription): Uint8Array {
  const cpuIntc = 1;
  const plicIntc = 2;
  const uartNode = `serial@${board.uart.base.toString(16)}`;

  if (board.attemptsPerTick <= 0n) throw new RangeError("Attempts per tick must be positive");
  const timebaseFrequency = board.virtualAttemptsPerSecond / board.attemptsPerTick;
  if (timebaseFrequency <= 0n || board.virtualAttemptsPerSecond % board.attemptsPerTick !== 0n) {
    throw new RangeError("The timebase must be a positive whole number of ticks per guest second");
  }
  if (
    !Number.isInteger(board.uart.interruptSource) ||
    board.uart.interruptSource < 1 ||
    board.uart.interruptSource > board.plic.sourceCount
  ) {
    throw new RangeError("UART interrupt source must be a nonzero PLIC source");
  }

  const root = new FdtNode()
    .cells("#address-cells", 1)
    .cells("#size-cells", 1)
    .strings("compatible", "benchtop-riscv,virt")
    .strings("model", "benchtop-riscv virt");

  const cpus = root
    .child("cpus")
    .cells("#address-cells", 1)
    .cells("#size-cells", 0)
    .cells("timebase-frequency", Number(timebaseFrequency));

  cpus
    .child("cpu@0")
    .strings("device_type", "cpu")
    .cells("reg", 0)
    .strings("compatible", "riscv")
    .strings("status", "okay")
    .strings("riscv,isa", board.isa)
    .strings("mmu-type", "riscv,sv32")
    .child("interrupt-controller")
    .strings("compatible", "riscv,cpu-intc")
    .flag("interrupt-controller")
    .cells("#address-cells", 0)
    .cells("#interrupt-cells", 1)
    .phandle(cpuIntc);

  root
    .child(`memory@${board.ram.base.toString(16)}`)
    .strings("device_type", "memory")
    .reg(board.ram.base, board.ram.size);

  const soc = root
    .child("soc")
    .strings("compatible", "simple-bus")
    .cells("#address-cells", 1)
    .cells("#size-cells", 1)
    .flag("ranges");

  soc
    .child(`clint@${board.clint.base.toString(16)}`)
    .strings("compatible", "riscv,clint0")
    .reg(board.clint.base, board.clint.size)
    .cells("interrupts-extended", cpuIntc, MachineInterrupt.MSIP, cpuIntc, MachineInterrupt.MTIP);

  soc
    .child(`interrupt-controller@${board.plic.base.toString(16)}`)
    .strings("compatible", "sifive,plic-1.0.0", "riscv,plic0")
    .reg(board.plic.base, board.plic.size)
    .flag("interrupt-controller")
    .cells("#interrupt-cells", 1)
    .cells("#address-cells", 0)
    .cells("riscv,ndev", board.plic.sourceCount)
    // Context 0 serves M-mode, then context 1 serves S-mode.
    .cells("interrupts-extended", cpuIntc, MachineInterrupt.MEIP, cpuIntc, SupervisorInterrupt.SEIP)
    .phandle(plicIntc);

  soc
    .child(uartNode)
    .strings("compatible", "ns16550a")
    .reg(board.uart.base, board.uart.size)
    .cells("clock-frequency", board.uart.clockFrequency)
    .cells("interrupt-parent", plicIntc)
    .cells("interrupts", board.uart.interruptSource);

  const chosen = root
    .child("chosen")
    .strings("bootargs", board.bootargs)
    .strings("stdout-path", `/soc/${uartNode}`);
  if (board.initramfs) {
    chosen
      .cells("linux,initrd-start", board.initramfs.start)
      .cells("linux,initrd-end", board.initramfs.end);
  }

  return serializeDtb(root);
}
