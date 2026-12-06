import type { Sv32Walk } from "@benchtop-riscv/core";
import { describe, expect, it } from "vitest";
import { formatTranslationWalk, parseWalkAddress } from "./translation-walk.js";

const walk: Sv32Walk = {
  address: 0xc0c0_20a0,
  access: "store",
  mode: "Sv32",
  rootPpn: 2,
  privilege: 3,
  pagedPrivilege: 1,
  mprv: true,
  sum: false,
  mxr: true,
  steps: [
    {
      level: 1,
      pteAddress: 0x2c0c,
      pte: {
        value: 0x1001,
        ppn: 4,
        flags: { V: true, R: false, W: false, X: false, U: false, G: false, A: false, D: false },
      },
      nextTable: 0x4000,
    },
    {
      level: 0,
      pteAddress: 0x4008,
      pte: {
        value: 0x1807,
        ppn: 6,
        flags: { V: true, R: true, W: true, X: false, U: false, G: false, A: false, D: false },
      },
    },
  ],
  outcome: {
    kind: "translated",
    address: 0x60a0,
    megapage: false,
    setAccessed: true,
    setDirty: true,
  },
};

describe("translation walk formatting", () => {
  it("splits the address and explains the root, pointer, flags and A/D update", () => {
    const view = formatTranslationWalk(walk);
    expect(view.bits.map(({ name, digits }) => [name, digits])).toEqual([
      ["VPN[1]", "1100000011"],
      ["VPN[0]", "0000000010"],
      ["Offset", "000010100000"],
    ]);
    expect(view.rootPpn).toBe("0x00000002");
    expect(view.rootAddress).toBe("0x00002000");
    expect(view.privilege).toBe("M-mode");
    expect(view.effectivePrivilege).toContain("S-mode");
    expect(view.status).toContain("SUM clear");
    expect(view.status).toContain("MXR set");
    expect(view.steps[0]).toMatchObject({
      pteAddress: "0x00002c0c",
      pte: "0x00001001",
      next: "Continue at table 0x00004000.",
    });
    expect(view.steps[1]?.flags).toContainEqual({
      name: "W",
      set: true,
      explanation: "Writable page",
    });
    expect(view.outcome).toMatchObject({ title: "Physical address", address: "0x000060a0" });
    expect(view.outcome.explanation).toContain("4 KiB page");
    expect(view.outcome.explanation).toContain("The hart would set A and D.");
  });

  it("explains the offset of a megapage without adding an A/D update", () => {
    const view = formatTranslationWalk({
      ...walk,
      steps: [walk.steps[0]!],
      outcome: {
        kind: "translated",
        address: 0x20a0,
        megapage: true,
        setAccessed: false,
        setDirty: false,
      },
    });
    expect(view.outcome.explanation).toContain("4 MiB megapage. VPN[0] and the byte offset");
    expect(view.outcome.explanation).not.toContain("would set");
  });

  it("preserves a 34-bit PTE address even when a read could not be attempted", () => {
    const view = formatTranslationWalk({
      ...walk,
      steps: [{ level: 1, pteAddress: 0x2_0000_0c0c }],
      outcome: { kind: "fault", reason: "pte-address-width", cause: 7 },
    });
    expect(view.steps[0]).toMatchObject({ pteAddress: "0x200000c0c", flags: [] });
    expect(view.outcome.title).toBe("Access fault (cause 7)");
    expect(view.outcome.address).toBeUndefined();
  });

  it.each([
    ["sum-clear", "needs SUM"],
    ["permission-denied", "requires W"],
    ["invalid-pte", "V is clear"],
  ] as const)("explains a %s page fault", (reason, explanation) => {
    const view = formatTranslationWalk({ ...walk, outcome: { kind: "fault", reason, cause: 15 } });
    expect(view.outcome.title).toBe("Page fault (cause 15)");
    expect(view.outcome.explanation).toContain(explanation);
  });

  it("shows one outcome and no PTE steps when Bare mode uses the address directly", () => {
    const view = formatTranslationWalk({
      ...walk,
      mode: "Bare",
      rootPpn: 0,
      pagedPrivilege: undefined,
      steps: [],
      outcome: { kind: "physical", reason: "bare", address: walk.address },
    });
    expect(view.bits).toEqual([]);
    expect(view.steps).toEqual([]);
    expect(view.rootPpn).toBeUndefined();
    expect(view.outcome.address).toBe("0xc0c020a0");
    expect(view.outcome.explanation).toContain("Bare mode");
  });
});

describe("walk address input", () => {
  it.each([
    ["", undefined],
    ["  ", undefined],
    ["0", 0],
    ["0042", 42],
    [" 0X80000000 ", 0x8000_0000],
    ["4294967295", 0xffff_ffff],
    ["0x100000000", null],
    ["-1", null],
    ["1.5", null],
    ["0x", null],
    ["1e5", null],
    ["ffff", null],
  ])("parses %j as %s", (input, address) => {
    expect(parseWalkAddress(input)).toBe(address);
  });
});
