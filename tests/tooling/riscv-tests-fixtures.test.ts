import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const fixtures = resolve(import.meta.dirname, "../fixtures/riscv-tests");
const files = readdirSync(fixtures);
const read = (name: string) => readFileSync(resolve(fixtures, name), "utf8");
const readme = read("README.md");

describe("riscv-tests fixture builder", () => {
  it("reports a missing container runtime on stderr", () => {
    const builder = resolve(import.meta.dirname, "../../scripts/build-riscv-tests.sh");
    const runtime = "does-not-exist";
    const result = spawnSync("bash", [builder], {
      encoding: "utf8",
      env: { ...process.env, CONTAINER_RUNTIME: runtime },
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(runtime);
    expect(result.stderr).toContain("CONTAINER_RUNTIME");
  });
});

describe("committed riscv-tests fixtures", () => {
  it.each(["rv32ui-p", "rv32ui-v", "rv32um-p", "rv32ua-p", "rv32mi-p", "rv32si-p"])(
    "contains exactly the upstream %s list, with a dump and README entry for each",
    (suite) => {
      const [family, environment] = suite.split("-");
      // The verbatim upstream Makefrag is the membership record, independent of the builder.
      const lines = read(`${family}.Makefrag`)
        .replaceAll(/\\\r?\n/g, " ")
        .split(/\r?\n/);
      const prefix = `${suite}-`;
      const scalarTests = `${family}_sc_tests`;
      expect(lines).toContain(
        `${family}_${environment}_tests = $(addprefix ${prefix}, $(${scalarTests}))`,
      );
      const assignment = `${scalarTests} = `;
      const list = lines.find((line) => line.startsWith(assignment))?.slice(assignment.length);
      expect(list?.trim()).toBeTruthy();
      const expected = list!
        .trim()
        .split(/\s+/)
        .map((test) => `${prefix}${test}`);
      if (family === "rv32ui") expect(expected).toContain(`${prefix}ma_data`);
      expect(files.filter((name) => name.startsWith(prefix)).sort()).toEqual(
        [...expected, ...expected.map((name) => `${name}.dump`)].sort(),
      );
      for (const name of expected) {
        expect(readme).toContain(`- \`${name}\``);
      }
    },
  );

  it("contains executable little-endian ELF32 RISC-V binaries and disassemblies", () => {
    const binaries = files.filter((name) => /^rv32\w+-[pv]-[^.]+$/.test(name));
    expect(binaries.length).toBeGreaterThan(0);
    for (const name of binaries) {
      const elf = readFileSync(resolve(fixtures, name));
      expect([...elf.subarray(0, 7)], name).toEqual([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1]);
      expect(elf.readUInt16LE(16), name).toBe(2); // ET_EXEC
      expect(elf.readUInt16LE(18), name).toBe(243); // EM_RISCV
      const dump = read(`${name}.dump`);
      expect(dump).toContain(`${name}:     file format elf32-littleriscv`);
      expect(dump).toContain("Disassembly of section .text.init:");
      expect(dump).toContain("<_start>:");
    }
  });

  it("ships the redistribution license and toolchain provenance", () => {
    expect(read("LICENSE")).toContain("Redistribution and use in source and binary forms");
    expect(readme).toContain("https://github.com/riscv-software-src/riscv-tests");
    expect(readme).toContain("env commit:");
    expect(readme).toMatch(/debian@sha256:[a-f0-9]{64}/);
    expect(readme).toContain(read("toolchain.txt").trim());
  });
});
