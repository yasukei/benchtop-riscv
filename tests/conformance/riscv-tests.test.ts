import {
  mkdirSync,
  mkdtempDisposableSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, relative, resolve } from "node:path";
import type { StopReason } from "@benchtop-riscv/core";
import { parseElf } from "@benchtop-riscv/elf";
import type { ElfFile } from "@benchtop-riscv/elf";
import { createTestBoard } from "@benchtop-riscv/machine";
import { disassemble } from "@benchtop-riscv/riscv";
import { beforeAll, describe, expect, it } from "vitest";

interface Suite {
  expected: readonly string[];
  excluded: Readonly<Record<string, string>>;
}

// Both variants use rv32ui_sc_tests from rv32ui/Makefrag.
const rv32uiTests = [
  "add",
  "addi",
  "and",
  "andi",
  "auipc",
  "beq",
  "bge",
  "bgeu",
  "blt",
  "bltu",
  "bne",
  "fence_i",
  "jal",
  "jalr",
  "lb",
  "lbu",
  "ld_st",
  "lh",
  "lhu",
  "lui",
  "lw",
  "ma_data",
  "or",
  "ori",
  "sb",
  "sh",
  "simple",
  "sll",
  "slli",
  "slt",
  "slti",
  "sltiu",
  "sltu",
  "sra",
  "srai",
  "srl",
  "srli",
  "st_ld",
  "sub",
  "sw",
  "xor",
  "xori",
];

// Keep each expected list sorted and complete, including excluded tests.
const suites = {
  "rv32ui-p": {
    expected: rv32uiTests,
    excluded: {},
  },
  "rv32ui-v": {
    expected: rv32uiTests,
    excluded: {},
  },
  "rv32um-p": {
    expected: ["div", "divu", "mul", "mulh", "mulhsu", "mulhu", "rem", "remu"],
    excluded: {},
  },
  "rv32ua-p": {
    expected: [
      "amoadd_w",
      "amoand_w",
      "amomax_w",
      "amomaxu_w",
      "amomin_w",
      "amominu_w",
      "amoor_w",
      "amoswap_w",
      "amoxor_w",
      "lrsc",
    ],
    excluded: {},
  },
  "rv32mi-p": {
    expected: [
      "breakpoint",
      "csr",
      "illegal",
      "instret_overflow",
      "lh-misaligned",
      "lw-misaligned",
      "ma_addr",
      "ma_fetch",
      "mcsr",
      "pmpaddr",
      "sbreak",
      "scall",
      "sh-misaligned",
      "shamt",
      "sw-misaligned",
      "zicntr",
    ],
    excluded: {},
  },
  "rv32si-p": {
    expected: ["csr", "dirty", "ma_fetch", "sbreak", "scall", "wfi"],
    excluded: {},
  },
} satisfies Record<string, Suite>;

type SuiteName = keyof typeof suites;

const enabledSuites: readonly SuiteName[] = [
  "rv32ui-p",
  "rv32ui-v",
  "rv32um-p",
  "rv32ua-p",
  "rv32mi-p",
  "rv32si-p",
];
const fixtureDirectory = resolve(import.meta.dirname, "../fixtures/riscv-tests");
const makefrags = new Set(Object.keys(suites).map((suite) => `${suite.slice(0, -2)}.Makefrag`));
const expectedFiles = [
  "LICENSE",
  "README.md",
  "toolchain.txt",
  ...makefrags,
  ...Object.entries(suites).flatMap(([suite, { expected }]) =>
    expected.flatMap((test) => [`${suite}-${test}`, `${suite}-${test}.dump`]),
  ),
];
const instructionBudget = 1_000_000; // Instruction attempts, including traps; not instret.
// env/p other_exception writes TESTNUM | 1337; HTIF shifts that value right by one.
// In the pinned dumps, TESTNUM is at most 128 across the physical suites.
// Ordinary failures report TESTNUM directly, below the highest bit of the mask.
const otherExceptionMask = 1337 >>> 1;
// An M-mode trap during env/v boot can halt through wtf(), which writes 841.
// A trap from U-mode or S-mode can re-enter wtf() when its stack write faults.
const virtualBootTrapExitCode = 841 >>> 1;

function checkFixtureList(files: readonly string[]): void {
  const missing = expectedFiles.filter((name) => !files.includes(name));
  const unlisted = files.filter((name) => !expectedFiles.includes(name));
  const errors: string[] = [];
  if (missing.length > 0) errors.push(`Missing riscv-tests fixtures: ${missing.join(", ")}`);
  if (unlisted.length > 0) errors.push(`Unlisted riscv-tests fixtures: ${unlisted.join(", ")}`);
  if (errors.length > 0) throw new Error(errors.join("\n"));
}

