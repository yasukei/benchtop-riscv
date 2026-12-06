import { ObservedDevice } from "@benchtop-riscv/core";
import type {
  DeviceRegion,
  MachineObserver,
  StopReason,
  VirtDeviceSnapshot,
} from "@benchtop-riscv/core";
import { Clint, DeviceObservation, PhysicalBus, Plic, Ram, Uart } from "@benchtop-riscv/devices";
import { parseElf } from "@benchtop-riscv/elf";
import { Hart } from "@benchtop-riscv/riscv";
import { createVirtDtb } from "./virt-dtb.js";

const ramBase = 0x8000_0000;
const superpageSize = 4 * 1024 * 1024;
const kernelBase = ramBase + superpageSize;
const defaultRamSize = 128 * 1024 * 1024;
const defaultDtbGrowthMargin = 16 * 1024;
const attemptsPerTick = 10n;
const virtualAttemptsPerSecond = 100_000_000n;
const uartInterruptSource = 10;

export interface VirtBoardOptions {
  readonly ramSize?: number;
  readonly dtbGrowthMargin?: number;
  readonly observer?: MachineObserver;
  /** Runs during UART MMIO. May queue input, but may not load, reset or run the board. */
  readonly onTransmit?: (byte: number) => void;
}

export interface VirtBootImages {
  readonly firmware: {
    readonly format: "raw" | "elf";
    readonly bytes: Uint8Array;
    /** Bytes from RAM base through the end of the firmware's runtime allocation. */
    readonly runtimeSize: number;
  };
  readonly kernel: Uint8Array;
  readonly initramfs?: Uint8Array;
  readonly bootargs: string;
}

export type { VirtDeviceSnapshot } from "@benchtop-riscv/core";

export interface VirtBoard {
  readonly hart: Hart;
  readonly virtualAttemptsPerSecond: bigint;
  readonly attemptCount: bigint;
  readonly waiting: boolean;
  /** The earliest device deadline as an absolute attempt count. */
  readonly nextDeadline: bigint | undefined;
  load(images: VirtBootImages): void;
  /** Restore the last successfully loaded images, boot registers and device state. */
  reset(): void;
  inspectDevices(): VirtDeviceSnapshot;
  /** Inspect an aligned RAM word; undefined if the address is unreadable. */
  readWord(address: number): number | undefined;
  /** Queue UART receive bytes and return the number accepted. */
  pushInput(bytes: Uint8Array): number;
  /** Counts instruction attempts, including traps that do not retire an instruction. */
  run(budget: number): StopReason;
}

interface RamWrite {
  readonly address: number;
  readonly bytes: Uint8Array;
}

interface BootImage {
  readonly entry: number;
  readonly dtbAddress: number;
  readonly infoAddress: number;
  readonly writes: readonly RamWrite[];
}

function prepareFirmware(firmware: VirtBootImages["firmware"]): {
  entry: number;
  writes: RamWrite[];
} {
  const { bytes: source, format, runtimeSize } = firmware;
  const firmwareCapacity = kernelBase - ramBase;
  if (!Number.isSafeInteger(runtimeSize) || runtimeSize <= 0 || runtimeSize > firmwareCapacity) {
    throw new RangeError("Firmware runtime footprint must fit below the kernel");
  }
  if (source.byteLength === 0 || source.byteLength > firmwareCapacity) {
    throw new RangeError("Firmware file must fit below the kernel");
  }
  // Keep an owned copy so future resets replay the exact bytes we validate.
  const bytes = new Uint8Array(source);
  if (bytes.length > firmwareCapacity)
    throw new RangeError("Firmware file must fit below the kernel");
  if (format === "raw") {
    if (bytes.length < 4 || bytes.length > runtimeSize) {
      throw new RangeError("Raw firmware must have an entry instruction and fit its footprint");
    }
    return { entry: ramBase, writes: [{ address: ramBase, bytes }] };
  }
  if (format !== "elf") throw new RangeError("Firmware format must be raw or ELF");

  const elf = parseElf(bytes, { allowDynamic: true });
  // An empty PT_LOAD occupies no memory, regardless of its physical address.
  const segments = elf.segments
    .filter(({ memSize }) => memSize > 0)
    .sort((left, right) => left.paddr - right.paddr);
  const first = segments[0];
  if (first === undefined) throw new RangeError("Firmware ELF has no nonempty loadable segments");

  const isDynamic = elf.type === "ET_DYN";
  if (!isDynamic && first.paddr !== ramBase) {
    throw new RangeError("Fixed-address firmware ELF must start at RAM base");
  }
  // OpenSBI applies its own relocations once the hart starts.
  const loadBias = ramBase - first.paddr;
  const writes: RamWrite[] = [];
  let entry: number | undefined;
  let end = ramBase;
  for (const segment of segments) {
    const address = segment.paddr + loadBias;
    if (address < end) throw new RangeError("Firmware ELF loadable segments overlap");
    end = address + segment.memSize;
    if (end > ramBase + runtimeSize) {
      throw new RangeError("Firmware ELF segment exceeds its runtime footprint");
    }

    const entryOffset = elf.entry - segment.vaddr;
    if (
      (segment.flags & 1) !== 0 &&
      entryOffset >= 0 &&
      entryOffset + 4 <= segment.fileBytes.length
    ) {
      if (entry !== undefined) throw new RangeError("Firmware ELF entry matches multiple segments");
      entry = address + entryOffset;
    }
    writes.push({ address, bytes: segment.fileBytes });
  }
  if (entry === undefined || entry % 4 !== 0) {
    throw new RangeError("Firmware ELF entry must be aligned in executable file bytes");
  }
  return { entry, writes };
}

