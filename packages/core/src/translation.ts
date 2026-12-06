import type { Privilege } from "./observation.js";

export type MemoryAccess = "fetch" | "load" | "store";

type PteFlag = "V" | "R" | "W" | "X" | "U" | "G" | "A" | "D";

export interface Sv32WalkStep {
  level: 0 | 1;
  pteAddress: number;
  pte?: { value: number; ppn: number; flags: Record<PteFlag, boolean> };
  nextTable?: number;
}

export type Sv32FaultReason =
  | "pte-address-width"
  | "pte-unreadable"
  | "invalid-pte"
  | "write-without-read"
  | "reserved-pointer-flags"
  | "pointer-at-last-level"
  | "misaligned-megapage"
  | "user-needs-user-page"
  | "supervisor-fetch-from-user-page"
  | "sum-clear"
  | "permission-denied"
  | "physical-address-width";

export type Sv32WalkOutcome =
  | { kind: "physical"; reason: "bare" | "machine"; address: number }
  | {
      kind: "translated";
      address: number;
      megapage: boolean;
      setAccessed: boolean;
      setDirty: boolean;
    }
  | { kind: "fault"; reason: Sv32FaultReason; cause: number };

/** A snapshot of address translation before the target memory access. */
export interface Sv32Walk {
  address: number;
  access: MemoryAccess;
  mode: "Bare" | "Sv32";
  rootPpn: number;
  privilege: Privilege;
  pagedPrivilege: 0 | 1 | undefined;
  sum: boolean;
  mxr: boolean;
  mprv: boolean;
  steps: readonly Sv32WalkStep[];
  outcome: Sv32WalkOutcome;
}
