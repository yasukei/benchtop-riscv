import type { MemoryAccess } from "@benchtop-riscv/core";
import { translationAccessLabels } from "./observation/translation-walk.js";
import type { Workbench } from "./workbench.js";

export interface TranslationWalkProps {
  view: ReturnType<Workbench["getSnapshot"]>["translation"];
  onAddress: (address: string) => void;
  onAccess: (access: MemoryAccess) => void;
  onWalk: () => void;
}

export function TranslationWalk({ view, onAddress, onAccess, onWalk }: TranslationWalkProps) {
  const { result } = view;
  const flagLegend = result?.steps.find((step) => step.flags.length > 0)?.flags;
  return (
    <details
      className="translation-walk"
      onToggle={(event) => {
        if (event.currentTarget.open && view.available && !result && !view.pending) onWalk();
      }}
    >
      <summary>Sv32 address translation</summary>
      <p>
        Follow the page tables selected by <code>satp</code> to see where an address maps or why
        translation would fault.
      </p>
      <form
        className="translation-form"
        onSubmit={(event) => {
          event.preventDefault();
          onWalk();
        }}
      >
        <label>
          Virtual address
          <input
            value={view.address}
            placeholder={view.addressPlaceholder}
            onChange={(event) => onAddress(event.currentTarget.value)}
            aria-describedby="translation-address-help"
            aria-invalid={view.error !== "" || undefined}
            spellCheck={false}
          />
        </label>
        <label>
          Access type
          <select
            value={view.access}
            onChange={(event) => onAccess(event.currentTarget.value as MemoryAccess)}
          >
            {Object.entries(translationAccessLabels).map(([access, label]) => (
              <option key={access} value={access}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <button disabled={!view.available || view.pending}>Walk address</button>
      </form>
      <p id="translation-address-help">Leave blank to use the current PC.</p>
      {view.error && <p role="alert">{view.error}</p>}
      {view.pending && <p role="status">Walking page tables…</p>}
      {result && (
        <>
          <p>
            {result.access} at <code>{result.address}</code> in {result.privilege}.{" "}
            <code>satp</code> mode {result.mode}.
            {result.rootPpn && (
              <>
                {" "}
                Root PPN <code>{result.rootPpn}</code>.
              </>
            )}
          </p>
          {result.effectivePrivilege && <p>{result.effectivePrivilege}</p>}
          {result.status && <p>{result.status}</p>}
          {result.bits.length > 0 && (
            <dl className="translation-bits" aria-label="Virtual address bits">
              {result.bits.map(({ name, digits, range }) => (
                <div key={name}>
                  <dt>{name}</dt>
                  <dd>
                    <code>{digits}</code>
                    <small>{range}</small>
                  </dd>
                </div>
              ))}
            </dl>
          )}
          {result.rootAddress && (
            <p>
              Start at the root page table at <code>{result.rootAddress}</code>.
            </p>
          )}
          <ol className="translation-steps" aria-label="Translation steps">
            {result.steps.map((step) => (
              <li key={step.title}>
                <strong>{step.title}</strong>
                <p>
                  {step.calculation} → <code>{step.pteAddress}</code>
                </p>
                {step.pte && (
                  <>
                    <p>
                      Value <code>{step.pte}</code> · PPN <code>{step.ppn}</code>
                    </p>
                    <ul className="translation-flags" aria-label="PTE flags">
                      {step.flags.map(({ name, set }) => (
                        <li key={name} className={set ? "flag-set" : undefined}>
                          <code>
                            {name}={Number(set)}
                          </code>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
                {step.next && <p>{step.next}</p>}
              </li>
            ))}
            <li>
              <strong>{result.outcome.title}</strong>
              {result.outcome.address && (
                <>
                  {" "}
                  <code>{result.outcome.address}</code>
                </>
              )}
              <p>{result.outcome.explanation}</p>
            </li>
          </ol>
          {flagLegend && (
            <dl className="translation-legend" aria-label="PTE flag meanings">
              {flagLegend.map(({ name, explanation }) => (
                <div key={name}>
                  <dt>{name}</dt>
                  <dd>{explanation}</dd>
                </div>
              ))}
            </dl>
          )}
        </>
      )}
    </details>
  );
}
