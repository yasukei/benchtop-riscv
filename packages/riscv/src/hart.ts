import {
  BusError,
  MachineInterrupt,
  pcSampleInterval,
  SupervisorInterrupt,
} from "@benchtop-riscv/core";
import type {
  AccessSize,
  Bus,
  HartObserver,
  InterruptSource,
  MemoryAccess,
  Privilege,
  RamWindow,
  StopReason,
  Sv32Walk,
  TimeSource,
  TrapReturnInstruction,
} from "@benchtop-riscv/core";
import * as f from "./fields.js";
import { atomicResult, decodeAtomicOp } from "./atomic.js";
import {
  Csrs,
  Trap,
  mstatusMie,
  mstatusMpie,
  mstatusMpp,
  mstatusMprv,
  mstatusMxr,
  mstatusSie,
  mstatusSpie,
  mstatusSpp,
  mstatusSum,
  mstatusTsr,
  mstatusTvm,
  mstatusTw,
  satpPpnMask,
} from "./csrs.js";
import { accessFaultCause, inspectSv32, pageSize, translateSv32 } from "./sv32.js";

const budgetStop: StopReason = { kind: "budget" };
// Each epoch contains a whole number of profile intervals, so the grid also starts at offset zero.
const attemptEpochSize = 2 ** 52;
const machineTrapStatusMask = mstatusMie | mstatusMpie | mstatusMpp;
const supervisorTrapStatusMask = mstatusSie | mstatusSpie | mstatusSpp;
const interruptPriority = [
  MachineInterrupt.MEIP,
  MachineInterrupt.MSIP,
  MachineInterrupt.MTIP,
  SupervisorInterrupt.SEIP,
  SupervisorInterrupt.SSIP,
  SupervisorInterrupt.STIP,
] as const;

interface ConnectedInterruptSource {
  readonly onDeadline: () => void;
  pending: number;
  deadline: bigint | undefined;
}

function multiplyHigh(a: number, b: number, signedA: boolean, signedB: boolean): number {
  const aLow = a & 0xffff;
  const bLow = b & 0xffff;
  const aHigh = signedA ? a >> 16 : a >>> 16;
  const bHigh = signedB ? b >> 16 : b >>> 16;

  // All partial products and their carry fit exactly in a JS number.
  // Floor division propagates the carry even when the cross terms are negative.
  const middle = aHigh * bLow + aLow * bHigh + ((aLow * bLow) >>> 16);
  return aHigh * bHigh + Math.floor(middle / 0x10000);
}

function multiplyDivide(funct3: number, a: number, b: number): number {
  switch (funct3) {
    case 0: // mul
      return Math.imul(a, b);
    case 1: // mulh
      return multiplyHigh(a, b, true, true);
    case 2: // mulhsu
      return multiplyHigh(a, b, true, false);
    case 3: // mulhu
      return multiplyHigh(a, b, false, false);
    case 4: // div
      // The shared 32-bit writeback wraps INT32_MIN / -1 to INT32_MIN.
      return b === 0 ? -1 : Math.trunc(a / b);
    case 5: // divu
      return b === 0 ? -1 : Math.trunc((a >>> 0) / (b >>> 0));
    case 6: // rem
      return b === 0 ? a : a % b;
    default: // funct3 = 7 (remu)
      return b === 0 ? a : (a >>> 0) % (b >>> 0);
  }
}

/** RV32IMA interpreter with M/S/U privilege and trap delivery. */
export class Hart {
  readonly x = new Int32Array(32);
  pc = 0;
  instret = 0;
  private currentPrivilege: Privilege = 3;
  private reservation: number | undefined;
  private readonly csrs = new Csrs();
  private timeSource: TimeSource | undefined;
  private observer: HartObserver | undefined;
  private readonly interruptSources: ConnectedInterruptSource[] = [];
  private waitingForInterrupt = false;
  // Keep the per-attempt increment and comparison in exact number arithmetic.
  private attemptEpoch = 0n;
  private attemptOffset = 0;
  private nextDeadlineOffset = attemptEpochSize;
  private nextInterruptCheck = attemptEpochSize;
  private nextSampleOffset = Infinity;
  private nextBoundaryCheck = attemptEpochSize;

