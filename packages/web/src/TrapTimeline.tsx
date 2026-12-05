import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Privilege } from "@benchtop-riscv/core";
import { privilegeModes } from "./observation/cpu-state.js";
import type { ObservationHistorySnapshot } from "./observation/history.js";
import { timelineKinds, timelinePage } from "./observation/trap-timeline.js";
import type { TimelineKind } from "./observation/trap-timeline.js";

export interface TrapTimelineProps {
  generation: number;
  getObservation: () => ObservationHistorySnapshot;
  rate: bigint | undefined;
}

const privileges = [0, 1, 3] as const;
const refreshIntervalMs = 100;

export const TrapTimeline = memo(function TrapTimeline({
  generation,
  ...props
}: TrapTimelineProps) {
  const [open, setOpen] = useState(false);
  return (
    <details className="trap-timeline" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Trap and interrupt timeline</summary>
      <TimelineContents key={generation} open={open} {...props} />
    </details>
  );
});

function TimelineContents({
  getObservation,
  open,
  rate,
}: Omit<TrapTimelineProps, "generation"> & { open: boolean }) {
  const [snapshot, setSnapshot] = useState<ObservationHistorySnapshot>();
  const [paused, setPaused] = useState<ObservationHistorySnapshot>();
  const [kind, setKind] = useState<TimelineKind>();
  const [privilege, setPrivilege] = useState<Privilege>();
  const [page, setPage] = useState(0);
  const list = useRef<HTMLOListElement>(null);
  const followLatest = useRef(true);
  const history = open ? (paused ?? snapshot) : undefined;
  const timeline = useMemo(
    () => history && timelinePage(history, { kind, privilege }, page, rate),
    [history, kind, privilege, page, rate],
  );

  // WFI transitions can publish state several times per timer tick. Sample the
  // retained history separately so each Worker update does not lay out the list.
  useEffect(() => {
    if (!open || paused) return;
    const refresh = () => setSnapshot(getObservation());
    refresh();
    const timer = window.setInterval(refresh, refreshIntervalMs);
    return () => window.clearInterval(timer);
  }, [getObservation, open, paused]);

  const visiblePage = timeline?.page;
  useLayoutEffect(() => {
    followLatest.current = true;
  }, [open, kind, privilege, visiblePage]);

  useLayoutEffect(() => {
    const viewport = list.current;
    if (visiblePage === 0 && viewport && followLatest.current) {
      viewport.scrollTop = viewport.scrollHeight;
    }
  }, [timeline, visiblePage]);

  if (!timeline) return null;
  return (
    <>
      <p>Follow changes in privilege, address space and interrupt waits in virtual time.</p>
      <div className="timeline-controls">
        <label>
          Event kind
          <select
            value={kind ?? ""}
            onChange={(event) => {
              const value = event.currentTarget.value;
              setKind(value === "" ? undefined : (value as TimelineKind));
              setPage(0);
            }}
          >
            <option value="">All event kinds</option>
            {Object.entries(timelineKinds).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Privilege before or after
          <select
            value={privilege ?? ""}
            onChange={(event) => {
              const value = event.currentTarget.value;
              setPrivilege(value === "" ? undefined : (Number(value) as Privilege));
              setPage(0);
            }}
          >
            <option value="">All privilege modes</option>
            {privileges.map((mode) => (
              <option key={mode} value={mode}>
                {privilegeModes[mode].name}
              </option>
            ))}
          </select>
        </label>
        <button
          onClick={() => {
            setPaused(paused ? undefined : history);
            if (paused) {
              followLatest.current = true;
              setPage(0);
            }
          }}
        >
          {paused ? "Resume timeline" : "Pause timeline"}
        </button>
      </div>

      {timeline.dropped > 0n ? (
        <details>
          <summary>Worker drops: {timeline.dropped.toString()}</summary>
          <ul>
            {timeline.dropCounts.map(({ label, count }) => (
              <li key={label}>
                {label}: {count.toString()}
              </li>
            ))}
          </ul>
        </details>
      ) : (
        <p>Worker drops: 0</p>
      )}

      {timeline.total === 0 ? (
        <p>{kind || privilege !== undefined ? "No matching events." : "No events recorded."}</p>
      ) : (
        <>
          <div className="timeline-controls">
            {timeline.lastPage > 0 && (
              <>
                <button
                  disabled={timeline.page === timeline.lastPage}
                  onClick={() => setPage(timeline.page + 1)}
                >
                  Older entries
                </button>
                <button disabled={timeline.page === 0} onClick={() => setPage(timeline.page - 1)}>
                  Newer entries
                </button>
              </>
            )}
            <p>
              Entries {timeline.first}–{timeline.last} of {timeline.total}
            </p>
          </div>
          <ol
            key={visiblePage}
            ref={list}
            role="list"
            aria-label="Timeline entries"
            className="timeline-entries"
            tabIndex={0}
            onScroll={(event) => {
              const { scrollHeight, clientHeight, scrollTop } = event.currentTarget;
              followLatest.current = scrollHeight - clientHeight - scrollTop <= 2;
            }}
          >
            {timeline.entries.map((entry) => (
              <Fragment key={entry.sequence}>
                {entry.gapBefore && <li className="timeline-gap">{entry.gapBefore}</li>}
                <li>
                  <div className="timeline-entry-heading">
                    <strong>{entry.name}</strong>
                    <span>{entry.kind}</span>
                  </div>
                  <div className="timeline-entry-meta">
                    <span>
                      <code>{entry.attempts}</code> attempts
                      {entry.seconds && (
                        <>
                          {" · "}
                          <code>{entry.seconds}</code>
                        </>
                      )}
                    </span>
                    <span>{entry.privilege}</span>
                    {Object.entries(entry.fields).map(([label, value]) => (
                      <span key={label}>
                        {label} <code>{value}</code>
                      </span>
                    ))}
                  </div>
                  <p>{entry.explanation}</p>
                </li>
              </Fragment>
            ))}
            {timeline.trailingGap && <li className="timeline-gap">{timeline.trailingGap}</li>}
          </ol>
        </>
      )}
    </>
  );
}
