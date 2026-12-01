/** Machine interrupt cause codes and bit positions in mie and mip. */
export const MachineInterrupt = { MSIP: 3, MTIP: 7, MEIP: 11 } as const;
export type MachineInterrupt = (typeof MachineInterrupt)[keyof typeof MachineInterrupt];

/** Supervisor interrupt cause codes and bit positions in mie and mip. */
export const SupervisorInterrupt = { SSIP: 1, STIP: 5, SEIP: 9 } as const;

/** Pending lines that can be driven by a device. */
export type InterruptLine = MachineInterrupt | typeof SupervisorInterrupt.SEIP;

/** A level-triggered input that a device can assert or deassert. */
export interface LevelInterruptLine {
  setLevel(asserted: boolean): void;
}

/** The hart connection owned by one interrupt source. */
export interface InterruptSource {
  /** Set or clear this source's contribution to a pending line. */
  setPending(line: InterruptLine, pending: boolean): void;
  /** Completed budget units since hart reset. MMIO sees the count at attempt start. */
  getAttemptCount(): bigint;
  /** Replace the one-shot deadline, or cancel it with undefined. */
  setDeadline(attempt: bigint | undefined): void;
}

/** Provides the unsigned 64-bit time at the current attempt. */
export interface TimeSource {
  readTime(): bigint;
}