  constructor(
    private readonly bus: Bus,
    private readonly ram?: RamWindow,
  ) {}

  /** Connect a source whose callback refreshes its lines at each scheduled deadline. */
  connectInterruptSource(onDeadline: () => void): InterruptSource {
    const source: ConnectedInterruptSource = { onDeadline, pending: 0, deadline: undefined };
    this.interruptSources.push(source);
    return {
      setPending: (line, pending) => {
        const bit = 1 << line;
        source.pending = pending ? source.pending | bit : source.pending & ~bit;
        let combined = 0;
        for (const source of this.interruptSources) combined |= source.pending;
        this.csrs.devicePending = combined;
        this.updateInterruptCheck();
      },
      getAttemptCount: () => this.getAttemptCount(),
      setDeadline: (attempt) => {
        source.deadline = attempt;
        this.updateDeadlineCheck();
      },
    };
  }

  /** Connect the board clock for the read-only time and timeh CSRs. */
  connectTimeSource(source: TimeSource): void {
    this.timeSource = source;
  }

  /** Replace the observer, or disconnect it with undefined. Reset keeps this connection. */
  connectObserver(observer: HartObserver | undefined): void {
    this.observer = observer;
  }

  /** Arm the passive sampler on the current attempt grid, or remove its threshold. */
  setPcSampling(enabled: boolean): void {
    this.nextSampleOffset = enabled
      ? Math.ceil(this.attemptOffset / pcSampleInterval) * pcSampleInterval
      : Infinity;
    this.updateBoundaryCheck();
  }

  get privilege(): Privilege {
    return this.currentPrivilege;
  }

  /**
   * Read a CSR without changing hart state or checking guest access permissions.
   * Returns undefined when the address has no implemented CSR.
   */
  debugReadCsr(address: number): number | undefined {
    if (address !== (address & 0xfff)) return undefined;
    return this.csrs.read(address, this.timeSource);
  }

  /** Counts elapsed instruction attempts, including time spent waiting. */
  getAttemptCount(): bigint {
    return this.attemptEpoch + BigInt(this.attemptOffset);
  }

  get waiting(): boolean {
    return this.waitingForInterrupt;
  }

  /** The earliest scheduled device deadline as an absolute attempt count. */
  get nextDeadline(): bigint | undefined {
    let next: bigint | undefined;
    for (const { deadline } of this.interruptSources) {
      if (deadline !== undefined && (next === undefined || deadline < next)) next = deadline;
    }
    return next;
  }

  reset(pc: number): void {
    this.x.fill(0);
    this.pc = pc >>> 0;
    this.instret = 0;
    this.currentPrivilege = 3;
    this.csrs.reset();
    this.reservation = undefined;
    this.waitingForInterrupt = false;
    this.attemptEpoch = 0n;
    this.attemptOffset = 0;
    if (this.nextSampleOffset !== Infinity) this.nextSampleOffset = 0;
    for (const source of this.interruptSources) {
      source.pending = 0;
      source.deadline = undefined;
    }
    this.updateDeadlineCheck();
  }

  /** The budget counts attempts, including waiting, exceptions and interrupts. */
  run(budget: number): StopReason {
    if (!Number.isSafeInteger(budget) || budget < 0) {
      throw new RangeError("Instruction budget must be a nonnegative safe integer");
    }
    for (let remaining = budget; remaining > 0;) {
      if (this.waitingForInterrupt && this.attemptOffset < this.nextInterruptCheck) {
        // Leave the boundary itself for step(), including when the offset needs rebasing.
        const skipped = Math.min(remaining, this.nextInterruptCheck - this.attemptOffset);
        this.x[0] = 0;
        this.pc >>>= 0;
        this.sampleWaitingRange(this.attemptOffset + skipped);
        this.attemptOffset += skipped;
        this.csrs.countWaitingAttempts(skipped);
        remaining -= skipped;
        continue;
      }
      const stop = this.step();
      if (stop.kind !== "budget") return stop;
      remaining--;
    }
    return budgetStop;
  }

