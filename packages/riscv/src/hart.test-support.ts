import { BusError } from "@benchtop-riscv/core";
import type { AccessSize, Bus, BusAccessKind } from "@benchtop-riscv/core";
import { Hart } from "./hart.js";

/** A single byte-backed test mapping; no dependency on the devices package. */
export class FakeBus implements Bus {
  readonly loads: { address: number; size: AccessSize; kind?: BusAccessKind }[] = [];
  readonly stores: { address: number; size: AccessSize; value: number; kind?: BusAccessKind }[] =
    [];
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly view: DataView<ArrayBuffer>;

  constructor(
    readonly base = 0x1000,
    size = 512,
  ) {
    this.bytes = new Uint8Array(size);
    this.view = new DataView(this.bytes.buffer);
  }

  load(address: number, size: AccessSize, kind?: BusAccessKind): number {
    this.loads.push({ address, size, kind });
    this.check(address, size, "load");
    const offset = address - this.base;
    if (size === 1) return this.view.getUint8(offset);
    if (size === 2) return this.view.getUint16(offset, true);
    return this.view.getUint32(offset, true);
  }

  store(address: number, size: AccessSize, value: number, kind?: BusAccessKind): void {
    this.stores.push({ address, size, value, kind });
    this.check(address, size, "store");
    const offset = address - this.base;
    if (size === 1) this.view.setUint8(offset, value);
    else if (size === 2) this.view.setUint16(offset, value, true);
    else this.view.setUint32(offset, value, true);
  }

  checkStoreMapping(address: number, size: AccessSize): void {
    this.check(address, size, "store");
  }

  private check(address: number, size: AccessSize, access: "load" | "store"): void {
    if (address < this.base || address + size > this.base + this.bytes.length) {
      throw new BusError(address, access);
    }
  }
}

export function program(words: readonly number[], direct = true, windowSize = 192) {
  const bus = new FakeBus();
  words.forEach((word, index) => bus.view.setUint32(index * 4, word, true));
  const hart = new Hart(
    bus,
    direct ? { base: bus.base, bytes: bus.bytes.subarray(0, windowSize) } : undefined,
  );
  hart.reset(bus.base);
  return { hart, bus };
}

/** Copy all CSR state, including the mutable PMP arrays. */
export function snapshotCsrs(hart: Hart) {
  const csrs = hart["csrs"];
  return {
    ...csrs,
    pmpConfig: csrs["pmpConfig"].slice(),
    pmpAddress: csrs["pmpAddress"].slice(),
  };
}

/** Read trap CSRs through guest instructions after checking the trap-entry state. */
export function readTrapState(hart: Hart, bus: FakeBus) {
  const addresses = [0x341, 0x342, 0x343, 0x300];
  addresses.forEach((csr, index) => {
    bus.view.setUint32(
      448 + index * 4,
      (csr * 2 ** 20 + 2 * 2 ** 12 + (28 + index) * 2 ** 7 + 0x73) >>> 0,
      true,
    );
  });
  hart.pc = bus.base + 448;
  hart.run(4);
  return {
    mepc: hart.x[28]! >>> 0,
    mcause: hart.x[29]! >>> 0,
    mtval: hart.x[30]! >>> 0,
    mstatus: hart.x[31]! >>> 0,
  };
}
