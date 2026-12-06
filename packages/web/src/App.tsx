import { useEffect, useMemo, useSyncExternalStore } from "react";
import { Inspector } from "./Inspector.js";
import { LinuxTerminal } from "./LinuxTerminal.js";
import type { MachineClient } from "./machine-client.js";
import { Workbench } from "./workbench.js";

declare const __LINUX_ASSETS__: { directory: string; sourceHref: string; sourceIsLocal: boolean };

const linuxAssetPath = import.meta.env.BASE_URL + __LINUX_ASSETS__.directory;
const linuxSourceHref = __LINUX_ASSETS__.sourceIsLocal
  ? linuxAssetPath + __LINUX_ASSETS__.sourceHref
  : __LINUX_ASSETS__.sourceHref;

export function App({ client }: { client: MachineClient }) {
  const workbench = useMemo(() => new Workbench(client), [client]);
  const view = useSyncExternalStore(workbench.subscribe, workbench.getSnapshot);
  useEffect(() => workbench.connect(), [workbench]);

  return (
    <main className="workbench">
      <header>
        <h1>benchtop-riscv</h1>
        <p>
          Machine: <output aria-label="Machine status">{view.connection}</output>
        </p>
      </header>
      <section aria-label="Program controls" className="panel">
        <div className="linux-actions">
          <button
            disabled={!view.controls.load}
            onClick={() => void workbench.bootLinux(linuxAssetPath)}
          >
            Boot Linux
          </button>
          <a href={linuxSourceHref} download>
            Download Linux guest source
          </a>
        </div>
        <p role="status" className="linux-progress">
          {view.linuxProgress}
        </p>
        {view.bootError && <p role="alert">Linux boot failed · {view.bootError}</p>}
        <label htmlFor="elf-file">ELF file</label>
        <input
          id="elf-file"
          type="file"
          disabled={!view.controls.load}
          onChange={(event) => {
            void workbench.loadFile(event.currentTarget.files?.[0]);
            event.currentTarget.value = "";
          }}
        />
        {view.linuxLoaded ? (
          <p>Loaded system: Linux (BusyBox)</p>
        ) : (
          <p>
            Loaded file: <output aria-label="Loaded file">{view.fileName}</output>
          </p>
        )}
        {view.loading && <p role="status">Loading ELF…</p>}
        <div className="controls">
          <button disabled={!view.controls.run} onClick={() => workbench.command("run")}>
            Run
          </button>
          <button disabled={!view.controls.pause} onClick={() => workbench.command("pause")}>
            Pause
          </button>
          <button disabled={!view.controls.step} onClick={() => workbench.command("step")}>
            Step
          </button>
          <button disabled={!view.controls.reset} onClick={() => workbench.command("reset")}>
            Reset
          </button>
        </div>
        <p className="execution-status">
          Status: <output aria-label="Execution status">{view.status}</output>
          {" · "}instret: <span className="instret">{view.instret}</span>
        </p>
        {view.loadError && <p role="alert">loadError · {view.loadError}</p>}
      </section>
      <LinuxTerminal
        guestConsole={workbench.guestConsole}
        inputEnabled={view.consoleInputEnabled}
      />
      <section aria-labelledby="instruction-heading" className="panel">
        <h2 id="instruction-heading">Current instruction</h2>
        <code>{view.instruction}</code>
      </section>
      <div className="machine-state">
        <section aria-labelledby="register-heading" className="panel">
          <h2 id="register-heading">Registers</h2>
          <p>Highlighted values changed since the previous state.</p>
          <table>
            <thead>
              <tr>
                <th scope="col">Register</th>
                <th scope="col">ABI name</th>
                <th scope="col">Hex value</th>
              </tr>
            </thead>
            <tbody>
              {view.registers.map((row) => (
                <tr key={row.name} className={row.changed ? "changed" : undefined}>
                  <th scope="row">{row.name}</th>
                  <td>{row.abi}</td>
                  <td>
                    <code>{row.value}</code>
                    {row.changed && (
                      <>
                        <span className="change-marker" aria-hidden="true">
                          {" "}
                          ●
                        </span>
                        <span className="visually-hidden"> changed</span>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
        <Inspector
          cpu={view.cpu}
          generation={view.observationGeneration}
          getObservation={workbench.getObservation}
          getSbiLog={workbench.getSbiLog}
          getSyscallLog={workbench.getSyscallLog}
          rate={view.virtualAttemptsPerSecond}
          devices={{ view: view.devices, onToggle: (open) => workbench.showDevices(open) }}
          translation={{
            view: view.translation,
            onAddress: (address) => workbench.setWalkAddress(address),
            onAccess: (access) => workbench.setWalkAccess(access),
            onWalk: () => workbench.walkTranslation(),
          }}
          profile={{
            view: view.profile,
            onCommand: (command) => workbench.profileCommand(command),
            onToggle: (open) => workbench.showKernelProfile(open, linuxAssetPath),
          }}
        />
      </div>
    </main>
  );
}
