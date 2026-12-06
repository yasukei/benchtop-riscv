import { ObservedDevice } from "@benchtop-riscv/core";
import type {
  DeviceRegion,
  MachineObserver,
  StopReason,
  TestDeviceSnapshot,
} from "@benchtop-riscv/core";
import { Clint, DeviceObservation, Htif, PhysicalBus, Ram } from "@benchtop-riscv/devices";
import { findSymbol } from "@benchtop-riscv/elf";
import type { ElfFile } from "@benchtop-riscv/elf";
import { Hart } from "@benchtop-riscv/riscv";

const clintBase = 0x0200_0000;
const attemptsPerTick = 10n;
const ramBase = 0x8000_0000;
const defaultRamSize = 16 * 1024 * 1024;
const sliceSize = 10_000;
const budgetStop: StopReason = { kind: "budget" };

export type LoadErrorCode = "segment-outside-ram" | "entry-outside-segments" | "invalid-htif";

/** An ELF image cannot be placed on this board. */
export class LoadError extends Error {
  constructor(
    readonly code: LoadErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "LoadError";
  }
}

export type { TestDeviceSnapshot } from "@benchtop-riscv/core";

export interface TestBoard {
  readonly hart: Hart;
  load(elf: ElfFile): void;
  inspectDevices(): TestDeviceSnapshot;
  /** Inspect an aligned RAM word; undefined if the address is unreadable. */
  readWord(address: number): number | undefined;
  /** Counts instruction attempts, including traps that do not retire an instruction. */
  run(budget: number): StopReason;
}

class TestBoardImpl implements TestBoard {
  readonly hart: Hart;
  private readonly ram: Ram;
  private readonly clint: Clint;
  private htif: Htif | undefined;
  private readonly mappedRegions: readonly DeviceRegion[];
  private htifRegions: readonly DeviceRegion[] = [];

  constructor(ramSize: number, observer: MachineObserver | undefined) {
    this.ram = new Ram(ramBase, ramSize);
    const bus = new PhysicalBus();
    bus.map(ramBase, this.ram);
    this.hart = new Hart(bus, this.ram);
    this.hart.connectObserver(observer);
    const interrupt = this.hart.connectInterruptSource(() => this.clint.updateTimerInterrupt());
    const observation = observer
      ? new DeviceObservation(observer, () => interrupt.getAttemptCount())
      : undefined;
    this.clint = new Clint(clintBase, attemptsPerTick, interrupt, observation);
    bus.map(clintBase, this.clint);
    this.hart.connectTimeSource(this.clint);
    this.mappedRegions = [
      { device: "ram", base: this.ram.base, size: this.ram.size },
      { device: ObservedDevice.Clint, base: this.clint.base, size: this.clint.size },
    ];
  }

  load(elf: ElfFile): void {
    const ramEnd = ramBase + this.ram.size;
    for (const segment of elf.segments) {
      // Ordinary number arithmetic preserves an end beyond 2^32 for rejection.
      const end = segment.paddr + segment.memSize;
      if (
        !Number.isInteger(segment.paddr) ||
        !Number.isInteger(segment.memSize) ||
        segment.paddr < ramBase ||
        segment.memSize < segment.fileBytes.length ||
        end > ramEnd
      ) {
        throw new LoadError("segment-outside-ram", "Loadable segment does not fit in board RAM");
      }
    }
    // The hart starts in M-mode, where the ELF entry is a physical address.
    if (
      !elf.segments.some(
        (segment) => elf.entry >= segment.paddr && elf.entry < segment.paddr + segment.memSize,
      )
    ) {
      throw new LoadError(
        "entry-outside-segments",
        "Entry point is outside every loadable segment",
      );
    }

    const tohost = findSymbol(elf, "tohost");
    let htif: Htif | undefined;
    if (tohost !== undefined) {
      try {
        htif = new Htif(this.ram, tohost.value, findSymbol(elf, "fromhost")?.value);
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        throw new LoadError("invalid-htif", error.message);
      }
    }

    // Validate first, so a rejected image leaves the current program intact.
    this.ram.bytes.fill(0);
    for (const segment of elf.segments) {
      const offset = segment.paddr - ramBase;
      this.ram.bytes.set(segment.fileBytes, offset);
      this.ram.bytes.fill(0, offset + segment.fileBytes.length, offset + segment.memSize);
    }
    // Reset the hart's attempt clock before the CLINT establishes its new time anchor.
    this.hart.reset(elf.entry);
    this.clint.reset();
    this.htif = htif;
    const htifRegions: DeviceRegion[] = [];
    if (htif) {
      htifRegions.push({ device: "htif", base: htif.tohost, size: 8, register: "tohost" });
      const { fromhost } = htif;
      // The loader accepts a reserved fromhost symbol even if the word lies outside RAM.
      if (fromhost !== undefined && fromhost >= ramBase && fromhost + 8 <= ramEnd) {
        htifRegions.push({ device: "htif", base: fromhost, size: 8, register: "fromhost" });
      }
    }
    this.htifRegions = htifRegions;
  }

  inspectDevices(): TestDeviceSnapshot {
    const attemptCount = this.hart.getAttemptCount();
    return {
      board: "test",
      attemptCount,
      regions: [...this.mappedRegions, ...this.htifRegions],
      clint: this.clint.inspect(attemptCount),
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

  run(budget: number): StopReason {
    if (!Number.isSafeInteger(budget) || budget < 0) {
      throw new RangeError("Instruction budget must be a nonnegative safe integer");
    }
    let remaining = budget;
    while (remaining > 0) {
      const slice = Math.min(remaining, sliceSize);
      const stop = this.hart.run(slice);
      const halt = this.htif?.poll();
      if (halt !== undefined) return halt;
      if (stop.kind !== "budget") return stop;
      remaining -= slice;
    }
    return budgetStop;
  }
}

/** Bare-metal board with RAM, a CLINT and optional ELF-symbol HTIF. */
export function createTestBoard(options?: {
  ramSize?: number;
  observer?: MachineObserver;
}): TestBoard {
  return new TestBoardImpl(options?.ramSize ?? defaultRamSize, options?.observer);
}
