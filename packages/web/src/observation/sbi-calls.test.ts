import { expect, it } from "vitest";
import { decodeSbiCall, decodeSbiResult } from "./sbi-calls.js";

it.each([
  [0x10, 3, "Base", "probe_extension"],
  [0x54494d45, 0, "Timer (TIME)", "set_timer"],
  [0x735049, 0, "IPI", "send_ipi"],
  [0x52464e43, 6, "RFENCE", "remote_hfence_vvma"],
  [0x48534d, 3, "HSM", "hart_suspend"],
  [0x53525354, 0, "SRST", "system_reset"],
  [0x4442434e, 2, "DBCN", "debug_console_write_byte"],
  [0x504d55, 8, "PMU", "pmu_event_get_info"],
  [0x53555350, 0, "SUSP", "system_suspend"],
  [0x43505043, 3, "CPPC", "cppc_write"],
  [0x44425452, 7, "DBTR", "debug_disable_triggers"],
  [0x46574654, 1, "FWFT", "fwft_get"],
  [0x535345, 9, "SSE", "sse_hart_mask"],
  [0x4d505859, 7, "MPXY", "mpxy_get_notification_events"],
])("names EID %i FID %i as %s %s", (eid, fid, extension, name) => {
  const call = decodeSbiCall([0, 0, 0, 0, 0, 0, fid, eid]);
  expect(call).toMatchObject({ extension, name });
  expect(call.explanation).toBeTruthy();
});

it("uses the legacy EID as the function selector", () => {
  const names = [
    "set_timer",
    "console_putchar",
    "console_getchar",
    "clear_ipi",
    "send_ipi",
    "remote_fence_i",
    "remote_sfence_vma",
    "remote_sfence_vma_asid",
    "shutdown",
  ];
  expect(
    names.map((_, eid) => {
      const call = decodeSbiCall([1, 2, 3, 4, 5, 6, 0xfeed, eid]);
      expect(call.functionId).toBeUndefined();
      expect(call.explanation).toBeTruthy();
      return call.name;
    }),
  ).toEqual(names);
});

it("identifies known extension probes and falls back to numeric IDs and raw arguments", () => {
  expect(decodeSbiCall([0x54494d45, 0, 0, 0, 0, 0, 3, 0x10]).args).toEqual([
    { name: "extension_id", value: "Timer (TIME)" },
  ]);
  const unknownEid = 0x09000000;
  expect(decodeSbiCall([unknownEid, 0, 0, 0, 0, 0, 3, 0x10]).args).toEqual([
    { name: "extension_id", value: "0x09000000" },
  ]);
  const raw = [1, 2, 3, 4, 5, 6, 99] as const;
  expect(decodeSbiCall([...raw, unknownEid])).toMatchObject({
    extension: "0x09000000",
    name: "Function 0x00000063",
    args: raw
      .slice(0, 6)
      .map((value, index) => ({ name: `a${index}`, value: `0x0000000${value}` })),
  });
  expect(decodeSbiCall([...raw, 0x10])).toMatchObject({
    extension: "Base",
    name: "Function 0x00000063",
  });
});

it.each([0, 0x54494d45])("joins both unsigned RV32 timer words for EID %i", (eid) => {
  expect(decodeSbiCall([0x80000003, 0x80000000, 0, 0, 0, 0, 0, eid]).args).toEqual([
    { name: "stime_value (ticks)", value: "9223372039002259459" },
  ]);
});

it("joins a split physical address after the byte count", () => {
  expect(decodeSbiCall([8, 0xabcdef12, 0x1234, 0, 0, 0, 0, 0x4442434e]).args).toEqual([
    { name: "num_bytes", value: "0x00000008" },
    { name: "base_addr", value: "0x1234abcdef12" },
  ]);
});

it("decodes a signed error and an independent value for modern calls", () => {
  expect(decodeSbiResult(0x10, 0, 3)).toEqual({ error: "SBI_SUCCESS", value: "0x00000003" });
  expect(decodeSbiResult(0x10, 0xfffffffe, 0)).toEqual({
    error: "SBI_ERR_NOT_SUPPORTED",
    value: "0x00000000",
  });
  expect(decodeSbiResult(0x10, 0xfffffff2, 0)).toEqual({
    error: "SBI_ERR_DENIED_LOCKED",
    value: "0x00000000",
  });
  expect(decodeSbiResult(0x10, 0xffffff9c, 0)).toEqual({ error: "-100", value: "0x00000000" });
});
