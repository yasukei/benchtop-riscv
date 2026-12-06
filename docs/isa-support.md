# ISA support

The single hart executes RV32IMA, Zicsr and `fence.i` (Zifencei) with
M-, S- and U-mode support. Reset starts in M-mode, and eligible exceptions and
interrupts can be delegated to S-mode. The hart supports Bare and Sv32 address
translation. PMP CSRs store configuration, and memory accesses ignore it.
Zicntr provides cycle and instruction-retirement counters and exposes each
board's CLINT clock.

## RV32 virt board

`createVirtBoard` models a single hart with the QEMU virt addresses used by the
boot firmware and kernel. The device tree is generated from the configured RAM
and the actual device map.

| Region                        | Physical base | Size                             |
| ----------------------------- | ------------- | -------------------------------- |
| CLINT for hart 0              | `0x0200_0000` | 64 KiB                           |
| PLIC, hart 0 M and S contexts | `0x0c00_0000` | `0x20_2000` bytes                |
| ns16550a UART, PLIC source 10 | `0x1000_0000` | 8 bytes                          |
| RAM                           | `0x8000_0000` | 128 MiB by default, configurable |

The loader takes an OpenSBI `fw_dynamic` ELF or raw binary and its required
runtime footprint in bytes, measured from RAM base. OpenSBI can allocate scratch
space, stacks and heap past its last ELF segment. The first 4 MiB of RAM belong
to the firmware. Its file and runtime footprint must fit there. The ELF loader
uses physical addresses, zero-fills BSS, and ignores empty loadable segments
because they occupy no memory. It maps the virtual entry through its executable
segment. For position-independent `ET_DYN` firmware, the board places the
lowest loadable segment at RAM base. OpenSBI applies its own relocations.
Fixed-address `ET_EXEC` and raw firmware load from RAM base.

The little-endian RISC-V Linux `Image` starts at `0x8040_0000`, aligned to
4 MiB. The loader uses `image_size` from the version 0.2 or later 0.x header,
which includes BSS and early page tables. Above the kernel's runtime end, the
board places the optional initramfs at a 4 KiB boundary. It then places the
DTB and the 24-byte `fw_dynamic_info` at 8-byte boundaries. The DTB reservation
covers its initial `totalsize` plus `dtbGrowthMargin` (16 KiB by default). The
reservation fits within one 4 MiB window so RV32 Linux can read it with its early
page tables. OpenSBI modifies the DTB in place, and several fixups can each
extend the blob.
The default leaves room for their cumulative growth across OpenSBI versions.
The Node boot test exercises the default margin with the pinned firmware.

Loading validates the full layout and prepares all data before replacing guest
RAM. A successful load or board `reset()` restores the original boot data,
zeros the rest of RAM and starts the hart in M-mode at the firmware entry.
Register `a0` is zero for hart 0, `a1` points to the DTB, and `a2` points to
`fw_dynamic_info`. Its six little-endian RV32 words are magic `0x4942_534f`,
version 2, next address `0x8040_0000`, next mode 1 (S-mode), options 0 and
boot hart 0. The DTB carries `bootargs` and, when present, the initramfs bounds.

