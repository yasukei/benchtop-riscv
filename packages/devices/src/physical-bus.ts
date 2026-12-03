import { BusError } from "@benchtop-riscv/core";
import type { AccessSize, Bus, BusAccessKind, Device } from "@benchtop-riscv/core";
import { validateRegion } from "./memory-region.js";
import { Ram } from "./ram.js";

interface Region {
  readonly base: number;
  readonly end: number;
  readonly device: Device;
}

/** Routes physical accesses to non-overlapping, memory-mapped devices. */
export class PhysicalBus implements Bus {
  private readonly regions: Region[] = [];

  map(base: number, device: Device): void {
    validateRegion(base, device.size);
    const end = base + device.size;
    for (const region of this.regions) {
      if (base < region.end && end > region.base) {
        throw new RangeError("Device region overlaps an existing mapping");
      }
    }
    this.regions.push({ base, end, device });
  }

  load(address: number, size: AccessSize, kind?: BusAccessKind): number {
    const region = this.findRegion(address, size, "load", kind);
    return region.device.load(address - region.base, size);
  }

  store(address: number, size: AccessSize, value: number, kind?: BusAccessKind): void {
    const region = this.findRegion(address, size, "store", kind);
    region.device.store(address - region.base, size, value);
  }

  checkStoreMapping(address: number, size: AccessSize): void {
    this.findRegion(address, size, "store", undefined);
  }

  private findRegion(
    address: number,
    size: AccessSize,
    access: "load" | "store",
    kind: BusAccessKind | undefined,
  ): Region {
    if (Number.isInteger(address) && address >= 0 && address <= 0xffff_ffff) {
      for (const region of this.regions) {
        if (address >= region.base && address + size <= region.end) {
          if (kind === "page-table" && !(region.device instanceof Ram)) break;
          return region;
        }
      }
    }
    throw new BusError(address, access);
  }
}
