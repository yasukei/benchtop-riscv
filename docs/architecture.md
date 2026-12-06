# Architecture

benchtop-riscv is a browser-based RISC-V emulator. The web app runs bare-metal RV32IMA
ELFs and exposes the hart state. It also boots the bundled Linux guest through OpenSBI
and connects the guest console to a browser terminal. The inspector shows the
running guest's CPU state, events, device state, sampled functions and address translation.

The milestone table records the project goals. The sections that follow describe
the implementation. See [ISA support](isa-support.md) for instruction and device details
and the [changelog](../CHANGELOG.md) for changes by release.

## Goals by milestone

| Milestone | Scope                                                                                          | Done when                                                                              |
| --------- | ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| M0        | Repository scaffold, ADRs, CI                                                                  | `typecheck`, `lint`, `test`, `build` and e2e pass                                      |
| M1        | RV32I, minimal M-mode traps and CSRs, ELF loader, HTIF, test board, CLI runner, minimal web UI | all `rv32ui-p-*` riscv-tests pass                                                      |
| M2        | RV32IMA, Zicsr, Zicntr, M/S/U privilege modes, trap delegation, interrupts, CLINT              | `rv32um-p-*`, `rv32ua-p-*`, `rv32mi-p-*`, `rv32si-p-*` except `rv32si-p-dirty` pass    |
| M3        | Sv32 MMU, PLIC, UART, device tree, virt board, terminal UI                                     | `rv32si-p-dirty` and `rv32ui-v-*` pass. OpenSBI boots Linux to a shell in the browser. |
| M4        | Machine observation, seven inspector views, real-time guest pacing and tickless idle           | A browser test boots Linux, runs `ls` and exercises every inspector view.              |

Each milestone is tracked by a parent issue with sub-issues.

The `rv32ui-p` suite tests user-level instructions, but its start-up code (`env/p`) uses
`mhartid`, `mtvec`, `mepc`, `mstatus`, `ecall` and `mret`. M1 therefore includes the minimal
M-mode support needed to run it. A test passes when the guest writes `1` to the `tohost`
symbol; any other odd value `v` means test case `v >> 1` failed.

## Packages

| Package   | Responsibility                                                                  | May depend on                     |
| --------- | ------------------------------------------------------------------------------- | --------------------------------- |
| `core`    | Bus and device interfaces, stop reasons, UI⇔machine protocol                    | –                                 |
| `elf`     | ELF32 parsing: program headers, entry point, symbol table                       | `core`                            |
| `riscv`   | Hart state, decode and execute, CSRs, traps, privilege modes, MMU, disassembler | `core`                            |
| `devices` | RAM, HTIF, CLINT, PLIC, UART (ns16550a)                                         | `core`                            |
| `machine` | Boards (memory map, device wiring, reset state), image loading, device tree     | `core`, `elf`, `riscv`, `devices` |
| `web`     | React UI; hosts a machine in a Web Worker                                       | all of the above                  |

Only `web` uses DOM APIs, so every other package runs in Node and in a Web Worker. The
direction is enforced by dependency-cruiser (`.dependency-cruiser.js`); see
[ADR 0001](adr/0001-monorepo-packages-and-dependency-direction.md).

## Data flow

```
 UI (main thread)                         machine Worker
 ┌──────────────┐  UiToMachineMessage   ┌───────────────────────────────┐
 │ React views  │ ────────────────────► │ worker host                   │
 │ MachineClient│ ◄──────────────────── │   machine.run(budget)         │
 └──────────────┘  MachineToUiMessage   │     hart ── Bus ── devices    │
                                        └───────────────────────────────┘
```

- The UI and the Worker exchange plain, structured-cloneable messages defined in
  `core/src/protocol.ts` ([ADR 0004](adr/0004-machine-in-a-web-worker.md)).
- The Worker runs the machine in slices. Each `run(budget)` processes up to `budget`
  instruction attempts and returns a `StopReason`. Between slices the Worker handles
  commands such as pause and posts state snapshots.
