import { MachineInterrupt } from "@benchtop-riscv/core";
import type { TimeSource } from "@benchtop-riscv/core";

const machineInterruptMask =
  (1 << MachineInterrupt.MSIP) | (1 << MachineInterrupt.MTIP) | (1 << MachineInterrupt.MEIP);

export const mstatusMie = 1 << 3;
export const mstatusMpie = 1 << 7;
export const mstatusMpp = 3 << 11;
export const mstatusMprv = 1 << 17;
const mstatusTw = 1 << 21;
const mstatusWritable = mstatusMie | mstatusMpie | mstatusMprv | mstatusTw;

const pmpCfgBase = 0x3a0;
const pmpAddrBase = 0x3b0;
const pmpEntryCount = 16;
const pmpLock = 1 << 7;
const pmpModeMask = 3 << 3;
const pmpTor = 1 << 3;

/** The synchronous exceptions used internally by the interpreter. */
export class Trap {
  constructor(
    readonly cause: number,
    readonly value: number,
  ) {}
}

/** CSR state. Guest access checks live in the SYSTEM executor. */
export class Csrs {
  mstatus = 0;
  mie = 0;
  mip = 0;
  mtvec = 0;
  mcounteren = 0;
  mscratch = 0;
  mepc = 0;
  mcause = 0;
  mtval = 0;
  private readonly pmpConfig = new Uint8Array(pmpEntryCount);
  private readonly pmpAddress = new Uint32Array(pmpEntryCount);
  private cycleLow = 0;
  private cycleHigh = 0;
  private instretLow = 0;
  private instretHigh = 0;
  // A write to either half overrides the corresponding increment for this instruction.
  private cycleWritten = false;
  private instretWritten = false;

  reset(): void {
    this.mstatus = this.mtvec = this.mscratch = this.mepc = this.mcause = this.mtval = 0;
    this.mcounteren = this.mie = this.mip = 0;
    this.pmpConfig.fill(0);
    this.pmpAddress.fill(0);
    this.cycleLow = this.cycleHigh = this.instretLow = this.instretHigh = 0;
    this.cycleWritten = this.instretWritten = false;
  }

  countAttempt(): void {
    if (this.cycleWritten) {
      this.cycleWritten = false;
      return;
    }
    this.cycleLow = (this.cycleLow + 1) >>> 0;
    if (this.cycleLow === 0) this.cycleHigh = (this.cycleHigh + 1) >>> 0;
  }

  countRetirement(): void {
    if (this.instretWritten) {
      this.instretWritten = false;
      return;
    }
    this.instretLow = (this.instretLow + 1) >>> 0;
    if (this.instretLow === 0) this.instretHigh = (this.instretHigh + 1) >>> 0;
  }

  /** Undefined means the CSR does not exist, including for write-only instructions. */
  read(address: number, timeSource?: TimeSource): number | undefined {
    switch (address) {
      case 0x300:
        return this.mstatus;
      case 0x301:
        return 0x40101101; // MXL=RV32, I, M, A and U. WARL writes are ignored.
      case 0xf11: // mvendorid
      case 0xf12: // marchid
      case 0xf13: // mimpid
      case 0xf14: // mhartid
        return 0;
      case 0x304:
        return this.mie;
      case 0x305:
        return this.mtvec;
      case 0x306:
        return this.mcounteren;
      case 0x340:
        return this.mscratch;
      case 0x341:
        return this.mepc;
      case 0x342:
        return this.mcause;
      case 0x343:
        return this.mtval;
      case 0x344:
        return this.mip;
      case 0xb00: // mcycle
      case 0xc00: // cycle
        return this.cycleLow;
      case 0xc01: // time
      case 0xc81: {
        // timeh
        const time = timeSource?.readTime();
        if (time === undefined) return undefined;
        return Number(BigInt.asUintN(32, time >> (address === 0xc81 ? 32n : 0n)));
      }
      case 0xb02: // minstret
      case 0xc02: // instret
        return this.instretLow;
      case 0xb80: // mcycleh
      case 0xc80: // cycleh
        return this.cycleHigh;
      case 0xb82: // minstreth
      case 0xc82: // instreth
        return this.instretHigh;
      case 0x7a0: // tselect
      case 0x7a1: // tdata1
      case 0x7a2: // tdata2
      case 0x7a3: // tdata3
        return 0; // No triggers.
      default:
        if (address >= pmpCfgBase && address < pmpCfgBase + pmpEntryCount / 4) {
          const entry = (address - pmpCfgBase) * 4;
          let value = 0;
          for (let byte = 0; byte < 4; byte++) {
            value |= this.pmpConfig[entry + byte]! << (8 * byte);
          }
          return value >>> 0;
        }
        if (address >= pmpAddrBase && address < pmpAddrBase + pmpEntryCount) {
          return this.pmpAddress[address - pmpAddrBase];
        }
        return undefined;
    }
  }

  write(address: number, value: number): void {
    value >>>= 0;
    switch (address) {
      case 0x300:
        // Unsupported MPP values become U.
        this.mstatus =
          (value & mstatusWritable) | ((value & mstatusMpp) === mstatusMpp ? mstatusMpp : 0);
        break;
      case 0x304:
        this.mie = value & machineInterruptMask;
        break;
      case 0x305:
        this.mtvec = (value & ~2) >>> 0;
        break;
      case 0x306:
        this.mcounteren = value & 7;
        break;
      case 0x340:
        this.mscratch = value;
        break;
      case 0x341:
        this.mepc = (value & ~3) >>> 0;
        break;
      case 0x342:
        this.mcause = value;
        break;
      case 0x343:
        this.mtval = value;
        break;
      case 0x344:
        // The pending bits are driven by interrupt sources.
        break;
      case 0xb00:
        this.cycleLow = value;
        this.cycleWritten = true;
        break;
      case 0xb02:
        this.instretLow = value;
        this.instretWritten = true;
        break;
      case 0xb80:
        this.cycleHigh = value;
        this.cycleWritten = true;
        break;
      case 0xb82:
        this.instretHigh = value;
        this.instretWritten = true;
        break;
      default:
        if (address >= pmpCfgBase && address < pmpCfgBase + pmpEntryCount / 4) {
          this.writePmpConfig((address - pmpCfgBase) * 4, value);
        } else if (address >= pmpAddrBase && address < pmpAddrBase + pmpEntryCount) {
          this.writePmpAddress(address - pmpAddrBase, value);
        }
        // Fixed CSRs, including misa and the trigger CSRs, ignore writes.
        break;
    }
  }

  private writePmpConfig(entry: number, value: number): void {
    for (let byte = 0; byte < 4; byte++, entry++) {
      if ((this.pmpConfig[entry]! & pmpLock) !== 0) continue;
      let config = (value >>> (8 * byte)) & 0x9f; // Reserved bits 6:5 read zero.
      if ((config & 1) === 0) config &= ~2; // W requires R.
      this.pmpConfig[entry] = config;
    }
  }

  private writePmpAddress(entry: number, value: number): void {
    if ((this.pmpConfig[entry]! & pmpLock) !== 0) return;
    // A locked TOR entry protects the preceding address as its lower bound.
    const nextConfig = this.pmpConfig[entry + 1] ?? 0;
    if ((nextConfig & (pmpLock | pmpModeMask)) === (pmpLock | pmpTor)) return;
    this.pmpAddress[entry] = value;
  }
}
