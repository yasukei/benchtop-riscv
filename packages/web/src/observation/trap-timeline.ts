import { ObservationKind } from "@benchtop-riscv/core";
import type { ObservationEvent, Privilege } from "@benchtop-riscv/core";
import { formatAttemptSeconds, formatHex } from "../format.js";
import { privilegeModes } from "./cpu-state.js";
import type { ObservationHistorySnapshot } from "./history.js";
import { describeTrapCause } from "./trap-causes.js";

export const timelineKinds = {
  exception: "Exception",
  interrupt: "Interrupt",
  return: "Trap return",
  satp: "Address-space switch",
  wait: "WFI wait",
  wake: "WFI wake",
} as const;

export type TimelineKind = keyof typeof timelineKinds;

// The recorder counts both exceptions and interrupts as trap entries.
const observationKindForFilter: Record<TimelineKind, ObservationKind> = {
  exception: ObservationKind.TrapEntry,
  interrupt: ObservationKind.TrapEntry,
  return: ObservationKind.TrapReturn,
  satp: ObservationKind.SatpWrite,
  wait: ObservationKind.WfiWait,
  wake: ObservationKind.WfiWake,
};

export interface TimelineFilter {
  readonly kind?: TimelineKind;
  readonly privilege?: Privilege;
}

const dropLabels = {
  [ObservationKind.TrapEntry]: "Trap entries",
  [ObservationKind.TrapReturn]: "Trap returns",
  [ObservationKind.SatpWrite]: "satp writes",
  [ObservationKind.WfiWait]: "WFI waits",
  [ObservationKind.WfiWake]: "WFI wakes",
};

type TimelineEvent = Extract<ObservationEvent, { kind: keyof typeof dropLabels }>;

function isTimelineEvent(
  event: ObservationHistorySnapshot["entries"][number],
): event is TimelineEvent {
  return Object.hasOwn(dropLabels, event.kind);
}

const timelineObservationKinds = Object.keys(dropLabels).map(Number) as TimelineEvent["kind"][];
const timelineMask = timelineObservationKinds.reduce<number>((mask, kind) => mask | (1 << kind), 0);

const returnExplanations = {
  mret: "Restores the privilege saved in machine status and resumes at the address in mepc.",
  sret: "Restores the privilege saved in supervisor status and resumes at the address in sepc.",
};

const pageSize = 100;

function eventKind(event: TimelineEvent): TimelineKind {
  switch (event.kind) {
    case ObservationKind.TrapEntry:
      return event.interrupt ? "interrupt" : "exception";
    case ObservationKind.TrapReturn:
      return "return";
    case ObservationKind.SatpWrite:
      return "satp";
    case ObservationKind.WfiWait:
      return "wait";
    case ObservationKind.WfiWake:
      return "wake";
  }
}

function previousPrivilege(event: TimelineEvent): Privilege {
  return "previousPrivilege" in event ? event.previousPrivilege : event.privilege;
}

export function formatTimelineEntry(event: TimelineEvent, rate?: bigint) {
  const kind = eventKind(event);
  const entry = {
    sequence: event.sequence.toString(),
    kind: timelineKinds[kind],
    attempts: event.attempt.toString(),
    seconds: rate === undefined ? undefined : formatAttemptSeconds(event.attempt, rate),
    privilege: `${privilegeModes[previousPrivilege(event)].name} → ${privilegeModes[event.privilege].name}`,
  };
  switch (event.kind) {
    case ObservationKind.TrapEntry:
      return {
        ...entry,
        ...describeTrapCause(event.interrupt, event.cause),
        fields: { epc: formatHex(event.epc), tval: formatHex(event.tval) },
      };
    case ObservationKind.TrapReturn:
      return {
        ...entry,
        name: event.instruction,
        explanation: returnExplanations[event.instruction],
        fields: { pc: formatHex(event.pc) },
      };
    case ObservationKind.SatpWrite:
      return {
        ...entry,
        name: "satp write",
        explanation: "Writing satp selects the address translation mode and root page table.",
        fields: { satp: `${formatHex(event.oldValue)} → ${formatHex(event.newValue)}` },
      };
    case ObservationKind.WfiWait:
    case ObservationKind.WfiWake:
      return {
        ...entry,
        name: kind === "wait" ? "wfi wait" : "wfi wake",
        explanation:
          kind === "wait"
            ? "The hart stopped executing instructions to wait for a locally enabled interrupt."
            : "A locally enabled interrupt became pending, so the hart resumed execution.",
        fields: { pc: formatHex(event.pc) },
      };
  }
}

function describeGaps(
  entries: ObservationHistorySnapshot["entries"],
  start: number,
  end: number,
  mask: number,
) {
  let dropped = 0n;
  let trimmed = false;
  let armingChanged = false;
  for (let index = start; index < end; index++) {
    const entry = entries[index]!;
    if (entry.kind !== "discontinuity") continue;
    for (const kind of timelineObservationKinds) {
      if ((mask & (1 << kind)) !== 0) dropped += entry.dropped[kind] ?? 0n;
    }
    trimmed ||= (entry.trimmedMask & mask) !== 0;
    armingChanged ||= (entry.changedMask & mask) !== 0;
  }
  const reasons = [];
  if (dropped > 0n) {
    reasons.push(`Worker dropped ${dropped} ${dropped === 1n ? "event" : "events"}`);
  }
  if (trimmed) reasons.push("Older events were removed from browser history");
  if (armingChanged) reasons.push("Observation settings changed");
  return reasons.join(" · ");
}

/** Page zero shows the most recent matches, with each page in ascending sequence order. */
export function timelinePage(
  history: ObservationHistorySnapshot,
  filter: TimelineFilter,
  requestedPage: number,
  rate?: bigint,
) {
  const events = history.entries.filter(
    (event): event is TimelineEvent =>
      isTimelineEvent(event) &&
      (filter.kind === undefined || eventKind(event) === filter.kind) &&
      (filter.privilege === undefined ||
        event.privilege === filter.privilege ||
        previousPrivilege(event) === filter.privilege),
  );
  const total = events.length;
  const lastPage = Math.max(0, Math.ceil(total / pageSize) - 1);
  const page = Math.min(requestedPage, lastPage);
  const end = total - page * pageSize;
  const start = Math.max(0, end - pageSize);
  const dropCounts = timelineObservationKinds.map((kind) => ({
    label: dropLabels[kind],
    count: history.dropped[kind] ?? 0n,
  }));
  const gapMask =
    filter.kind === undefined ? timelineMask : 1 << observationKindForFilter[filter.kind];
  let historyIndex = start === 0 ? 0 : history.entries.indexOf(events[start - 1]!) + 1;
  const entries = events.slice(start, end).map((event) => {
    const index = history.entries.indexOf(event, historyIndex);
    const gapBefore = describeGaps(history.entries, historyIndex, index, gapMask);
    historyIndex = index + 1;
    return { ...formatTimelineEntry(event, rate), gapBefore };
  });
  return {
    entries,
    trailingGap:
      total > 0 && end === total
        ? describeGaps(history.entries, historyIndex, history.entries.length, gapMask)
        : "",
    total,
    first: start + 1,
    last: end,
    page,
    lastPage,
    dropCounts: dropCounts.filter(({ count }) => count > 0n),
    dropped: dropCounts.reduce((total, { count }) => total + count, 0n),
  };
}
