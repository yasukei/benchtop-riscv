import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setImmediate } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import {
  allObservationMask,
  defaultObservationMask,
  observationKinds,
  ObservationKind,
  pcSampleInterval,
  pcSampleMask,
} from "@benchtop-riscv/core";
import { createVirtBoard } from "@benchtop-riscv/machine";
import { expect, it } from "vitest";
import { parseGuestSymbols } from "../../packages/web/src/observation/guest-symbols.js";
import { ObservationHistory } from "../../packages/web/src/observation/history.js";
import { ObservationRecorder } from "../../packages/web/src/observation/recorder.js";
import { readVirtImages } from "../../scripts/run-virt.js";

const fixture = fileURLToPath(new URL("../fixtures/linux-rv32/", import.meta.url));
const budget = 65_000_000;
const slice = 250_000;
const prompt = "\nbenchtop-riscv:# ";

async function boot(mask: number, signal: AbortSignal, stopAtPrompt = false) {
  const recorder = new ObservationRecorder(undefined, mask);
  const history = new ObservationHistory();
  let uart = "";
  let recordedMask = 0;
  let promptAttempt: bigint | undefined;
  const board = createVirtBoard({
    observer: recorder.observer,
    onTransmit: (byte) => {
      uart += String.fromCharCode(byte);
      if (stopAtPrompt && promptAttempt === undefined && uart.endsWith(prompt)) {
        promptAttempt = board.attemptCount;
      }
    },
  });
  recorder.setSyscallMemoryReader((address, buffer) =>
    board.hart.debugReadVirtualMemory(address, buffer, 0),
  );
  board.load(readVirtImages(fixture));
  board.hart.setPcSampling(recorder.sampling);

  for (let attempted = 0; attempted < budget; attempted += slice) {
    await setImmediate(undefined, { signal });
    const stop = board.run(slice);
    if (stop.kind !== "budget") throw new Error(`Virt board stopped: ${stop.kind}`);
    const batch = recorder.drain(1);
    const cutoff = promptAttempt;
    history.accept(
      cutoff === undefined
        ? batch
        : {
            ...batch,
            entries: batch.entries.filter(
              (entry) => entry.kind !== ObservationKind.PcSample || entry.attempt <= cutoff,
            ),
          },
      undefined,
      true,
    );
    for (const entry of batch.entries) {
      if (entry.kind !== "gap") recordedMask |= 1 << entry.kind;
    }
    for (const kind of observationKinds) {
      if (batch.dropped[kind]) recordedMask |= 1 << kind;
    }
    if (cutoff !== undefined) break;
  }

  const { hart } = board;
  return {
    recordedMask,
    history,
    promptAttempt,
    sbi: history.sbiSnapshot(),
    state: {
      attemptCount: board.attemptCount,
      pc: hart.pc,
      privilege: hart.privilege,
      registers: Array.from(hart.x),
      csrs: Array.from({ length: 4096 }, (_, address) => hart.debugReadCsr(address)),
      uart,
    },
  };
}

it("boots identically with every implemented observation kind armed and with none", async ({
  signal,
}) => {
  const off = await boot(0, signal);
  const on = await boot(allObservationMask, signal);
  expect(off.recordedMask).toBe(0);
  expect(on.recordedMask).toBe(allObservationMask);
  expect(off.state.attemptCount).toBe(BigInt(budget));
  expect(off.state.uart).toContain(prompt);
  expect(on.state).toEqual(off.state);
});

it("decodes Base probes and Timer calls from the pinned OpenSBI boot", async ({ signal }) => {
  const { sbi, recordedMask } = await boot(defaultObservationMask, signal);
  expect(recordedMask).toBe(defaultObservationMask);
  expect(sbi.calls).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        extension: "Base",
        name: "get_spec_version",
        result: { error: "SBI_SUCCESS", value: "0x03000000" },
      }),
      expect.objectContaining({
        extension: "Base",
        name: "probe_extension",
        args: [{ name: "extension_id", value: "Timer (TIME)" }],
        result: { error: "SBI_SUCCESS", value: "0x00000001" },
      }),
      expect.objectContaining({
        extension: "Timer (TIME)",
        name: "set_timer",
        args: [{ name: "stime_value (ticks)", value: expect.stringMatching(/^\d+$/) }],
        result: { error: "SBI_SUCCESS", value: "0x00000000" },
      }),
    ]),
  );
});

it("profiles the pinned guest through the first prompt and resolves hot kernel functions", async ({
  signal,
}) => {
  const { history, state, promptAttempt } = await boot(pcSampleMask, signal, true);
  expect(state.uart).toContain(prompt);
  expect(promptAttempt).toBeDefined();
  expect(history.profileStatus()).toMatchObject({
    total: promptAttempt! / BigInt(pcSampleInterval) + 1n,
    dropped: 0n,
  });
  const readSymbols = (name: string) =>
    parseGuestSymbols(gunzipSync(readFileSync(join(fixture, name))).toString("utf8"));
  const table = history.profileTable({
    firmware: readSymbols("fw_dynamic.sym.gz"),
    kernel: readSymbols("vmlinux.sym.gz"),
  });
  const functions = table.find(({ name }) => name === "Linux kernel")?.rows;
  expect(functions?.map(({ name }) => name)).toEqual(
    expect.arrayContaining(["__memset", "__memcpy", "create_pgd_mapping"]),
  );
  expect(table.find(({ name }) => name === "OpenSBI")?.rows).toEqual(
    expect.arrayContaining([expect.objectContaining({ name: "fdt_offset_ptr" })]),
  );
});