  step(): StopReason {
    this.x[0] = 0;
    this.pc >>>= 0;
    if (
      (this.attemptOffset >= this.nextBoundaryCheck && this.checkBoundary()) ||
      this.waitingForInterrupt
    ) {
      this.countAttempt();
      return budgetStop;
    }
    try {
      if ((this.pc & 3) !== 0) throw new Trap(0, this.pc);
      const word = this.load(this.pc, 4, "fetch");
      this.execute(word);
    } catch (error) {
      if (error instanceof Trap) this.enterTrap(error.cause, error.value);
      else throw error;
    }
    this.countAttempt();
    return budgetStop;
  }

  /**
   * Inspect address translation and return the physical address before any target access.
   * The walk reads page-table RAM and leaves PTEs and trap state intact.
   */
  debugTranslate(address: number, access: MemoryAccess = "fetch"): number | undefined {
    if (address !== address >>> 0) return undefined;
    const privilege = this.pagedPrivilege(access);
    if (privilege === undefined) return address;
    return translateSv32(
      this.bus,
      this.csrs.satp,
      this.csrs.mstatus,
      privilege,
      address,
      access,
      true,
    );
  }

  /** Explain translation in the current address space without executing the access. */
  debugWalkTranslation(address: number, access: MemoryAccess): Sv32Walk | undefined {
    if (address !== address >>> 0) return undefined;
    const { satp, mstatus } = this.csrs;
    const mode = satp === 0 ? "Bare" : "Sv32";
    const pagedPrivilege = this.pagedPrivilege(access);
    const details: Pick<Sv32Walk, "steps" | "outcome"> =
      pagedPrivilege === undefined
        ? {
            steps: [],
            outcome: { kind: "physical", reason: mode === "Bare" ? "bare" : "machine", address },
          }
        : inspectSv32(this.bus, satp, mstatus, pagedPrivilege, address, access);
    return {
      address,
      access,
      mode,
      rootPpn: satp & satpPpnMask,
      privilege: this.currentPrivilege,
      pagedPrivilege,
      sum: (mstatus & mstatusSum) !== 0,
      mxr: (mstatus & mstatusMxr) !== 0,
      mprv: (mstatus & mstatusMprv) !== 0,
      ...details,
    };
  }

  /**
   * Copy the readable prefix into the caller's buffer and return the byte count.
   * Use the given guest privilege with the current satp and mstatus.
   * Only RAM is read, and page-table walks leave PTEs and trap state intact.
   * The destination must be separate from guest RAM and registers. Returns zero
   * if it overlaps the register file or the direct RAM window.
   */
  debugReadVirtualMemory(address: number, buffer: Uint8Array, privilege: 0 | 1): number {
    const { satp, mstatus } = this.csrs;
    const ram = this.ram;
    if (
      buffer.buffer === this.x.buffer ||
      (ram !== undefined &&
        buffer.buffer === ram.bytes.buffer &&
        buffer.byteOffset < ram.bytes.byteOffset + ram.bytes.byteLength &&
        ram.bytes.byteOffset < buffer.byteOffset + buffer.byteLength)
    ) {
      return 0;
    }

    let copied = 0;
    while (copied < buffer.length && address === address >>> 0) {
      const physical =
        satp === 0
          ? address
          : translateSv32(this.bus, satp, mstatus, privilege, address, "load", true);
      if (physical === undefined) break;

      // The translated physical addresses stay contiguous until the next virtual page.
      const length = Math.min(buffer.length - copied, pageSize - (address % pageSize));
      let offset = 0;
      if (ram !== undefined) {
        const start = physical - ram.base;
        const end = Math.min(length, ram.bytes.length - start);
        if (start >= 0) {
          for (; offset < end; offset++) buffer[copied + offset] = ram.bytes[start + offset]!;
        }
      }
      try {
        // Use the same RAM-only bus path as the page-table walk outside the direct window.
        for (; offset < length; offset++) {
          buffer[copied + offset] = this.bus.load(physical + offset, 1, "page-table");
        }
      } catch (error) {
        if (error instanceof BusError) return copied + offset;
        throw error;
      }
      address += length;
      copied += length;
    }
    return copied;
  }

  private countAttempt(): void {
    this.attemptOffset++;
    this.csrs.countAttempt();
  }

  private updateDeadlineCheck(): void {
    const next = this.nextDeadline;
    this.nextDeadlineOffset =
      next === undefined
        ? attemptEpochSize
        : Math.min(attemptEpochSize, Number(next - this.attemptEpoch));
    this.updateInterruptCheck();
  }

