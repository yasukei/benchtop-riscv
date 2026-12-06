import { pcSampleInterval } from "@benchtop-riscv/core";
import type { ProfileCommand, Workbench } from "./workbench.js";

export interface KernelProfileProps {
  view: ReturnType<Workbench["getSnapshot"]>["profile"];
  onCommand: (command: ProfileCommand) => void;
  onToggle: (open: boolean) => void;
}

export function KernelProfile({ view, onCommand, onToggle }: KernelProfileProps) {
  const { available, recording, linuxLoaded, total, dropped, loading, error, table } = view;
  return (
    <div className="kernel-profile">
      <div className="controls" role="group" aria-label="Kernel profile controls">
        <button disabled={!available} onClick={() => onCommand(recording ? "stop" : "start")}>
          {recording ? "Stop profile" : "Start profile"}
        </button>
        <button
          disabled={!available || (total === 0n && dropped === 0n)}
          onClick={() => onCommand("clear")}
        >
          Clear profile
        </button>
      </div>
      <details onToggle={(event) => onToggle(event.currentTarget.open)}>
        <summary>Kernel profile</summary>
        <p>
          The hart samples once every {pcSampleInterval.toLocaleString("en-US")} instruction
          attempts, including time spent waiting. Share estimates how much guest time each function
          or layer took. Short bursts can fall between samples.
        </p>
        {!linuxLoaded && <p>Start a profile before booting Linux to capture the boot.</p>}
        {linuxLoaded && total === 0n && <p>No samples recorded.</p>}
        {loading && <p role="status">Loading guest symbols…</p>}
        {error && (
          <>
            <p role="alert">Could not load guest symbols. {error}</p>
            <button onClick={() => onToggle(true)}>Retry symbols</button>
          </>
        )}
        {dropped > 0n && (
          <p>
            Worker dropped {dropped.toString()} sample records. A dropped record can cover several
            idle sample points.
          </p>
        )}
        {table && (
          <>
            <p>
              {total.toString()} samples · Functions are ranked by share of all retained sample
              points.
            </p>
            <table aria-label="Kernel profile samples">
              <thead>
                <tr>
                  <th scope="col">Function or activity</th>
                  <th scope="col">Samples</th>
                  <th scope="col">Share</th>
                </tr>
              </thead>
              {table.map(({ name, rows }) => (
                <tbody key={name}>
                  <tr>
                    <th scope="rowgroup" colSpan={3}>
                      {name}
                    </th>
                  </tr>
                  {rows.map((row) => (
                    <tr key={row.key}>
                      <th scope="row">{row.name}</th>
                      <td>{row.samples}</td>
                      <td>{row.share}</td>
                    </tr>
                  ))}
                </tbody>
              ))}
            </table>
          </>
        )}
      </details>
    </div>
  );
}
