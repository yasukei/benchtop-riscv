import { BusError } from "@benchtop-riscv/core";
import type { Bus } from "@benchtop-riscv/core";
import { mstatusMxr, mstatusSum, satpPpnMask, Trap } from "./csrs.js";

export type MemoryAccess = "fetch" | "load" | "store";

export const accessFaultCause = { fetch: 1, load: 5, store: 7 };
const pageFaultCause = { fetch: 12, load: 13, store: 15 };

const pteValid = 1 << 0;
const pteRead = 1 << 1;
const pteWrite = 1 << 2;
const pteExecute = 1 << 3;
const pteUser = 1 << 4;
const pteAccessed = 1 << 6;
const pteDirty = 1 << 7;
const ppnLowMask = 0x3ff;

export const pageSize = 0x1000;
const physicalLimit = 0x1_0000_0000;

function translationFault(cause: number, address: number, inspect: boolean): undefined {
  if (!inspect) throw new Trap(cause, address);
  return undefined;
}

/** Walk the current S/U address space using physical PTE accesses. */
export function translateSv32(
  bus: Bus,
  satp: number,
  status: number,
  privilege: 0 | 1,
  address: number,
  access: MemoryAccess,
): number;
export function translateSv32(
  bus: Bus,
  satp: number,
  status: number,
  privilege: 0 | 1,
  address: number,
  access: MemoryAccess,
  inspect: true,
): number | undefined;
export function translateSv32(
  bus: Bus,
  satp: number,
  status: number,
  privilege: 0 | 1,
  address: number,
  access: MemoryAccess,
  inspect = false,
): number | undefined {
  let table = (satp & satpPpnMask) * pageSize;
  try {
    for (let vpnShift = 22; vpnShift >= 12; vpnShift -= 10) {
      const pteAddress = table + 4 * ((address >>> vpnShift) & ppnLowMask);
      // Keep all 34 bits until the bus's physical address limit has been checked.
      if (pteAddress >= physicalLimit) {
        return translationFault(accessFaultCause[access], address, inspect);
      }
      const pte = bus.load(pteAddress, 4, "page-table");
      if ((pte & pteValid) === 0 || (pte & (pteRead | pteWrite)) === pteWrite) break;

      const ppn = pte >>> 10;
      if ((pte & (pteRead | pteExecute)) === 0) {
        // U, A and D are reserved on pointers to the next level.
        if ((pte & (pteUser | pteAccessed | pteDirty)) !== 0) break;
        table = ppn * pageSize;
        continue;
      }

      if (vpnShift === 22 && (ppn & ppnLowMask) !== 0) break;
      const user = (pte & pteUser) !== 0;
      if (privilege === 0 ? !user : user && (access === "fetch" || (status & mstatusSum) === 0)) {
        break;
      }
      const permission =
        access === "fetch"
          ? pteExecute
          : access === "store"
            ? pteWrite
            : pteRead | ((status & mstatusMxr) !== 0 ? pteExecute : 0);
      if ((pte & permission) === 0) break;

      const physical = ppn * pageSize + (address & ((1 << vpnShift) - 1));
      if (physical >= physicalLimit) {
        return translationFault(accessFaultCause[access], address, inspect);
      }

      // The single hart executes synchronously, so no guest write can interleave this update.
      const required = pteAccessed | (access === "store" ? pteDirty : 0);
      if (!inspect && (pte & required) !== required) {
        bus.store(pteAddress, 4, (pte | required) >>> 0, "page-table");
      }
      return physical;
    }
  } catch (error) {
    if (error instanceof BusError) {
      return translationFault(accessFaultCause[access], address, inspect);
    }
    throw error;
  }
  return translationFault(pageFaultCause[access], address, inspect);
}