  private locallyEnabledInterrupts(): number {
    return this.csrs.mie & this.csrs.mip;
  }

  private pendingInterrupts(): number {
    const { mideleg, mstatus } = this.csrs;
    const pending = this.locallyEnabledInterrupts();
    const machine = pending & ~mideleg;
    if (this.currentPrivilege === 3) return (mstatus & mstatusMie) !== 0 ? machine : 0;
    if (machine !== 0) return machine;
    return this.currentPrivilege === 0 || (mstatus & mstatusSie) !== 0 ? pending & mideleg : 0;
  }

  private updateInterruptCheck(): void {
    const pending = this.waitingForInterrupt
      ? this.locallyEnabledInterrupts()
      : this.pendingInterrupts();
    this.nextInterruptCheck = pending !== 0 ? 0 : this.nextDeadlineOffset;
    this.updateBoundaryCheck();
  }

  private updateBoundaryCheck(): void {
    this.nextBoundaryCheck = Math.min(this.nextInterruptCheck, this.nextSampleOffset);
  }

  private sampleWaitingRange(end: number): void {
    const first = this.nextSampleOffset;
    if (first >= end) return;
    const count = Math.ceil((end - first) / pcSampleInterval);
    this.nextSampleOffset = first + count * pcSampleInterval;
    this.updateBoundaryCheck();
    try {
      this.observer?.onWaitingSamples?.(this.attemptEpoch, first, count);
    } catch {
      // The guest still advances through the wait.
    }
  }

  private sampleRunningBoundary(): void {
    this.nextSampleOffset += pcSampleInterval;
    this.updateBoundaryCheck();
    try {
      this.observer?.onPcSample?.(
        this.attemptEpoch,
        this.attemptOffset,
        this.currentPrivilege,
        this.pc,
        this.csrs.satp >>> 31 !== 0,
      );
    } catch {
      // Continue to interrupt delivery or fetch on this attempt.
    }
  }

  private checkBoundary(): boolean {
    if (this.attemptOffset >= this.nextDeadlineOffset) {
      if (this.attemptOffset === attemptEpochSize) {
        this.attemptEpoch += BigInt(attemptEpochSize);
        this.attemptOffset = 0;
        this.nextSampleOffset -= attemptEpochSize;
      }
      const now = this.getAttemptCount();
      try {
        for (const source of this.interruptSources) {
          if (source.deadline !== undefined && source.deadline <= now) {
            source.deadline = undefined;
            source.onDeadline();
          }
        }
      } finally {
        this.updateDeadlineCheck();
      }
    }
    if (this.waitingForInterrupt && this.locallyEnabledInterrupts() !== 0) {
      this.waitingForInterrupt = false;
      this.updateInterruptCheck();
      try {
        this.observer?.onWfiWake?.(
          this.attemptEpoch,
          this.attemptOffset,
          this.currentPrivilege,
          this.pc,
        );
      } catch {
        // Continue to interrupt delivery or fetch on this attempt.
      }
    }
    if (this.attemptOffset >= this.nextSampleOffset) {
      if (this.waitingForInterrupt) this.sampleWaitingRange(this.attemptOffset + 1);
      else this.sampleRunningBoundary();
    }
    const pending = this.pendingInterrupts();
    if (pending !== 0) {
      for (const cause of interruptPriority) {
        if ((pending & (1 << cause)) === 0) continue;
        this.enterTrap(cause, 0, true);
        return true;
      }
    }
    return false;
  }