function alignUp(address: number, alignment: number): number {
  return Math.ceil(address / alignment) * alignment;
}

function kernelRuntimeSize(bytes: Uint8Array, available: number): number {
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    header.byteLength < 64 ||
    header.getUint32(56, true) !== 0x0543_5352 || // magic2, "RSC\x05"
    header.getUint32(32, true) < 2 ||
    header.getUint32(32, true) >= 0x1_0000 ||
    (header.getUint32(24, true) & 1) !== 0 // Big-endian image.
  ) {
    throw new RangeError(
      "Expected a little-endian RISC-V Linux Image header (version 0.2 or later 0.x)",
    );
  }

  const size = header.getBigUint64(16, true); // image_size includes BSS and early page tables.
  if (size < BigInt(bytes.length)) throw new RangeError("Kernel file exceeds its image_size");
  if (size > BigInt(available)) throw new RangeError("Kernel image_size exceeds RAM");
  return Number(size);
}

class VirtBoardImpl implements VirtBoard {
  readonly hart: Hart;
  readonly virtualAttemptsPerSecond = virtualAttemptsPerSecond;
  private readonly ram: Ram;
  private readonly clint: Clint;
  private readonly plic: Plic;
  private readonly uart: Uart;
  private readonly regions: readonly DeviceRegion[];
  private readonly dtbGrowthMargin: number;
  private bootImage: BootImage | undefined;
  private transmitting = false;

  constructor(options: VirtBoardOptions) {
    this.dtbGrowthMargin = options.dtbGrowthMargin ?? defaultDtbGrowthMargin;
    if (!Number.isSafeInteger(this.dtbGrowthMargin) || this.dtbGrowthMargin < 0) {
      throw new RangeError("DTB growth margin must be a nonnegative safe integer");
    }
    this.ram = new Ram(ramBase, options.ramSize ?? defaultRamSize);

    const bus = new PhysicalBus();
    bus.map(this.ram.base, this.ram);
    this.hart = new Hart(bus, this.ram);
    this.hart.connectObserver(options.observer);
    const observation = options.observer
      ? new DeviceObservation(options.observer, () => this.attemptCount)
      : undefined;
    this.clint = new Clint(
      0x0200_0000,
      attemptsPerTick,
      this.hart.connectInterruptSource(() => this.clint.updateTimerInterrupt()),
      observation,
    );
    this.plic = new Plic(
      0x0c00_0000,
      this.hart.connectInterruptSource(() => {}),
      observation,
    );
    this.uart = new Uart(
      0x1000_0000,
      this.plic.source(uartInterruptSource),
      (byte) => {
        this.transmitting = true;
        try {
          options.onTransmit?.(byte);
        } finally {
          this.transmitting = false;
        }
      },
      observation && { sink: observation, source: uartInterruptSource },
    );
    bus.map(this.clint.base, this.clint);
    bus.map(this.plic.base, this.plic);
    bus.map(this.uart.base, this.uart);
    this.hart.connectTimeSource(this.clint);
    this.regions = [
      { device: "ram", base: this.ram.base, size: this.ram.size },
      { device: ObservedDevice.Clint, base: this.clint.base, size: this.clint.size },
      { device: ObservedDevice.Plic, base: this.plic.base, size: this.plic.size },
      { device: ObservedDevice.Uart, base: this.uart.base, size: this.uart.size },
    ];
  }

  get attemptCount(): bigint {
    return this.hart.getAttemptCount();
  }

  get waiting(): boolean {
    return this.hart.waiting;
  }

  get nextDeadline(): bigint | undefined {
    return this.hart.nextDeadline;
  }

  load(images: VirtBootImages): void {
    this.checkOutsideTransmit();
    this.bootImage = this.prepareBootImage(images);
    this.reset();
  }

