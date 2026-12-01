# ISA support

The hart executes RV32IMA, Zicsr and `fence.i` (Zifencei), with minimal M-mode
and U-mode privilege support. Reset starts in M-mode. Machine-level interrupts are
implemented. PMP CSRs store configuration without enforcing it. S-mode and address
translation are planned. Zicntr provides cycle, instruction-retirement and time counters.

## Conformance

All tests in the pinned `rv32ui-p`, `rv32um-p`, `rv32ua-p` and `rv32mi-p` suites pass on `createTestBoard`
in `pnpm test`, including `ma_data` (misaligned accesses), `fence_i` (self-modifying
code), all eight M instructions, all ten A tests, and all sixteen machine-mode tests.
`rv32mi-p-illegal` takes its early exit because MPP cannot yet represent S-mode.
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
| Environment      | `ecall`, `ebreak`                                                      | Deliver synchronous traps to M-mode.                                                                    |

Division by zero returns an all-ones quotient and the dividend as the remainder.
Signed division overflow (`-2147483648 / -1`) returns the dividend as the quotient
and zero as the remainder.

| System    | Implemented instructions                                | Notes                                                                                                                                                  |
| --------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| CSR       | `csrrw`, `csrrs`, `csrrc`, `csrrwi`, `csrrsi`, `csrrci` | Swap returns the old value; set/clear suppress writes for encoded `rs1=x0` or `uimm=0`. A nonzero source register holding zero still requests a write. |
| Privilege | `mret`, `wfi`                                           | M-mode only. `wfi` is a no-op; `mret` restores mode from MPP and PC from `mepc`.                                                                       |

## Machine CSRs

| CSR                                         | Address         | Behavior                                                                                                                                                                                   |
| ------------------------------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `mstatus`                                   | `0x300`         | MIE (bit 3), MPIE (bit 7), MPP (bits 12:11), MPRV (bit 17) and TW (bit 21) are writable. MPP retains U (`00`) and M (`11`); S (`01`) and reserved (`10`) become U. Other fields read zero. |
| `misa`                                      | `0x301`         | Reads `0x40101101` (RV32IMA with U-mode). Writes are legal and ignored (WARL).                                                                                                             |
| `mie`                                       | `0x304`         | MSIE (bit 3), MTIE (bit 7), and MEIE (bit 11) are writable. Other bits read zero.                                                                                                          |
| `mtvec`                                     | `0x305`         | MODE 0 selects direct entry and MODE 1 selects vectored entry. Writes clear MODE bit 1, mapping 2 to 0 and 3 to 1.                                                                         |
| `mscratch`                                  | `0x340`         | Read/write 32-bit scratch register.                                                                                                                                                        |
| `mepc`                                      | `0x341`         | Read/write exception PC; bits 1:0 always read zero (IALIGN=32).                                                                                                                            |
| `mcause`                                    | `0x342`         | Read/write 32-bit trap cause.                                                                                                                                                              |
| `mtval`                                     | `0x343`         | Read/write 32-bit trap value.                                                                                                                                                              |
| `mip`                                       | `0x344`         | MSIP (bit 3), MTIP (bit 7), and MEIP (bit 11) reflect the device lines. CSR writes are legal and ignored. Other bits read zero.                                                            |
| `pmpcfg0`–`pmpcfg3`                         | `0x3a0`–`0x3a3` | Four configuration bytes per CSR. Bits 6:5 of each byte read zero. A write of W=1 with R=0 clears W.                                                                                       |
| `pmpaddr0`–`pmpaddr15`                      | `0x3b0`–`0x3bf` | Sixteen 32-bit PMP address registers at granularity G=0 (four bytes).                                                                                                                      |
| `tselect`, `tdata1`–`tdata3`                | `0x7a0`–`0x7a3` | No triggers exist. Reads return zero and writes are ignored.                                                                                                                               |
| `mvendorid`, `marchid`, `mimpid`, `mhartid` | `0xf11`–`0xf14` | Read-only; read zero.                                                                                                                                                                      |

All mutable CSR state resets to zero. Address bits 11:10 determine read-only
access; any requested write to a read-only CSR traps, even with a zero value.
All listed CSRs require M-mode. U-mode access and any unknown CSR access raise
illegal-instruction exceptions, including when CSRRW suppresses its read with
`rd=x0`. CSRRW/CSRRWI with `rd=x0` suppress architectural read side effects;
the implemented CSRs have no read side effects. Unsupported probes such as
`mnstatus`, `satp`, `tcontrol`, `medeleg` and `mideleg` always trap.

Setting L locks an entry's configuration byte and address register against writes
until reset. A locked TOR entry also locks the preceding address register when one
exists. Memory accesses ignore PMP configuration and `mstatus.MPRV`.