  // Extract fields directly: decode() produces objects intended for tooling, not this hot path.
  private execute(word: number): void {
    const rd = f.rd(word);
    const a = this.x[f.rs1(word)]!;
    const b = this.x[f.rs2(word)]!;
    const funct3 = f.funct3(word);
    const funct7 = f.funct7(word);
    let next = (this.pc + 4) >>> 0;
    let value = 0;
    let writesRd = true;
    switch (f.opcode(word)) {
      case 0x37:
        value = f.immU(word);
        break;
      case 0x17:
        value = this.pc + f.immU(word);
        break;
      case 0x6f:
        value = next;
        next = (this.pc + f.immJ(word)) >>> 0;
        break;
      case 0x67:
        if (funct3 !== 0) return this.illegal(word);
        value = next;
        next = ((a + f.immI(word)) & ~1) >>> 0;
        break;
      case 0x63: {
        writesRd = false;
        let taken: boolean;
        switch (funct3) {
          case 0:
            taken = a === b;
            break;
          case 1:
            taken = a !== b;
            break;
          case 4:
            taken = a < b;
            break;
          case 5:
            taken = a >= b;
            break;
          case 6:
            taken = a >>> 0 < b >>> 0;
            break;
          case 7:
            taken = a >>> 0 >= b >>> 0;
            break;
          default:
            return this.illegal(word);
        }
        if (taken) next = (this.pc + f.immB(word)) >>> 0;
        break;
      }
      case 0x03: {
        const address = (a + f.immI(word)) >>> 0;
        switch (funct3) {
          case 0:
            value = (this.load(address, 1) << 24) >> 24;
            break;
          case 1:
            value = (this.load(address, 2) << 16) >> 16;
            break;
          case 2:
            value = this.load(address, 4);
            break;
          case 4:
            value = this.load(address, 1) & 0xff;
            break;
          case 5:
            value = this.load(address, 2) & 0xffff;
            break;
          default:
            return this.illegal(word);
        }
        break;
      }
      case 0x23: {
        writesRd = false;
        const address = (a + f.immS(word)) >>> 0;
        switch (funct3) {
          case 0:
            this.store(address, 1, b);
            break;
          case 1:
            this.store(address, 2, b);
            break;
          case 2:
            this.store(address, 4, b);
            break;
          default:
            return this.illegal(word);
        }
        break;
      }
      case 0x13: {
        const imm = f.immI(word);
        switch (funct3) {
          case 0:
            value = a + imm;
            break;
          case 2:
            value = a < imm ? 1 : 0;
            break;
          case 3:
            value = a >>> 0 < imm >>> 0 ? 1 : 0;
            break;
          case 4:
            value = a ^ imm;
            break;
          case 6:
            value = a | imm;
            break;
          case 7:
            value = a & imm;
            break;
          case 1:
            if (funct7 !== 0) return this.illegal(word);
            value = a << f.shamt(word);
            break;
          case 5:
            if (funct7 === 0) value = a >>> f.shamt(word);
            else if (funct7 === 0x20) value = a >> f.shamt(word);
            else return this.illegal(word);
            break;
        }
        break;
      }
      case 0x33:
        if (funct7 === 1) {
          value = multiplyDivide(funct3, a, b);
          break;
        }
        if (funct7 !== 0 && !(funct7 === 0x20 && (funct3 === 0 || funct3 === 5))) {
          return this.illegal(word);
        }
        switch (funct3) {
          case 0:
            value = funct7 === 0 ? a + b : a - b;
            break;
          case 1:
            value = a << (b & 31);
            break;
          case 2:
            value = a < b ? 1 : 0;
            break;
          case 3:
            value = a >>> 0 < b >>> 0 ? 1 : 0;
            break;
          case 4:
            value = a ^ b;
            break;
          case 5:
            value = funct7 === 0 ? a >>> (b & 31) : a >> (b & 31);
            break;
          case 6:
            value = a | b;
            break;
          case 7:
            value = a & b;
            break;
        }
        break;
      case 0x2f:
        value = this.executeAtomic(word, a >>> 0, b);
        break;
      case 0x0f:
        if (funct3 !== 0 && funct3 !== 1) return this.illegal(word);
        writesRd = false;
        break;
      case 0x73:
        if (funct3 !== 0) {
          value = this.executeCsr(word);
          break;
        }
        writesRd = false;
        if (word === 0x00000073) throw new Trap(8 + this.currentPrivilege, 0);
        if (word === 0x00100073) throw new Trap(3, this.pc);
        if (word === 0x30200073 && this.currentPrivilege === 3) {
          const status = this.csrs.mstatus;
          this.currentPrivilege = ((status & mstatusMpp) >>> 11) as Privilege;
          const cleared = machineTrapStatusMask | (this.currentPrivilege === 3 ? 0 : mstatusMprv);
          this.csrs.mstatus = (status & ~cleared) | ((status & mstatusMpie) >>> 4) | mstatusMpie;
          this.updateInterruptCheck();
          return this.retireTrapReturn("mret", 3, this.csrs.mepc);
        }
        if (word === 0x10200073 && this.canExecuteSupervisor(mstatusTsr)) {
          const status = this.csrs.mstatus;
          const previousPrivilege = this.currentPrivilege;
          this.currentPrivilege = (status & mstatusSpp) !== 0 ? 1 : 0;
          this.csrs.mstatus =
            (status & ~(supervisorTrapStatusMask | mstatusMprv)) |
            ((status & mstatusSpie) >>> 4) |
            mstatusSpie;
          this.updateInterruptCheck();
          return this.retireTrapReturn("sret", previousPrivilege, this.csrs.sepc);
        }
        if (word === 0x10500073 && this.canExecuteSupervisor(mstatusTw)) {
          return this.retireWfi(next);
        }
        // The walker keeps no cached translations to invalidate.
        if (f.isSfenceVma(word) && this.canExecuteSupervisor(mstatusTvm)) break;
        return this.illegal(word);
      default:
        return this.illegal(word);
    }
    // Check before committing a jump's link register or retiring the instruction.
    if ((next & 3) !== 0) throw new Trap(0, next);
    if (writesRd && rd !== 0) this.x[rd] = value | 0;
    this.pc = next;
    this.instret++;
    this.csrs.countRetirement();
  }

