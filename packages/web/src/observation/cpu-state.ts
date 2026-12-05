import type { CpuCsr, CpuSnapshot, Privilege } from "@benchtop-riscv/core";

import { describeTrapCause } from "./trap-causes.js";

export const privilegeModes = {
  3: { name: "M-mode", explanation: "Machine mode has full control of the hart." },
  1: {
    name: "S-mode",
    explanation: "Supervisor mode can manage memory and run an operating system.",
  },
  0: { name: "U-mode", explanation: "User mode has limited access to hardware and memory." },
} satisfies Record<Privilege, { name: string; explanation: string }>;

const virtLayers = {
  3: {
    name: "OpenSBI firmware",
    explanation: "Starts Linux and handles low-level hardware requests from the kernel.",
  },
  1: {
    name: "Linux kernel",
    explanation: "Manages processes, memory and devices.",
  },
  0: {
    name: "User program",
    explanation: "Runs application code, such as the shell, and asks Linux for system services.",
  },
} satisfies Record<Privilege, { name: string; explanation: string }>;

export const csrExplanations = {
  mstatus: "Tracks trap return modes, global interrupt enables and memory access permissions.",
  mie: "Selects which individual interrupts are enabled.",
  mip: "Shows which individual interrupts are pending.",
  mtvec: "Points to the machine-mode trap handler and selects its dispatch mode.",
  mepc: "Saves the address to resume from after a machine-mode trap.",
  mcause: "Records the interrupt or exception that caused the machine-mode trap.",
  mtval: "May record a faulting address or instruction for a machine-mode exception.",
  medeleg: "Selects which exceptions from lower modes are handled in supervisor mode.",
  mideleg: "Selects which interrupts are delegated to supervisor mode.",
  stvec: "Points to the supervisor-mode trap handler and selects its dispatch mode.",
  sepc: "Saves the address to resume from after a supervisor-mode trap.",
  scause: "Records the interrupt or exception that caused the supervisor-mode trap.",
  stval: "May record a faulting address or instruction for a supervisor-mode exception.",
  satp: "Controls address translation and identifies the root page table.",
} satisfies Record<CpuCsr, string>;

export function describeCpu({
  board,
  privilege,
  waiting,
}: Pick<CpuSnapshot, "board" | "privilege" | "waiting">) {
  return {
    mode: privilegeModes[privilege],
    layer: board === "virt" ? virtLayers[privilege] : undefined,
    activity: waiting
      ? { name: "Idle", explanation: "The hart executed wfi and is waiting for an interrupt." }
      : undefined,
  };
}

function interruptBits(value: number): string {
  const names = [];
  for (let bit = 0; bit < 32; bit++) {
    if ((value & (1 << bit)) !== 0) names.push(describeTrapCause(true, bit).name);
  }
  return names.join(", ") || "None";
}

function decodeStatus(value: number): string {
  const mode = (value >>> 11) & 3;
  const mpp = mode === 2 ? "Reserved" : privilegeModes[mode as Privilege].name;
  const spp = privilegeModes[(value & (1 << 8)) !== 0 ? 1 : 0].name;
  const flag = (bit: number) => ((value & (1 << bit)) !== 0 ? "on" : "off");
  return `MPP: ${mpp} · SPP: ${spp} · MIE: ${flag(3)} · SIE: ${flag(1)} · MPRV: ${flag(17)} · SUM: ${flag(18)}`;
}

export function decodeCsr(name: CpuCsr, value: number): string | undefined {
  switch (name) {
    case "mstatus":
      return decodeStatus(value);
    case "mie":
      return `Enabled: ${interruptBits(value)}`;
    case "mip":
      return `Pending: ${interruptBits(value)}`;
    case "mcause":
    case "scause": {
      return describeTrapCause(value >>> 31 !== 0, value & 0x7fff_ffff).name;
    }
    case "satp": {
      const mode = value >>> 31 ? "Sv32" : "Bare";
      const rootPpn = (value & 0x003f_ffff).toString(16);
      return `${mode} · Root physical page number: 0x${rootPpn}`;
    }
    case "mtvec":
    case "mepc":
    case "mtval":
    case "medeleg":
    case "mideleg":
    case "stvec":
    case "sepc":
    case "stval":
      return undefined;
  }
}
