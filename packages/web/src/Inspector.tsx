import { DevicesAndInterrupts } from "./DevicesAndInterrupts.js";
import type { DevicesAndInterruptsProps } from "./DevicesAndInterrupts.js";
import { KernelProfile } from "./KernelProfile.js";
import type { KernelProfileProps } from "./KernelProfile.js";
import { SbiLog } from "./SbiLog.js";
import type { SbiLogProps } from "./SbiLog.js";
import { SyscallLog } from "./SyscallLog.js";
import type { SyscallLogProps } from "./SyscallLog.js";
import { TranslationWalk } from "./TranslationWalk.js";
import type { TranslationWalkProps } from "./TranslationWalk.js";
import { TrapTimeline } from "./TrapTimeline.js";
import type { TrapTimelineProps } from "./TrapTimeline.js";
import type { cpuStateView } from "./workbench.js";

export function Inspector({
  cpu,
  getSbiLog,
  getSyscallLog,
  generation,
  rate,
  getObservation,
  profile,
  devices,
  translation,
}: {
  cpu: ReturnType<typeof cpuStateView>;
  profile: KernelProfileProps;
  devices: DevicesAndInterruptsProps;
  translation: TranslationWalkProps;
} & TrapTimelineProps &
  SbiLogProps &
  SyscallLogProps) {
  return (
    <section aria-labelledby="inspector-heading" className="panel inspector">
      <h2 id="inspector-heading">Inspector</h2>
      <TrapTimeline generation={generation} rate={rate} getObservation={getObservation} />
      <SbiLog generation={generation} rate={rate} getSbiLog={getSbiLog} />
      {rate !== undefined && (
        <SyscallLog generation={generation} rate={rate} getSyscallLog={getSyscallLog} />
      )}
      <KernelProfile {...profile} />
      <DevicesAndInterrupts {...devices} />
      <TranslationWalk {...translation} />
      <details open>
        <summary>CPU state</summary>
        {cpu ? (
          <>
            <dl className="cpu-state">
              <div>
                <dt>Privilege mode</dt>
                <dd>
                  <strong>{cpu.mode.name}</strong>
                  <p>{cpu.mode.explanation}</p>
                </dd>
              </div>
              {cpu.layer && (
                <div>
                  <dt>Software layer</dt>
                  <dd>
                    <strong>{cpu.layer.name}</strong>
                    <p>{cpu.layer.explanation}</p>
                  </dd>
                </div>
              )}
              {cpu.activity && (
                <div>
                  <dt>Activity</dt>
                  <dd>
                    <strong>{cpu.activity.name}</strong>
                    <p>{cpu.activity.explanation}</p>
                  </dd>
                </div>
              )}
              <div>
                <dt>Instruction attempts</dt>
                <dd>
                  <code>{cpu.attemptCount}</code>
                </dd>
              </div>
            </dl>
            <table aria-label="Control and status registers">
              <thead>
                <tr>
                  <th scope="col">CSR</th>
                  <th scope="col">Hex value</th>
                  <th scope="col">Meaning</th>
                </tr>
              </thead>
              <tbody>
                {cpu.csrs.map((csr) => (
                  <tr key={csr.name}>
                    <th scope="row">{csr.name}</th>
                    <td>
                      <code>{csr.value}</code>
                    </td>
                    <td>
                      {csr.decoded && <strong>{csr.decoded}</strong>}
                      {csr.explanation}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        ) : (
          <p>Load an ELF or boot Linux to inspect the CPU.</p>
        )}
      </details>
    </section>
  );
}