  // WFI and trap returns already have aligned targets. Commit retirement
  // here before publishing either event.
  private retireSystemInstruction(next: number): void {
    this.pc = next;
    this.instret++;
    this.csrs.countRetirement();
  }

  private retireWfi(next: number): void {
    this.waitingForInterrupt = this.locallyEnabledInterrupts() === 0;
    this.updateInterruptCheck();
    this.retireSystemInstruction(next);
    if (this.waitingForInterrupt) {
      try {
        this.observer?.onWfiWait?.(
          this.attemptEpoch,
          this.attemptOffset,
          this.currentPrivilege,
          this.pc,
        );
      } catch {
        // Keep the hart waiting after a failed observation.
      }
    }
  }

  private retireTrapReturn(
    instruction: TrapReturnInstruction,
    previousPrivilege: Privilege,
    pc: number,
  ): void {
    this.retireSystemInstruction(pc);
    try {
      this.observer?.onTrapReturn?.(
        this.attemptEpoch,
        this.attemptOffset,
        instruction,
        previousPrivilege,
        this.currentPrivilege,
        this.pc,
        this.csrs.satp,
        this.csrs.sscratch,
        this.x[10]! >>> 0,
        this.x[11]! >>> 0,
      );
    } catch {
      // Keep the committed trap return and finish the attempt.
    }
  }

  private executeAtomic(word: number, address: number, source: number): number {
    const op = decodeAtomicOp(word);
    if (op === undefined) return this.illegal(word);

    const reserved = this.reservation;
    if (op === "sc.w") this.reservation = undefined;
    if ((address & 3) !== 0) throw new Trap(op === "lr.w" ? 4 : 6, address);

    const access = op === "lr.w" ? "load" : "store";
    const privilege = this.pagedPrivilege(access);
    const physical = privilege === undefined ? address : this.translate(address, access, privilege);
    if (op === "lr.w") {
      const old = this.loadPhysical(physical, 4, address, access);
      this.reservation = physical;
      return old;
    }
    if (op === "sc.w") {
      if (reserved !== physical) {
        this.checkPhysicalStoreMapping(physical, 4, address);
        return 1;
      }
      this.storePhysical(physical, 4, source, address);
      return 0;
    }
    const old = this.loadPhysical(physical, 4, address, access) | 0;
    this.storePhysical(physical, 4, atomicResult(op, old, source), address);
    return old;
  }

  private pagedPrivilege(access: MemoryAccess): 0 | 1 | undefined {
    if (this.csrs.satp === 0) return undefined;
    const status = this.csrs.mstatus;
    let privilege = this.currentPrivilege;
    if (privilege === 3 && access !== "fetch" && (status & mstatusMprv) !== 0) {
      privilege = ((status & mstatusMpp) >>> 11) as Privilege;
    }
    return privilege === 3 ? undefined : privilege;
  }

