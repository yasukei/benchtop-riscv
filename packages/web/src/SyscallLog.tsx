import { memo, useEffect, useState } from "react";
import { formatAttemptSeconds } from "./format.js";
import type { SyscallLogSnapshot } from "./observation/syscall-log.js";

export interface SyscallLogProps {
  generation: number;
  rate: bigint | undefined;
  getSyscallLog: () => SyscallLogSnapshot;
}

const refreshIntervalMs = 100;

export const SyscallLog = memo(function SyscallLog({
  generation,
  rate,
  getSyscallLog,
}: SyscallLogProps) {
  const [open, setOpen] = useState(false);
  return (
    <details className="syscall-log" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>System call log</summary>
      {open && rate !== undefined && (
        <SyscallLogContents key={generation} rate={rate} getSyscallLog={getSyscallLog} />
      )}
    </details>
  );
});

function SyscallLogContents({
  rate,
  getSyscallLog,
}: {
  rate: bigint;
  getSyscallLog: SyscallLogProps["getSyscallLog"];
}) {
  const [snapshot, setSnapshot] = useState(getSyscallLog);
  useEffect(() => {
    const timer = window.setInterval(() => setSnapshot(getSyscallLog()), refreshIntervalMs);
    return () => window.clearInterval(timer);
  }, [getSyscallLog]);

  const { calls, droppedEntries, droppedReturns, evicted } = snapshot;
  return (
    <>
      <p>
        Worker drops in trap trace: {droppedEntries.toString()} entries, {droppedReturns.toString()}{" "}
        returns
      </p>
      {evicted > 0n && <p>Older system calls removed from this log: {evicted.toString()}</p>}
      {calls.length === 0 ? (
        <p>No system calls recorded.</p>
      ) : (
        <div className="syscall-scroll" role="region" aria-label="Recent system calls" tabIndex={0}>
          <table aria-label="System calls">
            <thead>
              <tr>
                <th scope="col">Virtual time</th>
                <th scope="col">Address space (root PPN)</th>
                <th scope="col">System call</th>
                <th scope="col">Result</th>
              </tr>
            </thead>
            <tbody>
              {calls.map((call) => (
                <tr key={call.sequence.toString()}>
                  <td>
                    <code>{formatAttemptSeconds(call.attempt, rate)}</code>
                  </td>
                  <td>
                    <code>{call.addressSpace}</code>
                  </td>
                  <td className="syscall-invocation">
                    <strong>{call.name}</strong>
                    <code>
                      ({call.args.map(({ name, value }) => `${name}=${value}`).join(", ")})
                    </code>
                    {call.explanation && <p>{call.explanation}</p>}
                  </td>
                  <td>{call.result}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
