# Conformance tests

These tests use the committed guest programs in `tests/fixtures/` in two ways:

- Execution tests run guest programs on a full machine and check the result.
  - `riscv-tests.test.ts` runs the expected tests of each enabled suite on
    `createTestBoard`. All five pinned suites are enabled. The only exclusion is
    `rv32si-p-dirty`, which needs Sv32 translation (M3). Each test must halt through HTIF with exit code 0 within 1,000,000 instruction attempts, which
    include trapping attempts. Failures report the guest test number, identify
    unexpected traps from the `other_exception` path, or show the stop reason, PC
    and original ELF disassembly. Self-modifying code may differ from that
    original disassembly.
  - `test-board.test.ts` checks that the test board can load and run the prebuilt
    `rv32ui-p-simple` ELF to HTIF success within 100,000 instruction attempts.
- Fixture inspection tests do not execute guest code. `elf.test.ts` checks ELF
  loading metadata and symbols; `disassemble.test.ts` compares disassembly with
  the committed GNU objdump output.

Each riscv-tests suite has a hand-maintained, sorted list of expected tests and
reasons for any exclusions. The fixture list check requires an ELF and a dump
for every expected test across all suites, including disabled suites and excluded
tests, and rejects unlisted fixtures. To enable a suite, add it to `enabledSuites`
in `riscv-tests.test.ts`. The runner omits only that suite's documented exclusions.

Run both kinds with `pnpm test` using the committed fixtures.