## Counter CSRs

`mcycle`/`mcycleh` (`0xb00`/`0xb80`) are the low and high halves of the
64-bit instruction-attempt counter, which includes synchronous traps and interrupt entry.
`minstret`/`minstreth` (`0xb02`/`0xb82`) are the halves of the 64-bit
instruction-retirement counter. M-mode can read and write either half. Each
counter wraps at 64 bits. An instruction that writes either half suppresses
its own increment of that counter.

`cycle`/`cycleh` (`0xc00`/`0xc80`) and `instret`/`instreth`
(`0xc02`/`0xc82`) are read-only views of the machine counters. M-mode can
always read them. In U-mode, reading either half requires the corresponding
bit in `mcounteren` (`0x306`). Only CY (bit 0), TM (bit 1), and IR (bit 2)
are writable. A disabled read or a requested write to a read-only view
raises an illegal-instruction exception.
`time` and `timeh` (`0xc01` and `0xc81`) are the read-only low and high halves of
the board's unsigned 64-bit `mtime` for the current attempt. U-mode reads require
TM. A hart without a time source raises an illegal-instruction exception on either
read.

## Memory access

`Hart` accepts a bus and an optional direct RAM window. An access uses the byte array
only if **all** its bytes are inside the window. Other accesses, including accesses
that straddle the window boundary, go through the bus as a single access; an unmapped
or partially mapped access raises a bus fault. Loads to `x0` still perform the access
and can fault. Instruction fetches must be four-byte aligned.

### Word atomics

RV32A implements `lr.w`, `sc.w`, `amoswap.w`, `amoadd.w`, `amoxor.w`, `amoand.w`,
`amoor.w`, `amomin.w`, `amomax.w`, `amominu.w`, and `amomaxu.w`. All require
four-byte alignment. The `aq` and `rl` bits have no effect on a single hart.

A successful `lr.w` returns the old word and reserves its address, replacing any
previous reservation. An aligned `sc.w` to that address stores the word and writes
0 to its destination if the store succeeds. An aligned `sc.w` with no matching
reservation writes 1 without accessing memory. Every `sc.w` clears the reservation,
including one that traps. Reset also clears it. Trap entry and `mret` preserve it.
`sret` is planned with S-mode.

Each AMO reads the old word, stores the result, and returns the old word. LR, SC and
AMOs use the normal direct RAM window and bus fallback. A bus fault during the read
or write of an AMO is a store/AMO access fault.

## Synchronous traps

| Cause | Exception                      | `mtval`                                                                                    |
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
| 11    | Environment call from M-mode   | Zero.                                                                                      |

Trap entry saves the trapping PC in `mepc` (aligned to IALIGN=32), records
`mcause` and `mtval`, copies MIE to MPIE, clears MIE, saves the current privilege
in MPP, preserves MPRV and TW, and enters M-mode at `mtvec.BASE`. A fetch bus fault retains its fetch context
and therefore cannot become a load access fault. Integer destination registers
are unchanged by trapping instructions.

`mret` restores privilege from MPP, copies MPIE to MIE, sets MPIE to one, clears
MPP to U, and resumes at `mepc`. A return to U-mode also clears MPRV.
In U-mode, `mret` and `wfi` are illegal regardless of TW.

## Machine interrupts

Before fetching an instruction, the hart checks for a line that is both pending in
`mip` and enabled in `mie`. In M-mode, `mstatus.MIE` must be set. In U-mode, MIE
does not gate delivery. Machine external (cause 11) has priority over machine software
(cause 3), followed by machine timer (cause 7).

Interrupt entry uses the same privilege and `mstatus` updates as synchronous trap entry.
It saves the interrupted instruction's PC in `mepc`, sets `mtval` to zero and records
`0x80000000 | cause` in `mcause`. Direct entry targets `mtvec.BASE`. Vectored entry
targets `mtvec.BASE + 4 * cause` for interrupts and `mtvec.BASE` for synchronous
exceptions. The source controls when its pending line clears. M-mode `wfi` continues
to retire as a no-op.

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

## Execution budget

`reset(pc)` clears the integer registers, mutable CSRs and retired-instruction
counter, resets the device clock and interrupt lines, sets M-mode, and normalizes
the PC to an unsigned 32-bit value. `run(budget)` accepts a nonnegative safe integer.
Each retired instruction, synchronous exception and interrupt entry consumes one unit.
It returns `budget` after exactly that many attempts. A zero budget does nothing.
`step()` performs one attempt and returns `budget`. The host-visible
`Hart.instret` counts retirements since reset independently of guest writes to
`minstret`.
Writes by guest instructions to `x0` are discarded. Unexpected host errors still
propagate to the caller.
