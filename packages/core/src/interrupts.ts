/** Machine interrupt cause codes and bit positions in mie and mip. */
export const MachineInterrupt = { MSIP: 3, MTIP: 7, MEIP: 11 } as const;
export type MachineInterrupt = (typeof MachineInterrupt)[keyof typeof MachineInterrupt];

/** The hart connection owned by one interrupt source. */
export interface InterruptSource {
  /** Set or clear this source's contribution to a pending line. */
  setPending(line: MachineInterrupt, pending: boolean): void;
  /** Completed budget units since hart reset. MMIO sees the count at attempt start. */
  getAttemptCount(): bigint;
  /** Replace the one-shot deadline, or cancel it with undefined. */
  setDeadline(attempt: bigint | undefined): void;
}

/** Provides the unsigned 64-bit time at the current attempt. */
export interface TimeSource {
  readTime(): bigint;
}
