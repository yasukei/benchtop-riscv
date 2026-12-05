import { describe, expect, it } from "vitest";
import { describeTrapCause } from "./trap-causes.js";

describe("trap causes", () => {
  it.each([
    [0, "Instruction address misaligned"],
    [1, "Instruction access fault"],
    [2, "Illegal instruction"],
    [3, "Breakpoint"],
    [4, "Load address misaligned"],
    [5, "Load access fault"],
    [6, "Store/AMO address misaligned"],
    [7, "Store/AMO access fault"],
    [8, "Environment call from U-mode"],
    [9, "Environment call from S-mode"],
    [11, "Environment call from M-mode"],
    [12, "Instruction page fault"],
    [13, "Load page fault"],
    [15, "Store/AMO page fault"],
  ])("explains exception %i", (code, name) => {
    expect(describeTrapCause(false, code)).toEqual({
      name,
      explanation: expect.stringMatching(/\.$/),
    });
  });

  it.each([
    [1, "Supervisor software interrupt"],
    [3, "Machine software interrupt"],
    [5, "Supervisor timer interrupt"],
    [7, "Machine timer interrupt"],
    [9, "Supervisor external interrupt"],
    [11, "Machine external interrupt"],
  ])("explains interrupt %i", (code, name) => {
    expect(describeTrapCause(true, code)).toEqual({
      name,
      explanation: expect.stringMatching(/\.$/),
    });
  });

  it("shows numeric codes for unknown causes", () => {
    expect(describeTrapCause(true, 31).name).toBe("Unknown interrupt (31)");
    expect(describeTrapCause(false, 31).name).toBe("Unknown exception (31)");
  });
});
