import { memo, useEffect, useState } from "react";
import { formatAttemptSeconds } from "./format.js";
import { sbiLogPage } from "./observation/sbi-log.js";
import type { SbiLogSnapshot } from "./observation/sbi-log.js";

export interface SbiLogProps {
  generation: number;
  rate: bigint | undefined;
  getSbiLog: () => SbiLogSnapshot;
}

const refreshIntervalMs = 100;

export const SbiLog = memo(function SbiLog({ generation, ...props }: SbiLogProps) {
  const [open, setOpen] = useState(false);
  return (
    <details className="sbi-call-log" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>SBI call log</summary>
      {open && <SbiLogContents key={generation} {...props} />}
    </details>
  );
});

function SbiLogContents({ rate, getSbiLog }: Omit<SbiLogProps, "generation">) {
  const [live, setLive] = useState(getSbiLog);
  const [history, setHistory] = useState<{ snapshot: SbiLogSnapshot; page: number }>();
  const browsingHistory = history !== undefined;

  useEffect(() => {
    if (browsingHistory) return;
    const refresh = () => setLive(getSbiLog());
    refresh();
    const timer = window.setInterval(refresh, refreshIntervalMs);
    return () => window.clearInterval(timer);
  }, [browsingHistory, getSbiLog]);

  const snapshot = history?.snapshot ?? live;
  const page = history?.page ?? 0;
  const { droppedEntries, droppedReturns, evicted } = snapshot;
  const { calls, first, last, total, hasOlder, hasNewer } = sbiLogPage(snapshot, page);

  return (
    <>
      <p>
        Worker drops in trap trace: {droppedEntries.toString()} entries, {droppedReturns.toString()}{" "}
        returns
      </p>
      {evicted > 0n && <p>Older SBI calls removed from this log: {evicted.toString()}</p>}
      {calls.length === 0 ? (
        <p>No SBI calls recorded.</p>
      ) : (
        <>
          {(hasOlder || hasNewer) && (
            <div className="timeline-controls">
              <button disabled={!hasOlder} onClick={() => setHistory({ snapshot, page: page + 1 })}>
                Older calls
              </button>
              <button
                disabled={!hasNewer}
                onClick={() => setHistory(page === 1 ? undefined : { snapshot, page: page - 1 })}
              >
                Newer calls
              </button>
              <p>
                Calls {first}–{last} of {total}
              </p>
            </div>
          )}
          <ol
            key={page}
            role="list"
            aria-label="SBI calls"
            className="timeline-entries"
            tabIndex={0}
          >
            {calls.map((call) => (
              <li key={call.sequence.toString()}>
                <div className="timeline-entry-heading">
                  <strong>{call.name}</strong>
                  <span>{call.extension}</span>
                </div>
                <p>
                  <code>{call.attempt.toString()}</code> attempts
                  {rate !== undefined && (
                    <>
                      {" · "}
                      <code>{formatAttemptSeconds(call.attempt, rate)}</code>
                    </>
                  )}
                </p>
                {call.explanation && <p>{call.explanation}</p>}
                {call.args.length > 0 && (
                  <div className="timeline-entry-meta">
                    {call.args.map(({ name, value }) => (
                      <span key={name}>
                        {name} <code>{value}</code>
                      </span>
                    ))}
                  </div>
                )}
                <p>
                  Result{" "}
                  {call.result ? (
                    <code>
                      {call.result.error !== undefined && `${call.result.error} · `}
                      {call.result.value}
                    </code>
                  ) : (
                    "unavailable"
                  )}
                </p>
              </li>
            ))}
          </ol>
        </>
      )}
    </>
  );
}
