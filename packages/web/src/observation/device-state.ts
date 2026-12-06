import {
  MachineInterrupt,
  ObservedDevice,
  ObservationKind,
  plicSourceLine,
  SupervisorInterrupt,
} from "@benchtop-riscv/core";
import type { DeviceRegion, DeviceSnapshot, ObservationEvent } from "@benchtop-riscv/core";
import { clintRegisterNames, plicRegisterNames, uartRegisterNames } from "@benchtop-riscv/machine";
import { formatHex } from "../format.js";

export type MmioAccess = Extract<ObservationEvent, { kind: typeof ObservationKind.MmioAccess }>;
export type LineChange = Extract<ObservationEvent, { kind: typeof ObservationKind.InterruptLine }>;

export const deviceDescriptions: Record<
  DeviceRegion["device"],
  { name: string; description: string }
> = {
  ram: { name: "RAM", description: "Holds guest code and data." },
  htif: {
    name: "HTIF",
    description: "Reports the bare-metal program’s exit code through a word in RAM.",
  },
  [ObservedDevice.Clint]: {
    name: "CLINT",
    description: "Provides the hart’s timer and machine software interrupt.",
  },
  [ObservedDevice.Plic]: {
    name: "PLIC",
    description: "Prioritizes external interrupt sources and routes them to the hart.",
  },
  [ObservedDevice.Uart]: {
    name: "UART",
    description: "Connects the guest’s serial console to the terminal.",
  },
};

export function describeRegion({ device, base, size, register }: DeviceRegion) {
  return {
    ...deviceDescriptions[device],
    register,
    range: `${formatHex(base)}–${formatHex(base + size - 1)}`,
  };
}

export function describeLines(snapshot: DeviceSnapshot) {
  const clintLines = [
    { route: "CLINT → MTIP", asserted: snapshot.clint.mtip },
    { route: "CLINT → MSIP", asserted: snapshot.clint.msipAsserted },
  ];
  if (snapshot.board === "test") return clintLines;
  return [
    {
      route: `UART → PLIC source ${snapshot.uartInterruptSource}`,
      asserted: snapshot.uart.asserted,
    },
    { route: "PLIC → MEIP", asserted: snapshot.plic.meip },
    { route: "PLIC → SEIP", asserted: snapshot.plic.seip },
    ...clintLines,
  ];
}

export function describeTimer({ clint }: DeviceSnapshot) {
  const remaining = clint.mtimecmp - clint.mtime;
  return {
    mtime: clint.mtime.toString(),
    mtimecmp: clint.mtimecmp.toString(),
    remaining: remaining > 0n ? `${remaining} ticks` : "0 ticks (due)",
  };
}

export function registerName(access: MmioAccess, lcr: number | undefined): string {
  const { device, offset, write } = access;
  let name: string | undefined;
  switch (device) {
    case ObservedDevice.Clint:
      name = clintRegisterNames[offset];
      break;
    case ObservedDevice.Plic:
      name = plicRegisterNames[offset];
      break;
    case ObservedDevice.Uart: {
      const names = uartRegisterNames[offset];
      if (!names) break;
      name = write ? names.write : names.read;
      if (names.divisorLatch) {
        if (lcr === undefined) return `${name}/${names.divisorLatch}`;
        if ((lcr & 0x80) !== 0) return names.divisorLatch;
      }
    }
  }
  return name ?? `+${formatHex(offset)}`;
}

export function describeAccess(access: MmioAccess, register: string) {
  return {
    sequence: access.sequence,
    attempt: access.attempt.toString(),
    register,
    operation: access.write ? "Write" : "Read",
    value: `0x${access.value.toString(16).padStart(access.size * 2, "0")}`,
  };
}

function replaceWord(original: bigint, word: number, high: boolean): bigint {
  const shift = high ? 32n : 0n;
  const mask = 0xffff_ffffn << shift;
  return (original & ~mask) | (BigInt(word) << shift);
}

/** Apply only events beyond the snapshot's sequence watermark, even at the same attempt. */
export function applyDeviceEvents(
  snapshot: DeviceSnapshot,
  nextSequence: bigint,
  events: readonly ObservationEvent[],
): DeviceSnapshot {
  let state = snapshot;
  for (const event of events) {
    if (event.sequence < nextSequence || event.attempt < state.attemptCount) continue;
    let clint = state.clint;
    const ticks = (event.attempt - clint.tickStartAttempt) / clint.attemptsPerTick;
    if (ticks > 0n) {
      clint = {
        ...clint,
        mtime: BigInt.asUintN(64, clint.mtime + ticks),
        tickStartAttempt: clint.tickStartAttempt + ticks * clint.attemptsPerTick,
      };
    }
    if (
      event.kind === ObservationKind.MmioAccess &&
      event.write &&
      event.device === ObservedDevice.Clint
    ) {
      const register = clintRegisterNames[event.offset];
      switch (register) {
        case "mtime":
        case "mtime high":
          clint = {
            ...clint,
            mtime: replaceWord(clint.mtime, event.value, register === "mtime high"),
            tickStartAttempt: event.attempt,
          };
          break;
        case "mtimecmp":
        case "mtimecmp high":
          clint = {
            ...clint,
            mtimecmp: replaceWord(clint.mtimecmp, event.value, register === "mtimecmp high"),
          };
          break;
        case "msip":
          clint = { ...clint, msip: event.value & 1 };
          break;
        case undefined:
          break;
      }
    }
    state = { ...state, clint, attemptCount: event.attempt };
    if (event.kind !== ObservationKind.InterruptLine) continue;
    const { device, line, asserted } = event;
    if (device === ObservedDevice.Clint) {
      if (line === MachineInterrupt.MTIP) state = { ...state, clint: { ...clint, mtip: asserted } };
      if (line === MachineInterrupt.MSIP)
        state = { ...state, clint: { ...clint, msipAsserted: asserted } };
    } else if (state.board === "virt") {
      if (device === ObservedDevice.Plic) {
        if (line === MachineInterrupt.MEIP)
          state = { ...state, plic: { ...state.plic, meip: asserted } };
        if (line === SupervisorInterrupt.SEIP)
          state = { ...state, plic: { ...state.plic, seip: asserted } };
      } else if (line === plicSourceLine && event.source === state.uartInterruptSource) {
        state = { ...state, uart: { ...state.uart, asserted } };
      }
    }
  }
  return state;
}
