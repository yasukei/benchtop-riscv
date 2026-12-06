import type { MemoryAccess, Sv32FaultReason, Sv32Walk, Sv32WalkStep } from "@benchtop-riscv/core";
import { formatHex } from "../format.js";

export const translationAccessLabels = {
  fetch: "Instruction fetch",
  load: "Load",
  store: "Store",
} satisfies Record<MemoryAccess, string>;

const flagExplanations = {
  V: "Valid entry",
  R: "Readable page",
  W: "Writable page",
  X: "Executable page",
  U: "User page",
  G: "Global mapping shared across address spaces",
  A: "Page has been accessed",
  D: "Page has been written",
} as const;

const translationFlags = Object.keys(flagExplanations) as (keyof typeof flagExplanations)[];

// Page-table addresses can exceed 32 bits when the walk reports an address-width fault.
function formatPhysical(value: number): string {
  return `0x${value.toString(16).padStart(8, "0")}`;
}

/** Blank selects the live PC. An invalid address returns null. */
export function parseWalkAddress(input: string): number | undefined | null {
  const text = input.trim();
  if (text === "") return undefined;
  if (!/^(?:0x[0-9a-f]+|[0-9]+)$/i.test(text)) return null;
  const value = Number(text);
  return value === value >>> 0 ? value : null;
}

function describeFault(reason: Sv32FaultReason, { access, mxr }: Sv32Walk): string {
  switch (reason) {
    case "pte-address-width":
      return "The PTE address exceeds the emulator’s 32-bit physical address space.";
    case "pte-unreadable":
      return "The page-table entry could not be read from RAM.";
    case "invalid-pte":
      return "V is clear, so this page-table entry is invalid.";
    case "write-without-read":
      return "W is set with R clear, a reserved combination.";
    case "reserved-pointer-flags":
      return "A next-level pointer must have U, A and D clear.";
    case "pointer-at-last-level":
      return "The last level contains a pointer instead of a page mapping.";
    case "misaligned-megapage":
      return "A 4 MiB megapage must start at a 4 MiB boundary. The low 10 bits of its PPN are nonzero.";
    case "user-needs-user-page":
      return "U-mode can only access pages with U set.";
    case "supervisor-fetch-from-user-page":
      return "S-mode cannot fetch instructions from a user page, even with SUM set.";
    case "sum-clear":
      return "S-mode needs SUM (permit supervisor access to user memory) set to load from or store to a user page.";
    case "permission-denied":
      if (access === "fetch") return "An instruction fetch requires X.";
      if (access === "store") return "A store requires W.";
      return mxr
        ? "A load with MXR set requires R or X."
        : "A load with MXR clear requires R. Setting MXR also allows loads from executable pages.";
    case "physical-address-width":
      return "The translated address exceeds the emulator’s 32-bit physical address space.";
  }
}

function formatStep({ level, pteAddress, pte, nextTable }: Sv32WalkStep) {
  const title = `Level ${level} page-table entry (PTE)`;
  const calculation = `Table base + 4 × VPN[${level}]`;
  return {
    title,
    calculation,
    pteAddress: formatPhysical(pteAddress),
    pte: pte ? formatHex(pte.value) : undefined,
    ppn: pte ? formatHex(pte.ppn) : undefined,
    next: nextTable === undefined ? undefined : `Continue at table ${formatPhysical(nextTable)}.`,
    flags: pte
      ? translationFlags.map((flag) => ({
          name: flag,
          set: pte.flags[flag],
          explanation: flagExplanations[flag],
        }))
      : [],
  };
}

function formatOutcome(walk: Sv32Walk) {
  const { outcome, access, mprv } = walk;
  switch (outcome.kind) {
    case "physical":
      return {
        title: "Physical address",
        address: formatPhysical(outcome.address),
        explanation:
          outcome.reason === "bare"
            ? "satp selects Bare mode. The address is used directly."
            : access === "fetch"
              ? "M-mode uses a physical address for instruction fetches. MPRV only applies to loads and stores."
              : mprv
                ? "MPRV selects M-mode for this access, so the address is used directly."
                : "M-mode uses a physical address while MPRV is clear.",
      };
    case "fault":
      return {
        title: `${outcome.cause >= 12 ? "Page fault" : "Access fault"} (cause ${outcome.cause})`,
        address: undefined,
        explanation: describeFault(outcome.reason, walk),
      };
    case "translated": {
      const bits = [outcome.setAccessed ? "A" : "", outcome.setDirty ? "D" : ""].filter(Boolean);
      const mapping = outcome.megapage
        ? "The level 1 entry maps a 4 MiB megapage. VPN[0] and the byte offset locate the address within it."
        : "The level 0 entry maps a 4 KiB page. Add the byte offset to the physical page base.";
      return {
        title: "Physical address",
        address: formatPhysical(outcome.address),
        explanation:
          bits.length === 0 ? mapping : `${mapping} The hart would set ${bits.join(" and ")}.`,
      };
    }
  }
}

const privilegeNames = { 0: "U-mode", 1: "S-mode", 3: "M-mode" } as const;

export function formatTranslationWalk(walk: Sv32Walk) {
  const { address, access, mode, rootPpn, privilege, pagedPrivilege, sum, mxr } = walk;
  const paged = pagedPrivilege !== undefined;
  const binary = address.toString(2).padStart(32, "0");
  return {
    address: formatHex(address),
    access: translationAccessLabels[access],
    mode,
    rootPpn: mode === "Sv32" ? formatHex(rootPpn) : undefined,
    rootAddress: paged ? formatPhysical(rootPpn * 4096) : undefined,
    privilege: privilegeNames[privilege],
    effectivePrivilege:
      paged && pagedPrivilege !== privilege
        ? `MPRV uses the previous privilege (MPP), ${privilegeNames[pagedPrivilege]}, for this access.`
        : undefined,
    status: paged
      ? `SUM ${sum ? "set" : "clear"} (supervisor access to user data) · MXR ${mxr ? "set" : "clear"} (make executable readable)`
      : undefined,
    bits: paged
      ? [
          {
            name: "VPN[1]",
            digits: binary.slice(0, 10),
            range: "Bits 31–22 · index into the root table",
          },
          {
            name: "VPN[0]",
            digits: binary.slice(10, 20),
            range: "Bits 21–12 · index into the next table",
          },
          { name: "Offset", digits: binary.slice(20), range: "Bits 11–0 · byte within the page" },
        ]
      : [],
    steps: walk.steps.map(formatStep),
    outcome: formatOutcome(walk),
  };
}