function readFixtureList(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true, recursive: true }).map((entry) => {
    const name = relative(directory, resolve(entry.parentPath, entry.name));
    if (entry.isFile()) return name;
    return entry.isDirectory() ? `${name}/` : `${name} (non-regular file)`;
  });
}

function failureMessage(suite: SuiteName, stop: StopReason, pc: number, elf: ElfFile): string {
  if (stop.kind === "halt") {
    if (suite === "rv32ui-v") {
      if (stop.exitCode === virtualBootTrapExitCode) {
        return `Unexpected trap (riscv-tests wtf; HTIF exit code ${stop.exitCode})`;
      }
    } else if ((stop.exitCode & otherExceptionMask) === otherExceptionMask) {
      return `Unexpected trap (riscv-tests other_exception; HTIF exit code ${stop.exitCode})`;
    }
    return `Failed test number ${stop.exitCode} (HTIF exit code ${stop.exitCode})`;
  }
  const segment = elf.segments.find(
    (segment) => pc >= segment.paddr && pc + 4 <= segment.paddr + segment.fileBytes.length,
  );
  let instruction = "unavailable (PC outside file-backed ELF segments)";
  let symbol: string | undefined;
  if (segment !== undefined) {
    const offset = pc - segment.paddr;
    const bytes = segment.fileBytes;
    const word = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
      offset,
      true,
    );
    instruction = disassemble(word, pc);
    const vaddr = segment.vaddr + offset;
    symbol = elf.symbols.find(({ name, value, size, type }) => {
      if (name === "") return false;
      if (type === 2) return vaddr >= value && vaddr < value + Math.max(size, 1); // STT_FUNC
      return type === 0 && vaddr === value; // STT_NOTYPE, e.g. the trap_vector assembly label.
    })?.name;
  }
  const reason =
    stop.kind === "fatal"
      ? `fatal: ${stop.message}`
      : stop.kind === "budget"
        ? `budget exhausted after ${instructionBudget} instruction attempts`
        : stop.kind;
  // The original ELF is available without exposing the board's private RAM. Label it
  // explicitly: self-modifying code can differ from the original instruction bytes.
  const label = symbol === undefined ? "" : ` <${symbol}>`;
  const trapContext =
    suite === "rv32ui-v" && stop.kind === "budget" && (symbol === "wtf" || symbol === "trap_vector")
      ? " (unexpected trap in env/v M-mode handler)"
      : "";
  return `${reason}${trapContext}; PC 0x${pc.toString(16).padStart(8, "0")}${label}; ELF disassembly: ${instruction}`;
}

describe("riscv-tests fixture lists", () => {
  it("accounts for every committed fixture, including metadata and disabled suites", () => {
    checkFixtureList(readFixtureList(fixtureDirectory));
  });

  it.each(["unexpected.Makefrag", "nested/rv32ui-p-add"])("reports an unexpected %s", (name) => {
    using directory = mkdtempDisposableSync(resolve(tmpdir(), "riscv-tests-"));
    const file = resolve(directory.path, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "");

    const check = () => checkFixtureList(readFixtureList(directory.path));
    expect(check).toThrow("Unlisted riscv-tests fixtures:");
    expect(check).toThrow(relative(directory.path, file));
  });

  it.each(Object.entries<Suite>(suites))(
    "%s has sorted, unique names and documented exclusions",
    (_suite, { expected, excluded }) => {
      expect(expected).toEqual([...new Set(expected)].sort());
      for (const [name, reason] of Object.entries(excluded)) {
        expect(expected).toContain(name);
        expect(reason.trim()).not.toBe("");
      }
    },
  );

  it.each(["rv32ui-p-add", "rv32um-p-div"])("rejects a missing %s fixture", (name) => {
    expect(() => checkFixtureList(expectedFiles.filter((file) => file !== name))).toThrow(
      `Missing riscv-tests fixtures: ${name}`,
    );
  });

  it.each(["rv32ui-p-unlisted", "rv32um-p-unlisted"])("rejects an unlisted %s fixture", (name) => {
    expect(() => checkFixtureList([...expectedFiles, name])).toThrow(
      `Unlisted riscv-tests fixtures: ${name}`,
    );
  });
});

