# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
Until 1.0.0, any release may break compatibility.

## [Unreleased]

## [0.4.0] - 2026-12-06

Milestone 4 adds browser inspectors for CPU state, traps and interrupts, SBI and
Linux system calls, devices, kernel profiling, and Sv32 address translation. The
Worker paces Linux guest time and sleeps between deadlines while the guest idles.

### Added

- Inspector Sv32 address translation view with virtual address bits, page-table entries and flags, and the resulting physical address or fault.
- Inspector devices and interrupts view with the board’s address map, live line levels, CLINT timer, recent MMIO accesses, and the latest confirmed UART receive interrupt chain.
- Read-only snapshots of the CLINT, PLIC and UART, with interrupt-line records and opt-in MMIO records in Worker observation batches.
- Inspector kernel profile with sampled OpenSBI and Linux functions, user and idle shares, and controls to record from boot.
- The bundled Linux guest includes function symbol tables for the kernel and OpenSBI.
- Inspector system call log with Linux RV32 call names, captured paths and bytes from writes and vectored writes, results and errno names, virtual time, and trap drop counts.
- Inspector SBI call log with firmware function names, decoded arguments and results, virtual timestamps, and drop counts.
- Inspector timeline for traps, interrupts, trap returns, `satp` writes and `wfi` events, with explanations, filters and a pause control.
- CPU state inspector beside the registers, with privilege mode, Linux guest layer, idle state and decoded control and status registers.
- Bounded Worker observation batches and browser history for traps, `satp` writes and `wfi` events, with positioned gaps for dropped records.
- Optional hart observation callbacks for traps, trap returns, `satp` writes and `wfi` wait and wake.
- Read-only hart inspection for privilege, CSRs, instruction attempts and guest virtual memory.

### Changed

- The bundled Linux guest uses tickless idle, so an idle shell wakes the browser Worker far less often.
- The browser keeps Linux guest timers in step with real time when the host can keep up. The Worker sleeps between idle guest deadlines to reduce host CPU use.
- `wfi` waits for a locally enabled interrupt. The hart can skip idle attempts to the next device deadline within its run budget.

### Fixed

- Keep browser controls busy until the Worker replies to the current request, and show a new ELF file name only after its load succeeds.

## [0.3.0] - 2026-12-03

Milestone 3 boots the bundled RV32IMA Linux guest through OpenSBI to a BusyBox shell
in the browser. Bare-metal ELF loading remains available on the test board.

### Added

- Sv32 virtual address translation with hardware A/D updates, page-fault delegation, and MPRV, SUM and MXR permission checks. All six pinned `rv32si-p` conformance tests are enabled.
- Single-hart RV32 virt board with QEMU device addresses, OpenSBI boot image loading and a generated device tree. A SiFive-layout PLIC routes external interrupts, and an ns16550a UART connects the guest console to the host.
- All 42 pinned `rv32ui-v` conformance tests run in U-mode with Sv32 demand paging.
- Browser terminal for the bundled Linux guest. The pinned OpenSBI, Linux and BusyBox images are built reproducibly, and GitHub Pages serves their matching source archive.
- Node virt board runner that boots a supplied image directory and connects the guest UART to the host terminal. Use the pinned fixture directory to boot the same guest as the browser.
- RV32 `mstatush` CSR (`0x310`) for OpenSBI startup. Reads return zero and writes are ignored.

### Fixed

- Raise a store access fault when `sc.w` targets unmapped physical memory, even without a reservation.
- Keep Reset disabled until a program has loaded successfully. Report unexpected Worker errors during Reset and let the user retry.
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

[Unreleased]: https://github.com/yasukei/benchtop-riscv/compare/v0.4.0...HEAD
[0.4.0]: https://github.com/yasukei/benchtop-riscv/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/yasukei/benchtop-riscv/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/yasukei/benchtop-riscv/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/yasukei/benchtop-riscv/releases/tag/v0.1.0
