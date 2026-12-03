/** Width of a single memory access in bytes. */
export type AccessSize = 1 | 2 | 4;

/** Identifies an implicit page-table read or update. */
export type BusAccessKind = "page-table";

/**
 * A memory-mapped device. Offsets are relative to the device's base address and are always
 * within `[0, size)`. Values are unsigned 32-bit integers (`>>> 0`); a load of 1 or 2 bytes
 * returns the zero-extended value and the hart sign-extends it if needed. Store values
 * are truncated to the access width by the hart.
 */
export interface Device {
  readonly size: number;
  load(offset: number, size: AccessSize): number;
  store(offset: number, size: AccessSize, value: number): void;
}

/** RAM that the hart may access directly, falling back to the bus outside this window. */
export interface RamWindow {
  readonly base: number;
  readonly bytes: Uint8Array;
}

/**
 * The physical address space seen by a hart. Addresses are unsigned 32-bit integers
 * (`>>> 0`); any other number is not decoded and throws {@link BusError}.
 * An access that no device decodes also throws {@link BusError}; the hart turns it into
 * an access-fault trap. A `"page-table"` access must throw before touching a mapped
 * device that does not provide page-table memory. A bus backed entirely by RAM
 * can handle both kinds of access identically.
 */
export interface Bus {
  load(address: number, size: AccessSize, kind?: BusAccessKind): number;
  store(address: number, size: AccessSize, value: number, kind?: BusAccessKind): void;
  /** Checks that the full store range is mapped without calling a device. Throws {@link BusError} on failure. */
  checkStoreMapping(address: number, size: AccessSize): void;
}

/** Thrown by a {@link Bus} for an access it cannot service. */
export class BusError extends Error {
  constructor(
    readonly address: number,
    readonly access: "load" | "store",
  ) {
    super(`Bus ${access} fault at 0x${(address >>> 0).toString(16).padStart(8, "0")}`);
    this.name = "BusError";
  }
}
