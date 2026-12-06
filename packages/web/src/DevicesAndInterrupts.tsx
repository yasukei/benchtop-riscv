import type { DeviceInspectorView } from "./observation/device-inspector.js";

export interface DevicesAndInterruptsProps {
  view: DeviceInspectorView;
  onToggle: (open: boolean) => void;
}

export function DevicesAndInterrupts({ view, onToggle }: DevicesAndInterruptsProps) {
  return (
    <details
      className="devices-and-interrupts"
      onToggle={(event) => onToggle(event.currentTarget.open)}
    >
      <summary>Devices and interrupts</summary>
      {view ? (
        <>
          <h3>Address map</h3>
          <ul aria-label="Device address map">
            {view.regions.map(({ name, register, range, description }) => (
              <li key={register ?? name}>
                <b>{name}</b> {register && <code>{register}</code>} <code>{range}</code>
                <p>{description}</p>
              </li>
            ))}
          </ul>

          <h3>Interrupt wiring</h3>
          <p>
            State at <code>{view.attemptCount}</code> instruction attempts.
          </p>
          <dl aria-label="Interrupt line levels">
            {view.lines.map(({ route, asserted }) => (
              <div key={route}>
                <dt>{route}</dt>
                <dd>{asserted ? "High" : "Low"}</dd>
              </div>
            ))}
          </dl>

          <h3>CLINT timer</h3>
          <dl aria-label="CLINT timer">
            <div>
              <dt>
                <code>mtime</code>
              </dt>
              <dd>
                <code>{view.timer.mtime}</code>
              </dd>
            </div>
            <div>
              <dt>
                <code>mtimecmp</code>
              </dt>
              <dd>
                <code>{view.timer.mtimecmp}</code>
              </dd>
            </div>
            <div>
              <dt>Until the next timer interrupt</dt>
              <dd>{view.timer.remaining}</dd>
            </div>
          </dl>

          {view.receive && (
            <>
              <h3>Latest UART receive interrupt</h3>
              {view.receive.steps.length > 0 ? (
                <>
                  {!view.receive.complete && <p>Interrupt chain incomplete.</p>}
                  <ol aria-label="UART receive chain">
                    {view.receive.steps.map(({ stage, label, attempt, byte }) => (
                      <li key={stage}>
                        {label}
                        {byte && (
                          <>
                            {" "}
                            <code>{byte}</code>
                          </>
                        )}{" "}
                        · <code>{attempt}</code> attempts
                      </li>
                    ))}
                  </ol>
                </>
              ) : null}
              {!view.receive.complete && (
                <p>
                  {view.recording
                    ? "Press a key in the Linux terminal to record an interrupt."
                    : "Starting MMIO recording…"}
                </p>
              )}
            </>
          )}

          <h3>Recent MMIO accesses</h3>
          {view.recording && <p>Accesses are recorded from when MMIO recording starts.</p>}
          {view.workerDropped > 0n && (
            <p>
              MMIO records dropped by the Worker across all devices{" "}
              <code>{view.workerDropped.toString()}</code>
            </p>
          )}
          {view.mmio.map(({ device, name, rows, dropped }) => (
            <details key={device}>
              <summary>
                {name} accesses ({rows.length}, {dropped.toString()} older records dropped)
              </summary>
              {rows.length ? (
                <div className="device-accesses">
                  <table aria-label={`${name} MMIO accesses`}>
                    <thead>
                      <tr>
                        <th scope="col">Attempt</th>
                        <th scope="col">Operation</th>
                        <th scope="col">Register</th>
                        <th scope="col">Value</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map(({ sequence, attempt, register, operation, value }) => (
                        <tr key={sequence.toString()}>
                          <td>
                            <code>{attempt}</code>
                          </td>
                          <td>{operation}</td>
                          <td>
                            <code>{register}</code>
                          </td>
                          <td>
                            <code>{value}</code>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p>No accesses recorded.</p>
              )}
            </details>
          ))}
        </>
      ) : (
        <p>Load an ELF or boot Linux to inspect its devices.</p>
      )}
    </details>
  );
}