  private translate(address: number, access: MemoryAccess, privilege: 0 | 1): number {
    return translateSv32(this.bus, this.csrs.satp, this.csrs.mstatus, privilege, address, access);
  }

  private load(address: number, size: AccessSize, access: "fetch" | "load" = "load"): number {
    const privilege = this.pagedPrivilege(access);
    if (privilege === undefined) return this.loadPhysical(address, size, address, access);
    if ((address & (pageSize - 1)) + size > pageSize) {
      let value = 0;
      for (let byte = 0; byte < size; byte++) {
        value |= this.load((address + byte) >>> 0, 1, access) << (8 * byte);
      }
      return value >>> 0;
    }
    return this.loadPhysical(this.translate(address, access, privilege), size, address, access);
  }

  private store(address: number, size: AccessSize, value: number): void {
    const privilege = this.pagedPrivilege("store");
    if (privilege === undefined) {
      this.storePhysical(address, size, value, address);
    } else if ((address & (pageSize - 1)) + size > pageSize) {
      for (let byte = 0; byte < size; byte++) {
        this.store((address + byte) >>> 0, 1, value >>> (8 * byte));
      }
    } else {
      this.storePhysical(this.translate(address, "store", privilege), size, value, address);
    }
  }

  private loadPhysical(
    address: number,
    size: AccessSize,
    virtualAddress: number,
    access: MemoryAccess,
  ): number {
    const ram = this.ram;
    const offset = ram === undefined ? -1 : address - ram.base;
    if (ram !== undefined && offset >= 0 && offset + size <= ram.bytes.length) {
      const bytes = ram.bytes;
      let value = bytes[offset]!;
      if (size >= 2) value |= bytes[offset + 1]! << 8;
      if (size === 4) value |= (bytes[offset + 2]! << 16) | (bytes[offset + 3]! << 24);
      return value >>> 0;
    }
    try {
      return this.bus.load(address, size);
    } catch (error) {
      if (error instanceof BusError) throw new Trap(accessFaultCause[access], virtualAddress);
      throw error;
    }
  }

  private storePhysical(
    address: number,
    size: AccessSize,
    value: number,
    virtualAddress: number,
  ): void {
    const ram = this.ram;
    const offset = ram === undefined ? -1 : address - ram.base;
    if (ram !== undefined && offset >= 0 && offset + size <= ram.bytes.length) {
      const bytes = ram.bytes;
      bytes[offset] = value;
      if (size >= 2) bytes[offset + 1] = value >>> 8;
      if (size === 4) {
        bytes[offset + 2] = value >>> 16;
        bytes[offset + 3] = value >>> 24;
      }
      return;
    }
    try {
      this.bus.store(
        address,
        size,
        size === 4 ? value >>> 0 : value & (size === 1 ? 0xff : 0xffff),
      );
    } catch (error) {
      if (error instanceof BusError) throw new Trap(accessFaultCause.store, virtualAddress);
      throw error;
    }
  }

  private checkPhysicalStoreMapping(
    address: number,
    size: AccessSize,
    virtualAddress: number,
  ): void {
    const ram = this.ram;
    if (ram !== undefined && address >= ram.base && address - ram.base + size <= ram.bytes.length) {
      return;
    }
    try {
      this.bus.checkStoreMapping(address, size);
    } catch (error) {
      if (error instanceof BusError) throw new Trap(accessFaultCause.store, virtualAddress);
      throw error;
    }
  }

  private canExecuteSupervisor(statusMask: number): boolean {
    return (
      this.currentPrivilege === 3 ||
      (this.currentPrivilege === 1 && (this.csrs.mstatus & statusMask) === 0)
    );
  }