  reset(): void {
    this.checkOutsideTransmit();
    const image = this.bootImage;
    this.ram.bytes.fill(0);
    if (image) {
      for (const { address, bytes } of image.writes) this.ram.bytes.set(bytes, address - ramBase);
    }

    // Reset the hart's attempt clock and interrupt lines before the devices reinitialize them.
    this.hart.reset(image?.entry ?? 0);
    this.clint.reset();
    this.uart.reset();
    this.plic.reset();

    if (image) {
      this.hart.x[10] = 0;
      this.hart.x[11] = image.dtbAddress;
      this.hart.x[12] = image.infoAddress;
    }
  }

  inspectDevices(): VirtDeviceSnapshot {
    const attemptCount = this.attemptCount;
    return {
      board: "virt",
      attemptCount,
      regions: this.regions,
      uartInterruptSource,
      clint: this.clint.inspect(attemptCount),
      plic: this.plic.inspect(),
      uart: this.uart.inspect(),
    };
  }

  readWord(address: number): number | undefined {
    if (
      !Number.isInteger(address) ||
      (address & 3) !== 0 ||
      address < ramBase ||
      address + 4 > ramBase + this.ram.size
    ) {
      return undefined;
    }
    return this.ram.load(address - ramBase, 4);
  }

  pushInput(bytes: Uint8Array): number {
    return this.uart.pushInput(bytes);
  }

  run(budget: number): StopReason {
    this.checkOutsideTransmit();
    return this.hart.run(budget);
  }

  private checkOutsideTransmit(): void {
    if (this.transmitting) {
      throw new Error("Cannot load, reset or run the virt board inside its UART transmit callback");
    }
  }

  private prepareBootImage(images: VirtBootImages): BootImage {
    const ramEnd = ramBase + this.ram.size;
    const { firmware, kernel, initramfs, bootargs } = images;
    const { entry, writes } = prepareFirmware(firmware);
    const available = ramEnd - kernelBase;
    if (kernel.byteLength > available) throw new RangeError("Kernel file does not fit in RAM");
    const kernelBytes = new Uint8Array(kernel);
    let cursor = kernelBase + kernelRuntimeSize(kernelBytes, available);
    writes.push({ address: kernelBase, bytes: kernelBytes });

    // All allocations advance in physical address order above the kernel's runtime end.
    const place = (name: string, size: number, alignment: number): number => {
      const address = alignUp(cursor, alignment);
      if (size > ramEnd - address) throw new RangeError(`${name} does not fit in RAM`);
      cursor = address + size;
      return address;
    };

    let initramfsBounds: { start: number; end: number } | undefined;
    if (initramfs?.length) {
      // Bound the source before allocating, then place the validated copy.
      if (initramfs.length > ramEnd - cursor) throw new RangeError("Initramfs does not fit in RAM");
      const bytes = new Uint8Array(initramfs);
      const address = place("Initramfs", bytes.length, 4096);
      initramfsBounds = { start: address, end: cursor };
      writes.push({ address, bytes });
    }

    const dtb = createVirtDtb({
      ram: this.ram,
      isa: "rv32ima_zicsr_zifencei",
      virtualAttemptsPerSecond,
      attemptsPerTick,
      clint: this.clint,
      plic: this.plic,
      uart: {
        base: this.uart.base,
        size: this.uart.size,
        clockFrequency: 3_686_400,
        interruptSource: uartInterruptSource,
      },
      bootargs,
      initramfs: initramfsBounds,
    });
    // RV32 Linux maps one 4 MiB superpage to read the DTB before setting up its final page tables.
    const dtbSize = dtb.length + this.dtbGrowthMargin;
    if (dtbSize > superpageSize) {
      throw new RangeError("DTB and growth margin exceed the Linux early mapping");
    }
    const dtbStart = alignUp(cursor, 8);
    if ((dtbStart % superpageSize) + dtbSize > superpageSize) {
      cursor = alignUp(dtbStart, superpageSize);
    }
    const dtbAddress = place("DTB and growth margin", dtbSize, 8);
    writes.push({ address: dtbAddress, bytes: dtb });

    const info = new Uint8Array(24);
    const view = new DataView(info.buffer);
    const fields = [0x4942_534f, 2, kernelBase, 1, 0, 0];
    fields.forEach((value, index) => view.setUint32(index * 4, value, true));
    const infoAddress = place("fw_dynamic_info", info.length, 8);
    writes.push({ address: infoAddress, bytes: info });

    return { entry, dtbAddress, infoAddress, writes };
  }
}

/** Single-hart RV32 board with QEMU virt device addresses and OpenSBI fw_dynamic boot. */
export function createVirtBoard(options: VirtBoardOptions = {}): VirtBoard {
  return new VirtBoardImpl(options);
}
