import { MachineInterrupt, SupervisorInterrupt } from "@benchtop-riscv/core";

interface TrapCause {
  readonly name: string;
  readonly explanation: string;
}

const interrupts: Readonly<Partial<Record<number, TrapCause>>> = {
  [SupervisorInterrupt.SSIP]: {
    name: "Supervisor software interrupt",
    explanation: "Software signaled the hart through the supervisor software interrupt line.",
  },
  [MachineInterrupt.MSIP]: {
    name: "Machine software interrupt",
    explanation: "Software signaled the hart through the machine software interrupt line.",
  },
  [SupervisorInterrupt.STIP]: {
    name: "Supervisor timer interrupt",
    explanation: "The supervisor timer line signaled that timer work may be due.",
  },
  [MachineInterrupt.MTIP]: {
    name: "Machine timer interrupt",
    explanation: "The machine timer reached its programmed deadline.",
  },
  [SupervisorInterrupt.SEIP]: {
    name: "Supervisor external interrupt",
    explanation: "The supervisor external line signaled work such as an interrupt from a device.",
  },
  [MachineInterrupt.MEIP]: {
    name: "Machine external interrupt",
    explanation: "An external device requested attention through the machine interrupt line.",
  },
};

const exceptions: Readonly<Partial<Record<number, TrapCause>>> = {
  0: {
    name: "Instruction address misaligned",
    explanation: "The instruction address did not start on a four-byte boundary.",
  },
  1: {
    name: "Instruction access fault",
    explanation: "The hart could not read the instruction or the page tables needed to reach it.",
  },
  2: {
    name: "Illegal instruction",
    explanation: "The instruction was unsupported or disallowed in the current CPU state.",
  },
  3: {
    name: "Breakpoint",
    explanation: "An ebreak instruction requested a breakpoint trap.",
  },
  4: {
    name: "Load address misaligned",
    explanation: "The address did not meet the alignment required by the load.",
  },
  5: {
    name: "Load access fault",
    explanation: "The hart could not read the data or the page tables needed to reach it.",
  },
  6: {
    name: "Store/AMO address misaligned",
    explanation:
      "The address did not meet the alignment required by the store or atomic operation.",
  },
  7: {
    name: "Store/AMO access fault",
    explanation:
      "The hart could not access the destination or the page tables for the store or atomic operation.",
  },
  8: {
    name: "Environment call from U-mode",
    explanation: "A user program executed ecall to ask its execution environment for a service.",
  },
  9: {
    name: "Environment call from S-mode",
    explanation:
      "Supervisor software executed ecall to invoke its configured environment-call handler.",
  },
  11: {
    name: "Environment call from M-mode",
    explanation: "Machine-mode software executed ecall to invoke its machine-mode trap handler.",
  },
  12: {
    name: "Instruction page fault",
    explanation: "The virtual address had no valid mapping that allowed instruction fetch.",
  },
  13: {
    name: "Load page fault",
    explanation: "The virtual address had no valid mapping that allowed the load.",
  },
  15: {
    name: "Store/AMO page fault",
    explanation: "The virtual address had no valid mapping for the store or atomic operation.",
  },
};

export function describeTrapCause(interrupt: boolean, code: number): TrapCause {
  const cause = (interrupt ? interrupts : exceptions)[code];
  return (
    cause ?? {
      name: `Unknown ${interrupt ? "interrupt" : "exception"} (${code})`,
      explanation: "The hart reported a cause code without a known explanation.",
    }
  );
}
