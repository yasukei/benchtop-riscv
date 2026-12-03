# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
Until 1.0.0, any release may break compatibility.

## [Unreleased]

### Added

- Sv32 virtual address translation with hardware A/D updates, page-fault delegation, and MPRV, SUM and MXR permission checks. All six pinned `rv32si-p` conformance tests are enabled.
- Single-hart SiFive-layout PLIC device with level-triggered inputs and machine and supervisor interrupt contexts.
- Byte-wide ns16550a UART with host console input and output and level-triggered interrupts.
- RV32 virt device tree generation from the board's memory map, clock ratio, and interrupt wiring.
- RV32 virt board with QEMU device addresses, OpenSBI boot image loading, and a host UART API.
- All 42 pinned `rv32ui-v` conformance tests run in U-mode with Sv32 demand paging.
- Reproducible RV32IMA guest fixtures with OpenSBI, Linux and a BusyBox shell, with corresponding source.
- Node virt board runner that boots the pinned OpenSBI and Linux images to a BusyBox shell over the UART console.
- RV32 `mstatush` CSR (`0x310`) for OpenSBI startup. Reads return zero and writes are ignored.
- Boot the bundled Linux guest in the browser and use its BusyBox shell in the terminal. GitHub Pages includes the matching source archive.

### Fixed

- Raise a store access fault when `sc.w` targets unmapped physical memory, even without a reservation.
- Show unexpected machine Worker errors during Reset as a fault so Reset can be retried.
- Keep Reset disabled until a program has loaded successfully.
- Expose register values in their table cells and suppress automatic screen-reader announcements for register and instruction-count updates.
- Inspect the current instruction through Sv32 page tables and keep register snapshots available when the instruction cannot be read.

## [0.2.0] - 2026-12-01

Milestone 2 adds single-hart RV32IMA with machine, supervisor and user modes. The test
board supports trap delegation, interrupts and a CLINT driven by instruction attempts.
The browser and Node CLI run bare-metal RV32IMA ELFs.

### Added

- S-mode with trap delegation, supervisor CSRs, `sret` and `sfence.vma` in Bare mode. Five pinned `rv32si-p` conformance tests are enabled, and `rv32mi-p-illegal` exercises its S-mode checks.
- Test-board CLINT with instruction-attempt-based timer and software interrupts, and Zicntr `time` and `timeh` reads.
- U-mode reporting in `misa`, writable `mstatus.MPRV` and `TW`, PMP configuration storage, and zero-reading trigger CSRs. All sixteen pinned `rv32mi-p` conformance tests are enabled.
- Single-hart RV32A word atomics and all ten pinned `rv32ua-p` conformance tests. The web app reports `rv32ima`.
- RV32M multiplication and division, with all eight pinned `rv32um-p` conformance tests enabled.
- Machine software, timer and external interrupts, vectored traps, and a device interface for attempt-based deadlines.
- Guest cycle and instruction-retirement counters with read-only Zicntr views and U-mode access controls.

### Fixed

- Expose changed registers and the current instruction to screen readers.
- Show unexpected machine Worker errors during ELF loading or execution as a fault, and keep the previous file name when a replacement fails.

## [0.1.0] - 2026-12-01

First release (Milestone 1). Bare-metal RV32I programs run on a test board with minimal
machine-mode support, from a Node CLI and in the browser, and all 42 pinned `rv32ui-p`
riscv-tests pass. The web app is published at <https://yasukei.github.io/benchtop-riscv/>.

### Added

- Browser ELF controls for run, pause, step and reset, with status, register changes and current instruction disassembly.
- Machine Worker ELF loading, run/pause/step/reset commands and throttled execution snapshots.
- Node CLI runner for bare-metal ELFs with HTIF exit status, instruction limits and final PC disassembly.
- Documented passing RV32I conformance against all 42 pinned `rv32ui-p` riscv-tests.
- Test board with ELF loading, RAM and hart reset, and bounded HTIF result polling.
- Machine-mode CSRs, synchronous traps and M/U privilege switching with `mret`.
- HTIF polling of bare-metal program results in RAM.
- RV32I hart execution with bounded instruction slices and direct RAM access.
- RV32I, Zicsr and Zifencei instruction decoding and GNU objdump-style disassembly.
- ELF32 RISC-V executable parsing with loadable segments, entry point and symbol lookup.
- Physical address bus and little-endian RAM with a direct-access window for the hart.
- Web app shell that starts the machine Worker and shows its connection status.

[Unreleased]: https://github.com/yasukei/benchtop-riscv/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/yasukei/benchtop-riscv/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/yasukei/benchtop-riscv/releases/tag/v0.1.0