  private executeCsr(word: number): number {
    const address = f.csr(word);
    const funct3 = f.funct3(word);
    const operation = funct3 & 3;
    if (operation === 0 || this.currentPrivilege < ((address >>> 8) & 3)) {
      return this.illegal(word);
    }
    // RV32 user counters occupy 0xc00–0xc1f and 0xc80–0xc9f.
    // The low five address bits select the enable bit for either half.
    if (this.currentPrivilege !== 3 && (address & 0xf60) === 0xc00) {
      const enable = 1 << (address & 31);
      const { mcounteren, scounteren } = this.csrs;
      if (
        (mcounteren & enable) === 0 ||
        (this.currentPrivilege === 0 && (scounteren & enable) === 0)
      ) {
        return this.illegal(word);
      }
    }
    if (address === 0x180 && !this.canExecuteSupervisor(mstatusTvm)) return this.illegal(word);
    const source = f.rs1(word);
    const value = funct3 >= 5 ? source : this.x[source]!;
    // The encoded source, not its register value, controls write suppression.
    const writes = operation === 1 || source !== 0;
    if (writes && address >>> 10 === 3) return this.illegal(word);
    // Validate existence even when CSRRW suppresses the architectural read (rd=x0).
    // These minimal CSRs have no read side effects.
    const old = this.csrs.read(address, this.timeSource);
    if (old === undefined) return this.illegal(word);
    if (writes) {
      const writeBase = this.csrs.readForWrite(address, old);
      this.csrs.write(
        address,
        operation === 1 ? value : operation === 2 ? writeBase | value : writeBase & ~value,
      );
      switch (address) {
        case 0x180: // satp
          try {
            this.observer?.onSatpWrite?.(
              this.attemptEpoch,
              this.attemptOffset,
              this.currentPrivilege,
              old,
              this.csrs.satp,
            );
          } catch {
            // Finish the CSR instruction, including register writeback.
          }
          break;
        case 0x100: // sstatus
        case 0x104: // sie
        case 0x144: // sip
        case 0x300: // mstatus
        case 0x303: // mideleg
        case 0x304: // mie
        case 0x344: // mip
          this.updateInterruptCheck();
          break;
      }
    }
    return operation === 1 && f.rd(word) === 0 ? 0 : old;
  }

  private enterTrap(cause: number, value: number, interrupt = false): void {
    const csrs = this.csrs;
    const delegation = interrupt ? csrs.mideleg : csrs.medeleg;
    const epc = (this.pc & ~3) >>> 0;
    const trapCause = interrupt ? 0x8000_0000 + cause : cause;
    const status = csrs.mstatus;
    const previousPrivilege = this.currentPrivilege;
    let vector: number;
    if (previousPrivilege !== 3 && (delegation & (1 << cause)) !== 0) {
      csrs.sepc = epc;
      csrs.scause = trapCause;
      csrs.stval = value >>> 0;
      csrs.mstatus =
        (status & ~supervisorTrapStatusMask) |
        ((status & mstatusSie) << 4) |
        (previousPrivilege << 8);
      this.currentPrivilege = 1;
      vector = csrs.stvec;
    } else {
      csrs.mepc = epc;
      csrs.mcause = trapCause;
      csrs.mtval = value >>> 0;
      csrs.mstatus =
        (status & ~machineTrapStatusMask) |
        ((status & mstatusMie) << 4) |
        (previousPrivilege << 11);
      this.currentPrivilege = 3;
      vector = csrs.mtvec;
    }
    const offset = interrupt && (vector & 1) !== 0 ? 4 * cause : 0;
    this.pc = ((vector & ~3) + offset) >>> 0;
    this.updateInterruptCheck();

    try {
      const observer = this.observer;
      if (observer?.onTrapEntry === undefined) return;
      if (!interrupt && cause === 8 + previousPrivilege) {
        observer.onTrapEntry(
          this.attemptEpoch,
          this.attemptOffset,
          interrupt,
          cause,
          value >>> 0,
          epc,
          previousPrivilege,
          this.currentPrivilege,
          csrs.satp,
          csrs.sscratch,
          this.x[10]! >>> 0,
          this.x[11]! >>> 0,
          this.x[12]! >>> 0,
          this.x[13]! >>> 0,
          this.x[14]! >>> 0,
          this.x[15]! >>> 0,
          this.x[16]! >>> 0,
          this.x[17]! >>> 0,
        );
      } else {
        observer.onTrapEntry(
          this.attemptEpoch,
          this.attemptOffset,
          interrupt,
          cause,
          value >>> 0,
          epc,
          previousPrivilege,
          this.currentPrivilege,
          csrs.satp,
          csrs.sscratch,
        );
      }
    } catch {
      // Keep the committed trap entry and finish the attempt.
    }
  }

  private illegal(word: number): never {
    throw new Trap(2, word >>> 0);
  }
}