The hart resets before the CLINT reanchors its clock and the UART and PLIC clear
their interrupt state. The test board's ELF reload also resets the hart before
the CLINT. The virt CLINT advances one tick per 10 instruction attempts. A
nominal 100,000,000 attempts per guest second gives the DTB a 10 MHz timebase.
The browser Worker paces that attempt clock against host time and sleeps while
the hart waits for a device deadline. The pinned Linux guest uses tickless idle.
See [Worker scheduling](architecture.md#data-flow) for the host pacing policy.

Host input goes through `pushInput`. The `onTransmit` callback runs during the
guest's UART write. It can queue more input. Calls to `load`, `reset`, or `run`
must wait until the guest returns to its caller.

## Conformance

All tests in the pinned `rv32ui-p`, `rv32ui-v`, `rv32um-p`, `rv32ua-p`,
`rv32mi-p` and `rv32si-p` suites pass on `createTestBoard` in `pnpm test`.
`rv32ui-v` runs the user tests in U-mode with Sv32 demand paging.
`rv32si-p` includes `rv32si-p-dirty`. `rv32mi-p-illegal` exercises its S-mode
and TVM checks because MPP can represent S-mode and MXR is writable.
Coverage excludes all other riscv-tests suites and the signature-based
riscv-arch-test suite.
The upstream riscv-tests revision is `3df703cd52d5f0d8224e3c50bf03c6cb70efff98`
(env revision `6de71edb142be36319e380ce782c3d1830c65d68`); see
[fixture provenance](../tests/fixtures/riscv-tests/README.md).
Each test must report HTIF exit code 0 within 1,000,000 instruction attempts.

## Instructions

| Group            | Implemented instructions                                               | Notes                                                                                                   |
| ---------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Upper immediates | `lui`, `auipc`                                                         | Results wrap to 32 bits.                                                                                |
| Register ALU     | `add`, `sub`, `sll`, `slt`, `sltu`, `xor`, `srl`, `sra`, `or`, `and`   | Register shift counts use the low five bits.                                                            |
| Multiply/divide  | `mul`, `mulh`, `mulhsu`, `mulhu`, `div`, `divu`, `rem`, `remu`         | Quotients truncate toward zero.                                                                         |
| Immediate ALU    | `addi`, `slti`, `sltiu`, `xori`, `ori`, `andi`, `slli`, `srli`, `srai` | Immediates are sign-extended; shifts use five-bit counts.                                               |
| Jumps            | `jal`, `jalr`                                                          | Link is PC + 4; `jalr` clears target bit 0.                                                             |
| Branches         | `beq`, `bne`, `blt`, `bge`, `bltu`, `bgeu`                             | Only taken targets must be four-byte aligned.                                                           |
| Loads            | `lb`, `lh`, `lw`, `lbu`, `lhu`                                         | Little-endian, with sign or zero extension. Misaligned accesses are performed.                          |
| Stores           | `sb`, `sh`, `sw`                                                       | Little-endian. Misaligned accesses are performed.                                                       |
| Ordering         | `fence`, `fence.i`                                                     | No-ops: execution is sequential and there is no instruction cache. Self-modifying code is fetched anew. |
| Environment      | `ecall`, `ebreak`                                                      | Raise synchronous exceptions subject to trap delegation.                                                |

Division by zero returns an all-ones quotient and the dividend as the remainder.
Signed division overflow (`-2147483648 / -1`) returns the dividend as the quotient
and zero as the remainder.

| System    | Implemented instructions                                | Notes                                                                                                                                                  |
| --------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| CSR       | `csrrw`, `csrrs`, `csrrc`, `csrrwi`, `csrrsi`, `csrrci` | Swap returns the old value; set/clear suppress writes for encoded `rs1=x0` or `uimm=0`. A nonzero source register holding zero still requests a write. |
| Privilege | `mret`                                                  | M-mode only. Restores privilege from MPP and PC from `mepc`.                                                                                           |
| Privilege | `sret`                                                  | Legal in M-mode and in S-mode when TSR is clear. Restores privilege from SPP and PC from `sepc`.                                                       |
| Privilege | `sfence.vma`                                            | Legal in M-mode and in S-mode when TVM is clear. Illegal in U-mode. The hart walks the page tables on each translated access.                          |
| Privilege | `wfi`                                                   | Waits for a locally enabled interrupt. Legal in M-mode and in S-mode when TW is clear.                                                                 |

## Machine CSRs

| CSR                                         | Address         | Behavior                                                                                                                                                                                                |
| ------------------------------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mstatus`                                   | `0x300`         | MIE (3), MPIE (7), MPP (12:11), MPRV (17), TVM (20), TW (21), TSR (22) and the writable `sstatus` fields. MPP retains U (`00`), S (`01`) and M (`11`). Reserved `10` becomes U. Other fields read zero. |
| `misa`                                      | `0x301`         | Reads `0x40141101` (RV32IMA with S- and U-mode). Writes are legal and ignored (WARL).                                                                                                                   |
| `medeleg`                                   | `0x302`         | Bits 0–9, 12, 13 and 15 can delegate implemented exceptions to S-mode. Other bits read zero, including the M-mode environment call (11).                                                                |
| `mideleg`                                   | `0x303`         | Bits 1 (SSI), 5 (STI) and 9 (SEI) can delegate interrupts to S-mode. Other bits read zero.                                                                                                              |
| `mie`                                       | `0x304`         | Bits 1 (SSI), 3 (MSI), 5 (STI), 7 (MTI), 9 (SEI) and 11 (MEI) are writable. Other bits read zero.                                                                                                       |
| `mtvec`                                     | `0x305`         | MODE 0 selects direct entry and MODE 1 selects vectored entry. Writes clear MODE bit 1, mapping 2 to 0 and 3 to 1.                                                                                      |
| `mcounteren`                                | `0x306`         | Writable CY (0), TM (1) and IR (2) bits gate access to the corresponding Zicntr counters in S- and U-mode.                                                                                              |
| `mstatush`                                  | `0x310`         | OpenSBI clears high-half status bits during RV32 startup. Reads return zero and writes are ignored because the hart uses fixed little-endian modes and implements no high-half status extensions.       |
| `mscratch`                                  | `0x340`         | Read/write 32-bit scratch register.                                                                                                                                                                     |
| `mepc`                                      | `0x341`         | Read/write exception PC; bits 1:0 always read zero (IALIGN=32).                                                                                                                                         |
| `mcause`                                    | `0x342`         | Read/write 32-bit trap cause.                                                                                                                                                                           |
| `mtval`                                     | `0x343`         | Read/write 32-bit trap value.                                                                                                                                                                           |
| `mip`                                       | `0x344`         | MSIP (3), MTIP (7) and MEIP (11) reflect device lines. SSIP (1), STIP (5) and the software component of SEIP (9) are writable. A SEIP read includes the device line.                                    |
| `pmpcfg0`–`pmpcfg3`                         | `0x3a0`–`0x3a3` | Four configuration bytes per CSR. Bits 6:5 of each byte read zero. A write of W=1 with R=0 clears W.                                                                                                    |
| `pmpaddr0`–`pmpaddr15`                      | `0x3b0`–`0x3bf` | Sixteen 32-bit PMP address registers at granularity G=0 (four bytes).                                                                                                                                   |
| `tselect`, `tdata1`–`tdata3`                | `0x7a0`–`0x7a3` | No triggers exist. Reads return zero and writes are ignored.                                                                                                                                            |
| `mvendorid`, `marchid`, `mimpid`, `mhartid` | `0xf11`–`0xf14` | Read-only; read zero.                                                                                                                                                                                   |

All mutable CSR state resets to zero. Address bits 11:10 indicate read-only
access. Any requested write to a read-only CSR traps, even with a zero value.
The machine CSRs require M-mode. Accessing one from S- or U-mode raises an
illegal-instruction exception, as does accessing any unknown CSR. These checks
apply even when CSRRW or CSRRWI suppresses the read with `rd=x0`. The implemented
CSRs have no read side effects. Unsupported probes such as `mnstatus` and
`tcontrol` always trap.

Setting L locks an entry's configuration byte and address register against writes
until reset. A locked TOR entry also locks the preceding address register when one
exists.

## Supervisor CSRs

These CSRs are accessible in S- and M-mode. TVM also blocks S-mode access to `satp`.

| CSR          | Address | Behavior                                                                                                            |
| ------------ | ------- | ------------------------------------------------------------------------------------------------------------------- |
| `sstatus`    | `0x100` | Read/write view of SIE (1), SPIE (5), SPP (8), SUM (18) and MXR (19) in `mstatus`.                                  |
| `sie`        | `0x104` | Read/write view of the `mie` bits selected by `mideleg`. Other bits read zero.                                      |
| `stvec`      | `0x105` | Supervisor trap vector with the same MODE rules as `mtvec`.                                                         |
| `scounteren` | `0x106` | CY (0), TM (1) and IR (2) gate U-mode counter access together with `mcounteren`.                                    |
| `sscratch`   | `0x140` | Read/write 32-bit scratch register.                                                                                 |
| `sepc`       | `0x141` | Read/write exception PC with bits 1:0 fixed to zero (IALIGN=32).                                                    |
| `scause`     | `0x142` | Read/write 32-bit trap cause.                                                                                       |
| `stval`      | `0x143` | Read/write 32-bit trap value.                                                                                       |
| `sip`        | `0x144` | Read view of the `mip` bits selected by `mideleg`. A write affects only delegated SSIP.                             |
| `satp`       | `0x180` | MODE (31) selects Bare (0) or Sv32 (1). Sv32 retains all 22 bits of the root PPN. ASIDLEN is zero. Bare reads zero. |

## Counter CSRs

`mcycle`/`mcycleh` (`0xb00`/`0xb80`) are the low and high halves of the
64-bit instruction-attempt counter, which includes synchronous traps, interrupt entry
and waiting attempts.
`minstret`/`minstreth` (`0xb02`/`0xb82`) are the halves of the 64-bit
instruction-retirement counter. M-mode can read and write either half. Each
counter wraps at 64 bits. An instruction that writes either half suppresses
its own increment of that counter.

`cycle`/`cycleh` (`0xc00`/`0xc80`) and `instret`/`instreth`
(`0xc02`/`0xc82`) are read-only views of the machine counters. M-mode can
always read them. S-mode requires the corresponding bit in `mcounteren`.
U-mode requires that bit in both `mcounteren` and `scounteren`. A disabled
read or a requested write to a read-only view raises an illegal-instruction
exception.
`time` and `timeh` (`0xc01` and `0xc81`) are the read-only low and high halves of
the board's unsigned 64-bit `mtime` for the current attempt. They follow the
same privilege checks using TM. A hart without a time source raises an
illegal-instruction exception on either read.

## Memory access

`Hart` accepts a bus and an optional direct RAM window. A physical access uses the byte array
only if **all** its bytes are inside the window. Other accesses, including accesses
that straddle the window boundary, go through the bus as a single access; an unmapped
or partially mapped access raises a bus fault. Loads to `x0` still perform the access
and can fault. Instruction fetches must be four-byte aligned.

### Sv32

S-mode and U-mode use two-level page tables when `satp.MODE` selects Sv32. Leaf
entries map either 4 KiB pages or aligned 4 MiB megapages. M-mode fetches use
physical addresses. With MPRV set, M-mode data accesses, including LR/SC and AMOs,
use MPP as their effective privilege. With MPP set to S or U, they follow that
mode's translation and permission rules. Trap delegation uses the hart's
actual privilege.

SUM enables S-mode data access to user pages. S-mode fetches require supervisor
pages, and U-mode accesses require user pages. MXR allows loads, including LR,
from execute-only pages. Stores, SC and AMOs require write permission.

The hart updates A on permitted accesses and sets D on stores, SC and AMOs. A
translated SC can set D before its reservation is checked. The page walker uses
the bus for physical PTE reads and A/D writes. The physical bus routes those
accesses only to RAM. A bus fault during the walk or an address at or above
4 GiB raises an access fault for the original operation.
Invalid PTEs, disallowed accesses and misaligned megapages raise page faults.
The trap value records the virtual address.

A misaligned load or store spanning two pages is split into byte accesses.
A fault reports the virtual address of the failing byte. Earlier bytes of a
store may already have been written.

The inspector can report the page-table entries and the resulting translation or
fault without setting A or D bits or raising a guest trap. See the
[machine observation ADR](adr/0010-machine-observation.md) for the inspection model.

### Word atomics

RV32A implements `lr.w`, `sc.w`, `amoswap.w`, `amoadd.w`, `amoxor.w`, `amoand.w`,
`amoor.w`, `amomin.w`, `amomax.w`, `amominu.w`, and `amomaxu.w`. All require
four-byte alignment. The `aq` and `rl` bits have no effect on a single hart.

A successful `lr.w` returns the old word and reserves its physical address, replacing
any previous reservation. An aligned `sc.w` checks translation and permissions
before comparing the physical address. An unmapped physical target raises a store
access fault even without a reservation. It writes 0 to its destination if the store
succeeds or 1 if the reservation check fails. Every `sc.w` clears the reservation,
including one that traps. Reset also clears it. Trap entry, `mret` and `sret`
preserve it.

Each AMO reads the old word, stores the result, and returns the old word. LR, SC and
AMOs use the normal direct RAM window and bus fallback. A bus fault during the read
or write of an AMO is a store/AMO access fault.

## Synchronous traps

| Cause | Exception                      | Trap value (`mtval` or `stval`)                                                            |
| ----- | ------------------------------ | ------------------------------------------------------------------------------------------ |
| 0     | Instruction address misaligned | Target address; a jump or taken branch traps at its own PC before writing a link register. |
| 1     | Instruction access fault       | Fetch address, including an aligned unmapped PC.                                           |
| 2     | Illegal instruction            | Instruction word, including illegal CSR and privilege accesses.                            |
| 3     | Breakpoint (`ebreak`)          | Instruction PC, matching Spike.                                                            |
| 4     | Load address misaligned        | Misaligned `lr.w` address.                                                                 |
| 5     | Load access fault              | Faulting load or `lr.w` address.                                                           |
| 6     | Store/AMO address misaligned   | Misaligned `sc.w` or AMO address.                                                          |
| 7     | Store/AMO access fault         | Faulting store, `sc.w`, or AMO address.                                                    |
| 8     | Environment call from U-mode   | Zero.                                                                                      |
| 9     | Environment call from S-mode   | Zero.                                                                                      |
| 11    | Environment call from M-mode   | Zero.                                                                                      |
| 12    | Instruction page fault         | Faulting virtual fetch address.                                                            |
| 13    | Load page fault                | Faulting virtual load or LR address.                                                       |
| 15    | Store/AMO page fault           | Faulting virtual store, SC or AMO address.                                                 |

An exception from S- or U-mode enters S-mode if its `medeleg` bit is set.
Any other exception enters M-mode. Trap entry records the PC aligned to IALIGN=32,
the cause and the trap value in the destination's exception CSRs. M-mode entry
saves the previous privilege in MPP, copies MIE to MPIE and clears MIE. S-mode
entry saves the previous privilege in SPP, copies SIE to SPIE and clears SIE.
A synchronous trap targets the base of the destination's trap vector. A fetch bus
fault retains its fetch context, and an instruction that traps leaves its integer
destination register unchanged.

`mret` restores privilege from MPP, copies MPIE to MIE, sets MPIE to one,
clears MPP to U and resumes at `mepc`. `sret` uses SPP, SPIE, SIE and `sepc`
in the same way. Both instructions clear MPRV on return below M-mode.

The implementation traps on U-mode `wfi` to keep waiting under privileged
software control. The privileged ISA permits U-mode `wfi` to trap.
An interrupt that is both locally enabled and pending lets `wfi` retire without
waiting. While waiting, the hart wakes on that same condition regardless of
global enables or delegation. The normal interrupt rules then determine whether
the hart takes a trap or executes the instruction after `wfi`. Each waiting
attempt advances the device clock and `mcycle`. The hart fetches and retires
no instructions during those attempts.

## Interrupts

Before fetching an instruction, the hart checks lines that are both pending in
`mip` and enabled in `mie`. An interrupt with a set `mideleg` bit targets
S-mode. M-mode interrupts require MIE while in M-mode and are always globally
enabled in S- and U-mode. S-mode interrupts require SIE while in S-mode, are
always globally enabled in U-mode and are masked in M-mode.

All eligible M-mode interrupts take priority over eligible S-mode interrupts.
Within each destination the priority order is MEI, MSI, MTI, SEI, SSI, then STI.
The SEIP line is pending if its software bit or any attached device asserts it.
A CSR read of `mip` sees that combined value. CSR set, clear and swap instructions
update only the software bit for SEIP.

Interrupt entry uses the same status and privilege updates as synchronous entry.
It saves the interrupted instruction's PC, sets the trap value to zero, and
records `0x80000000 | cause`. Direct mode targets the destination vector's base.
Vectored mode targets the base plus four times the interrupt cause.

An interrupt source can drive lines and schedule changes on the
[device attempt clock](adr/0008-device-attempt-clock-and-interrupt-deadlines.md).

## Test board

| Physical address            | Region                                                                        |
| --------------------------- | ----------------------------------------------------------------------------- |
| `0x0200_0000`–`0x0200_ffff` | Single-hart CLINT (64 KiB).                                                   |
| `0x8000_0000` onward        | RAM (16 MiB by default). Optional HTIF uses the ELF's `tohost` symbol in RAM. |

The CLINT decodes aligned 32-bit accesses to `msip` at offset `0x0000`, the low
and high words of `mtimecmp` at `0x4000` and `0x4004`, and the low and high words
of `mtime` at `0xbff8` and `0xbffc`. Other accesses raise bus faults. Bit 0 of
`msip` drives MSIP. MTIP is pending while the unsigned `mtime` is greater than
or equal to `mtimecmp`.

`mtime` ticks every 10 [attempts](adr/0008-device-attempt-clock-and-interrupt-deadlines.md)
and wraps at 64 bits. A read observes the value at the start of its attempt.
Writing either half preserves the other half and restarts the phase so the next
tick is 10 attempts after the write. A successful ELF load resets `mtime` and
`msip` to zero, restarts the phase and clears both interrupt lines. This board
resets `mtimecmp` to all ones. A rejected load preserves the CLINT state.

## Platform-level interrupt controller

The single-hart SiFive-layout PLIC implements source IDs 1–95, including UART0's
source 10. Source 0 is reserved. Each priority and threshold keeps its low three
bits. Priority 0 suppresses the interrupt. The device exposes the nonzero
source count as `sourceCount` for the device tree's `riscv,ndev`.

| Register                   | Offset                                 |
| -------------------------- | -------------------------------------- |
| Source priority            | `0x000000 + 4 * id`                    |
| Pending bits               | `0x001000 + 4 * word`                  |
| Per-context enable bits    | `0x002000 + 0x80 * context + 4 * word` |
| Per-context threshold      | `0x200000 + 0x1000 * context`          |
| Per-context claim/complete | `0x200004 + 0x1000 * context`          |

Context 0 drives MEIP and context 1 drives SEIP. Pending and enable bits use
three 32-bit words, with source `id` at bit `id % 32` in word `floor(id / 32)`.
Source 0 always reads zero. Pending registers are read-only. Aligned word reads
of reserved offsets return zero and writes are ignored. The base must be
word-aligned. Narrow or unaligned accesses raise an access fault.

An asserted input latches a request whenever the source is free to issue one,
even with no enabled context. The request remains pending after deassertion,
as in both [QEMU v10.2.0][qemu-plic] and the [PLIC specification][plic-spec].
The PLIC uses QEMU's threshold rule. Both notification and claim require an
enabled pending source with a priority strictly above the context's threshold.
A claim at threshold 7 always returns 0. The PLIC specification permits such a
claim to return a source for polling.

A claim returns the highest-priority eligible source, with the lowest ID winning
ties. A successful claim clears the pending bit for both contexts and holds the
source until completion. It returns 0 when no source is eligible. Either context
can complete an outstanding source by writing its ID. Completion re-arms the
source and immediately latches a new request if the input is still high, as
specified by the PLIC level gateway. An MMIO change first affects interrupt
delivery at the next attempt boundary (ADR 0008). Reset clears the register
state, remembered input levels, outstanding claims and hart lines.

[qemu-plic]: https://github.com/qemu/qemu/blob/v10.2.0/hw/intc/sifive_plic.c
[plic-spec]: https://github.com/riscv/riscv-plic-spec/blob/master/riscv-plic.adoc

## ns16550a UART

The UART uses eight byte-wide registers with a register shift of 0, matching
QEMU `virt`. Halfword and word accesses raise bus faults.

| Offset | Register        | Behavior                                                                                                                                                                                                |
| ------ | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0      | RBR / THR / DLL | Reading RBR dequeues the oldest input byte or returns zero when empty. Writing THR sends a byte to the host. With LCR.DLAB set, both accesses use the divisor low byte instead.                         |
| 1      | IER / DLM       | Stores the four interrupt enable bits. Bits 0 and 1 enable receive data available and THR empty. With LCR.DLAB set, both accesses use the divisor high byte instead.                                    |
| 2      | IIR / FCR       | IIR reports receive data available (`0x04`), THR empty (`0x02`), or no interrupt (`0x01`), in that order. FCR bit 0 sets IIR bits 7:6 to `11` while enabled. Writing FCR bit 1 clears the receive FIFO. |
| 3      | LCR             | Stores all eight bits. Bit 7 selects the divisor latches.                                                                                                                                               |
| 4      | MCR             | Stores the low five bits. The modem control outputs and loopback have no effect.                                                                                                                        |
| 5      | LSR             | Bit 0 reports receive data ready. Bits 5 and 6 report THR and transmitter empty. Other bits read zero. Writes are ignored.                                                                              |
| 6      | MSR             | Reads return zero. Writes are ignored.                                                                                                                                                                  |
| 7      | SCR             | Stores a scratch byte.                                                                                                                                                                                  |

The 16-byte receive FIFO stays usable with either value of FCR bit 0.
`pushInput(bytes)` returns the number of bytes accepted. When the FIFO fills,
it preserves queued bytes and drops excess new input without setting an overrun
flag. Receive data available stays asserted while input is queued and IER bit 0
is enabled, regardless of the FCR trigger level. This lets Linux receive a single
keystroke when it selects an eight-byte trigger, without a character timeout.

A THR write clears the old THR-empty interrupt, then calls the host byte sink
synchronously. When the sink returns, the transmitter is empty and raises a new
THR-empty interrupt if IER bit 1 is enabled. Enabling IER bit 1 while the
transmitter is empty also raises it. Reading IIR acknowledges THR empty only
when it reports that source. RBR and IIR are the only reads with side effects.
The interrupt output is high while either enabled source is pending.

The divisor is stored without affecting baud rate. Transmission uses no timers.
Reset discards queued input, clears the interrupt line and zeros the stored
registers. IIR then reads `0x01` and LSR reads `0x60`.

## Execution budget

`reset(pc)` clears the integer registers, mutable CSRs, retired-instruction counter,
device attempt count, waiting state, pending interrupt lines and interrupt deadlines. It sets M-mode
and normalizes the PC to an unsigned 32-bit value.
`run(budget)` accepts a nonnegative safe integer.
Each retired instruction, synchronous exception, interrupt entry and waiting attempt
consumes one unit.
It returns `budget` after exactly that many attempts. A zero budget does nothing.
`run(budget)` can skip waiting attempts up to the next device deadline or the
end of the budget ([ADR 0011](adr/0011-wfi-waiting-attempts.md)).
`step()` performs one attempt and returns `budget`. The host-visible
`Hart.instret` counts retirements since reset independently of guest writes to
`minstret`.
Writes by guest instructions to `x0` are discarded. Unexpected host errors still
propagate to the caller.