for (const suite of enabledSuites) {
  const { expected, excluded } = suites[suite];
  const tests = expected.filter((name) => !Object.hasOwn(excluded, name));
  describe(`${suite} riscv-tests`, () => {
    it.each(tests.map((test) => `${suite}-${test}`))("%s", (name) => {
      const elf = parseElf(readFileSync(resolve(fixtureDirectory, name)));
      const board = createTestBoard();
      board.load(elf);
      const stop = board.run(instructionBudget);
      if (stop.kind !== "halt" || stop.exitCode !== 0) {
        throw new Error(`${name}: ${failureMessage(suite, stop, board.hart.pc, elf)}`);
      }
    });
  });
}

describe("riscv-tests failure diagnostics", () => {
  let elf: ElfFile;
  beforeAll(() => {
    elf = parseElf(readFileSync(resolve(fixtureDirectory, "rv32ui-p-add")));
  });

  it.each([3, 17, 128])("reports the failing guest test number %i", (exitCode) => {
    expect(failureMessage("rv32ui-p", { kind: "halt", exitCode }, elf.entry, elf)).toBe(
      `Failed test number ${exitCode} (HTIF exit code ${exitCode})`,
    );
  });

  it.each([668, 669, 732])(
    "reports other_exception exit code %i as an unexpected trap",
    (exitCode) => {
      expect(failureMessage("rv32ui-p", { kind: "halt", exitCode }, elf.entry, elf)).toBe(
        `Unexpected trap (riscv-tests other_exception; HTIF exit code ${exitCode})`,
      );
    },
  );

  function runWithIllegalInstruction(suite: SuiteName, pc: number, instruction: number) {
    // Patch an in-memory copy so the committed fixtures stay intact.
    const elf = parseElf(readFileSync(resolve(fixtureDirectory, `${suite}-add`)));
    const segment = elf.segments.find(
      (segment) => pc >= segment.paddr && pc + 4 <= segment.paddr + segment.fileBytes.length,
    )!;
    const bytes = segment.fileBytes;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const offset = pc - segment.paddr;
    expect(view.getUint32(offset, true)).toBe(instruction);
    view.setUint32(offset, 0, true); // Illegal instruction.

    const board = createTestBoard();
    board.load(elf);
    const stop = board.run(instructionBudget);
    return { stop, pc: board.hart.pc, elf };
  }

  it.each([
    ["rv32ui-p", 0x8000_01b0, 0x00c5_8733, 669, "other_exception"], // add in test_3
    ["rv32ui-v", 0x8000_2844, 0xf140_27f3, 420, "wtf"], // csrr in vm_boot
  ] as const)(
    "reports an illegal instruction in %s that halts through the trap handler",
    (suite, pc, instruction, exitCode, handler) => {
      const { stop, pc: stopPc, elf } = runWithIllegalInstruction(suite, pc, instruction);
      expect(stop).toEqual({ kind: "halt", exitCode });
      expect(failureMessage(suite, stop, stopPc, elf)).toBe(
        `Unexpected trap (riscv-tests ${handler}; HTIF exit code ${exitCode})`,
      );
    },
  );

  it("reports budget exhaustion in the env/v trap handler after a U-mode illegal instruction", () => {
    // Replace test_3's add a4,a1,a2, which runs after vm_boot enters U-mode.
    const { stop, pc, elf } = runWithIllegalInstruction("rv32ui-v", 0x8000_2a64, 0x00c5_8733);
    expect(stop).toEqual({ kind: "budget" });
    const message = failureMessage("rv32ui-v", stop, pc, elf);
    expect(message).toContain(
      "budget exhausted after 1000000 instruction attempts (unexpected trap in env/v M-mode handler)",
    );
    // The budget can run out at the vector or inside the handler.
    expect(message).toMatch(/<(wtf|trap_vector)>; ELF disassembly:/);
  });

  it.each([
    [{ kind: "budget" }, "budget exhausted after 1000000 instruction attempts"],
    [{ kind: "fatal", message: "internal failure" }, "fatal: internal failure"],
  ] as const)("reports the stop reason, PC and disassembly for %j", (stop, reason) => {
    const message = failureMessage("rv32ui-p", stop, 0x8000_0004, elf);
    expect(message).toContain(reason);
    expect(message).toContain("PC 0x80000004 <trap_vector>; ELF disassembly: csrr\tt5,mcause");
  });

  it("keeps the stop reason and PC when disassembly is unavailable", () => {
    expect(failureMessage("rv32ui-p", { kind: "budget" }, 0, elf)).toContain(
      "PC 0x00000000; ELF disassembly: unavailable",
    );
  });
});
