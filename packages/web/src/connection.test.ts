import { describe, expect, it } from "vitest";
import type { ClientEvent } from "./machine-client.js";
import { nextConnection } from "./connection.js";

describe("nextConnection", () => {
  it("becomes ready with the reported ISA", () => {
    expect(nextConnection({ state: "connecting" }, { type: "ready", isa: "rv32i" })).toEqual({
      state: "ready",
      isa: "rv32i",
    });
  });

  const machineEvents: ClientEvent[] = [
    {
      type: "state",
      observation: { generation: 1, entries: [], dropped: {}, nextSequence: 0n },
      status: "loaded",
      pc: 0x8000_0000,
      x: Array(32).fill(0),
      instret: 0,
      cpu: undefined,
      devices: undefined,
      instruction: undefined,
      stopReason: undefined,
    },
    { type: "loadError", requestId: 1, code: "truncated", message: "Truncated image" },
    { type: "consoleOutput", bytes: Uint8Array.of(65) },
  ];
  it.each(machineEvents)("keeps the connection status on $type", (event) => {
    const connection = { state: "ready", isa: "rv32i" } as const;
    expect(nextConnection(connection, event)).toBe(connection);
  });

  it("becomes an error on a connection error", () => {
    expect(nextConnection({ state: "ready", isa: "rv32i" }, { type: "connectionError" })).toEqual({
      state: "error",
    });
  });
});
