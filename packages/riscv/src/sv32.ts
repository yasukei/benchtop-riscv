import { BusError } from "@benchtop-riscv/core";
import type {
  Bus,
  MemoryAccess,
  Sv32FaultReason,
  Sv32WalkOutcome,
  Sv32WalkStep,
} from "@benchtop-riscv/core";
import { mstatusMxr, mstatusSum, satpPpnMask, Trap } from "./csrs.js";

export const accessFaultCause = { fetch: 1, load: 5, store: 7 };
const pageFaultCause = { fetch: 12, load: 13, store: 15 };

const pteValid = 1 << 0;
const pteRead = 1 << 1;
const pteWrite = 1 << 2;
const pteExecute = 1 << 3;
const pteUser = 1 << 4;
const pteGlobal = 1 << 5;
const pteAccessed = 1 << 6;
const pteDirty = 1 << 7;
const ppnLowMask = 0x3ff;

export const pageSize = 0x1000;
const physicalLimit = 0x1_0000_0000;

function translationFault(
  cause: number,
  address: number,
  inspect: boolean,
  reason: Sv32FaultReason,
  steps: Sv32WalkStep[] | undefined,
): Sv32WalkOutcome | undefined {
  if (!inspect) throw new Trap(cause, address);
  return steps ? { kind: "fault", reason, cause } : undefined;
}

/** Inspect the same walk as execution and record its PTE reads and outcome. */
export function inspectSv32(
  bus: Bus,
  satp: number,
  status: number,
  privilege: 0 | 1,
  address: number,
  access: MemoryAccess,
): { steps: Sv32WalkStep[]; outcome: Sv32WalkOutcome } {
  const steps: Sv32WalkStep[] = [];
  const outcome = translateSv32(bus, satp, status, privilege, address, access, true, steps);
  return { steps, outcome };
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
  inspect: true,
  steps: Sv32WalkStep[],
): Sv32WalkOutcome;
export function translateSv32(
  bus: Bus,
  satp: number,
  status: number,
  privilege: 0 | 1,
  address: number,
  access: MemoryAccess,
  inspect = false,
  steps?: Sv32WalkStep[],
): number | Sv32WalkOutcome | undefined {
  let table = (satp & satpPpnMask) * pageSize;
  let reason: Sv32FaultReason = "pointer-at-last-level";
  try {
    for (let vpnShift = 22; vpnShift >= 12; vpnShift -= 10) {
      const pteAddress = table + 4 * ((address >>> vpnShift) & ppnLowMask);
      let step: Sv32WalkStep | undefined;
      if (steps) {
        step = { level: vpnShift === 22 ? 1 : 0, pteAddress };
        steps.push(step);
      }
      // Keep all 34 bits until the bus's physical address limit has been checked.
      if (pteAddress >= physicalLimit) {
        return translationFault(
          accessFaultCause[access],
          address,
          inspect,
          "pte-address-width",
          steps,
        );
      }
      const pte = bus.load(pteAddress, 4, "page-table");
      const ppn = pte >>> 10;
      if (step) {
        step.pte = {
          value: pte,
          ppn,
          flags: {
            V: (pte & pteValid) !== 0,
            R: (pte & pteRead) !== 0,
            W: (pte & pteWrite) !== 0,
            X: (pte & pteExecute) !== 0,
            U: (pte & pteUser) !== 0,
            G: (pte & pteGlobal) !== 0,
            A: (pte & pteAccessed) !== 0,
            D: (pte & pteDirty) !== 0,
          },
        };
      }
      if ((pte & pteValid) === 0) {
        reason = "invalid-pte";
        break;
      }
      if ((pte & (pteRead | pteWrite)) === pteWrite) {
        reason = "write-without-read";
        break;
      }

      if ((pte & (pteRead | pteExecute)) === 0) {
        // U, A and D are reserved on pointers to the next level.
        if ((pte & (pteUser | pteAccessed | pteDirty)) !== 0) {
          reason = "reserved-pointer-flags";
          break;
        }
        if (vpnShift === 12) break;
        table = ppn * pageSize;
        if (step) step.nextTable = table;
        continue;
      }

      if (vpnShift === 22 && (ppn & ppnLowMask) !== 0) {
        reason = "misaligned-megapage";
        break;
      }
      const user = (pte & pteUser) !== 0;
      if (privilege === 0 && !user) {
        reason = "user-needs-user-page";
        break;
      }
      if (privilege === 1 && user) {
        if (access === "fetch") {
          reason = "supervisor-fetch-from-user-page";
          break;
        }
        if ((status & mstatusSum) === 0) {
          reason = "sum-clear";
          break;
        }
      }
      const permission =
        access === "fetch"
          ? pteExecute
          : access === "store"
            ? pteWrite
            : pteRead | ((status & mstatusMxr) !== 0 ? pteExecute : 0);
      if ((pte & permission) === 0) {
        reason = "permission-denied";
        break;
      }

      const physical = ppn * pageSize + (address & ((1 << vpnShift) - 1));
      if (physical >= physicalLimit) {
        return translationFault(
          accessFaultCause[access],
          address,
          inspect,
          "physical-address-width",
          steps,
        );
      }

      // The single hart executes synchronously, so no guest write can interleave this update.
      const required = pteAccessed | (access === "store" ? pteDirty : 0);
      const missing = required & ~pte;
      if (!inspect && missing !== 0) {
        bus.store(pteAddress, 4, (pte | required) >>> 0, "page-table");
      }
      if (steps) {
        return {
          kind: "translated",
          address: physical,
          megapage: vpnShift === 22,
          setAccessed: (missing & pteAccessed) !== 0,
          setDirty: (missing & pteDirty) !== 0,
        };
      }
      return physical;
    }
  } catch (error) {
    if (error instanceof BusError) {
      return translationFault(accessFaultCause[access], address, inspect, "pte-unreadable", steps);
    }
    throw error;
  }
  return translationFault(pageFaultCause[access], address, inspect, reason, steps);
}
