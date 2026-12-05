/** The architectural U, S and M privilege encodings. */
export type Privilege = 0 | 1 | 3;
export type TrapReturnInstruction = "mret" | "sret";

/**
 * Synchronous hart events. The attempt count is `epoch + BigInt(offset)`
 * at the start of the attempt that produced the event.
 *
 * Omit a callback to disable that event kind. Callbacks may use read-only
 * inspection of the hart and guest RAM. Execution continues if a callback throws.
 */
export interface HartObserver {
  /**
   * Runs after trap entry commits and before the handler executes. Only an
   * ecall supplies a0–a7. Register values are unsigned RV32 words.
   */
  onTrapEntry?(
    epoch: bigint,
    offset: number,
    interrupt: boolean,
    cause: number,
    tval: number,
    epc: number,
    previousPrivilege: Privilege,
    privilege: Privilege,
    satp: number,
    sscratch: number,
    a0?: number,
    a1?: number,
    a2?: number,
    a3?: number,
    a4?: number,
    a5?: number,
    a6?: number,
    a7?: number,
  ): void;

  onTrapReturn?(
    epoch: bigint,
    offset: number,
    instruction: TrapReturnInstruction,
    previousPrivilege: Privilege,
    privilege: Privilege,
    pc: number,
    satp: number,
    sscratch: number,
    a0: number,
    a1: number,
  ): void;

  /** Reports the committed CSR value, including writes that leave it unchanged. */
  onSatpWrite?(
    epoch: bigint,
    offset: number,
    privilege: Privilege,
    oldValue: number,
    newValue: number,
  ): void;

  /** Reports the PC immediately after a WFI that enters the waiting state. */
  onWfiWait?(epoch: bigint, offset: number, privilege: Privilege, pc: number): void;

  /** Reports the resumed PC before any interrupt entry or instruction fetch. */
  onWfiWake?(epoch: bigint, offset: number, privilege: Privilege, pc: number): void;
}
