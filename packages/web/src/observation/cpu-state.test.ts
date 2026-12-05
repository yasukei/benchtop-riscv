import { cpuCsrAddresses } from "@benchtop-riscv/core";
import { describe, expect, it } from "vitest";
import { csrExplanations, decodeCsr, describeCpu } from "./cpu-state.js";

describe("CPU privilege and guest layer", () => {
  it.each([
    [3, "M-mode", "OpenSBI firmware"],
    [1, "S-mode", "Linux kernel"],
    [0, "U-mode", "User program"],
  ] as const)(
    "describes privilege %i on both boards, including while idle",
    (privilege, mode, layer) => {
      for (const waiting of [false, true]) {
        const virt = describeCpu({ board: "virt", privilege, waiting });
        expect(virt.mode.name).toBe(mode);
        expect(virt.mode.explanation).toMatch(/\S/);
        expect(virt.layer).toEqual({ name: layer, explanation: expect.stringMatching(/\S/) });
        const bareMetal = describeCpu({ board: "test", privilege, waiting });
        expect(bareMetal.mode).toEqual(virt.mode);
        expect(bareMetal.layer).toBeUndefined();
        const activity = waiting
          ? { name: "Idle", explanation: expect.stringMatching(/\bwfi\b/) }
          : undefined;
        expect(virt.activity).toEqual(activity);
        expect(bareMetal.activity).toEqual(activity);
      }
    },
  );
});

describe("CPU CSRs", () => {
  it("explains every CSR in the snapshot", () => {
    expect(Object.keys(csrExplanations)).toEqual(Object.keys(cpuCsrAddresses));
    for (const explanation of Object.values(csrExplanations)) {
      expect(explanation).toMatch(/\S/);
    }
  });

  it("decodes previous privilege, global interrupt enables and memory permissions in mstatus", () => {
    expect(decodeCsr("mstatus", 0)).toBe(
      "MPP: U-mode · SPP: U-mode · MIE: off · SIE: off · MPRV: off · SUM: off",
    );
    expect(decodeCsr("mstatus", 0x0006_190a)).toBe(
      "MPP: M-mode · SPP: S-mode · MIE: on · SIE: on · MPRV: on · SUM: on",
    );
    expect(decodeCsr("mstatus", 0x0000_0802)).toBe(
      "MPP: S-mode · SPP: U-mode · MIE: off · SIE: on · MPRV: off · SUM: off",
    );
    expect(decodeCsr("mstatus", 0x0000_1000)).toContain("MPP: Reserved");
  });

  it("lists enabled and pending interrupt names separately", () => {
    expect(decodeCsr("mie", 0)).toBe("Enabled: None");
    expect(decodeCsr("mie", 0xaaa)).toBe(
      "Enabled: Supervisor software interrupt, Machine software interrupt, Supervisor timer interrupt, Machine timer interrupt, Supervisor external interrupt, Machine external interrupt",
    );
    expect(decodeCsr("mip", 0x082)).toBe(
      "Pending: Supervisor software interrupt, Machine timer interrupt",
    );
    expect(decodeCsr("mip", 0x8000_0000)).toBe("Pending: Unknown interrupt (31)");
  });

  it.each(["mcause", "scause"] as const)("decodes interrupt and exception causes in %s", (name) => {
    expect(decodeCsr(name, 9)).toBe("Environment call from S-mode");
    expect(decodeCsr(name, 0x8000_0009)).toBe("Supervisor external interrupt");
    expect(decodeCsr(name, 15)).toBe("Store/AMO page fault");
    expect(decodeCsr(name, 16)).toBe("Unknown exception (16)");
    expect(decodeCsr(name, 0x8000_0010)).toBe("Unknown interrupt (16)");
  });

  it("decodes RV32 address translation mode and PPN independently of the ASID", () => {
    expect(decodeCsr("satp", 0)).toBe("Bare · Root physical page number: 0x0");
    expect(decodeCsr("satp", 0xffda_bcde)).toBe("Sv32 · Root physical page number: 0x1abcde");
  });
});