- Emulated time follows the [virtual-time policy](adr/0003-virtual-time.md).
  Devices use the [attempt clock and interrupt deadlines](adr/0008-device-attempt-clock-and-interrupt-deadlines.md).

- When the virt board runs, the Worker anchors the board's attempt count to the host's
  monotonic clock. The board's virtual attempt rate determines how far the guest can run.
  A busy guest runs in slices of up to 10,000 attempts and waits when it gets ahead.
  The Worker caps catch-up work at 100 ms after a host stall and starts a new anchor on resume.
- When the hart waits in `wfi`, the Worker sleeps until the host time for the next
  device deadline, then skips the idle attempts in one slice. Deadlines more than 60 seconds
  away use a checkpoint every 60 seconds. With no deadline, the Worker waits for a message.
  Console input and pause cancel the sleep, advance idle attempts up to the current
  allowance, and service elapsed deadlines before applying the command. If a deadline wakes
  the hart, further guest execution waits for the next slice.
- The test board runs at full speed.

[ADR 0010](adr/0010-machine-observation.md) defines the M4 observation model for
hart and device events, guest data capture and Worker batches. The Worker sends
bounded observation batches with state snapshots. The web package decodes SBI
and Linux ABI calls, and the profile resolves sampled PCs using the bundled
[Linux and OpenSBI symbol tables](adr/0012-linux-guest-symbol-tables.md). The
inspector can walk the guest's Sv32 page tables through read-only hart inspection.

## Hart and bus

- The hart is an interpreter written in TypeScript
  ([ADR 0002](adr/0002-typescript-interpreter.md)). Registers are an `Int32Array(32)`;
  writes to `x0` are discarded. The PC is a `number` holding a u32.
- The hart sees physical memory through the `Bus` interface in `core`. RAM gets a fast path
  (direct typed-array access) so that ordinary loads and stores do not go through dynamic
  dispatch; MMIO devices go through the bus.
- For Sv32, the hart walks page tables through the physical bus and uses the resulting physical
  address for the RAM window or bus access. Page-table changes are visible on the next walk.
- Synchronous traps are raised by throwing a trap object inside the hart and caught in the execution
  loop. Traps are rare compared to instructions, so this keeps the common path simple.
- The CLINT and PLIC drive the hart's pending bits through the interrupt-source
  interface defined in `core`. The PLIC drives the machine and supervisor external
  interrupt lines.
- `wfi` can put the hart in a waiting state. The hart advances waiting attempts
  up to a device deadline or the remaining budget ([ADR 0011](adr/0011-wfi-waiting-attempts.md)).

## Boards

- The **test board** runs riscv-tests and bare-metal ELFs. RAM starts at `0x8000_0000`,
  and optional HTIF uses the ELF's `tohost` symbol. The single-hart CLINT at
  `0x0200_0000` supplies software and timer interrupts.
- The **virt board** uses QEMU's `virt` addresses for CLINT (`0x0200_0000`), PLIC
  (`0x0c00_0000`), UART (`0x1000_0000`) and RAM (`0x8000_0000`). It loads
  OpenSBI, Linux and an optional initramfs, and generates the device tree from the
  board configuration. The UART connects the guest console to the host. The
  pinned Linux kernel uses tickless idle to avoid periodic tick wakeups while idle.

## Testing

- Unit tests sit next to the code (`packages/*/src/*.test.ts`).
- Conformance tests (`tests/conformance/`) run prebuilt guest binaries from
  `tests/fixtures/` ([ADR 0005](adr/0005-prebuilt-guest-binaries-as-fixtures.md)).
- The Node boot test and the web app use the same pinned Linux guest image set
  ([ADR 0009](adr/0009-linux-guest-image-distribution.md)).
- Property tests use fast-check, e.g. encode/decode round trips and arithmetic against a
  BigInt reference.
- Playwright tests (`packages/web/e2e/`) cover the UI in Chromium.

## Releases and hosting

Versioning and the changelog follow [ADR 0006](adr/0006-versioning-changelog-and-releases.md).
The web app is deployed to GitHub Pages for each release
([ADR 0007](adr/0007-static-hosting-on-github-pages.md)).
