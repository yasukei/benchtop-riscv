import type { SyscallArgumentCapture } from "@benchtop-riscv/core";
import { linuxRv32SyscallNames } from "./linux-rv32-numbers.js";

export const syscallCaptureSize = 256;

type PathArguments = readonly [number] | readonly [number, number];
const pathArguments: Readonly<Partial<Record<string, PathArguments>>> = {
  setxattr: [0],
  lsetxattr: [0],
  getxattr: [0],
  lgetxattr: [0],
  listxattr: [0],
  llistxattr: [0],
  removexattr: [0],
  lremovexattr: [0],
  inotify_add_watch: [1],
  mknodat: [1],
  mkdirat: [1],
  unlinkat: [1],
  symlinkat: [0, 2],
  linkat: [1, 3],
  umount2: [0],
  mount: [0, 1],
  pivot_root: [0, 1],
  statfs64: [0],
  truncate64: [0],
  faccessat: [1],
  chdir: [0],
  chroot: [0],
  fchmodat: [1],
  fchownat: [1],
  openat: [1],
  quotactl: [1],
  readlinkat: [1],
  acct: [0],
  execve: [0],
  swapon: [0],
  swapoff: [0],
  fanotify_mark: [5], // The 64-bit mask uses a2 and a3 on RV32.
  name_to_handle_at: [1],
  renameat2: [1, 3],
  execveat: [1],
  statx: [1],
  utimensat_time64: [1],
  open_tree: [1],
  move_mount: [1, 3],
  fspick: [1],
  openat2: [1],
  faccessat2: [1],
  mount_setattr: [1],
  fchmodat2: [1],
  setxattrat: [1],
  getxattrat: [1],
  listxattrat: [1],
  removexattrat: [1],
  open_tree_attr: [1],
  file_getattr: [1],
  file_setattr: [1],
};

export type ReadSyscallMemory = (address: number, buffer: Uint8Array) => number;

const captureStatuses = ["complete", "truncated", "unreadable"] as const;
const [complete, truncated, unreadable] = [0, 1, 2] as const;
type CaptureStatus = typeof complete | typeof truncated | typeof unreadable;
const descriptorWidth = 4;
const descriptorsPerSlot = 2;

// Linux v6.19.12, include/uapi/linux/uio.h: an RV32 iovec holds a pointer and a size_t.
const iovecSize = 8;
// Leave at least half of the read budget for data, even for a large iovcnt.
const maxIovecBytes = syscallCaptureSize / 2;

/** Preallocate the bytes and descriptors. Only drain constructs capture objects. */
export class SyscallCaptureSlots {
  private readonly bytes: Uint8Array;
  private readonly counts: Uint8Array;
  private readonly descriptors: Float64Array;
  private readonly scratch = new Uint8Array(syscallCaptureSize);
  private readonly readBuffers = Array.from({ length: syscallCaptureSize + 1 }, (_, length) =>
    this.scratch.subarray(0, length),
  );

  private readonly iovec = new DataView(new ArrayBuffer(maxIovecBytes));
  private readonly iovecBuffers = Array.from(
    { length: maxIovecBytes / iovecSize + 1 },
    (_, count) => new Uint8Array(this.iovec.buffer, 0, count * iovecSize),
  );

  constructor(capacity: number) {
    this.bytes = new Uint8Array(capacity * syscallCaptureSize);
    this.counts = new Uint8Array(capacity);
    // The sum of several RV32 iov_len words can exceed 32 bits.
    this.descriptors = new Float64Array(capacity * descriptorsPerSlot * descriptorWidth);
  }

  capture(
    slot: number,
    reader: ReadSyscallMemory | undefined,
    words: Uint32Array,
    argsStart: number,
  ): void {
    this.counts[slot] = 0;
    if (!reader) return;
    const name = linuxRv32SyscallNames[words[argsStart + 7]!];
    if (name === undefined) return;
    if (name === "write") {
      this.copy(
        slot,
        0,
        1,
        words[argsStart + 1]!,
        syscallCaptureSize,
        reader,
        words[argsStart + 2],
      );
      return;
    }
    if (name === "writev") {
      this.captureWritev(slot, reader, words[argsStart + 1]!, words[argsStart + 2]!);
      return;
    }
    const paths = pathArguments[name];
    if (!paths) return;
    const limit = syscallCaptureSize / paths.length;
    for (const argument of paths) {
      this.copy(slot, this.counts[slot]!, argument, words[argsStart + argument]!, limit, reader);
    }
  }

  private copy(
    slot: number,
    index: number,
    argument: number,
    address: number,
    limit: number,
    reader: ReadSyscallMemory,
    originalLength?: number,
  ): void {
    const requested = originalLength ?? limit;
    const length = Math.min(limit, requested);
    const read = length === 0 ? 0 : reader(address, this.readBuffers[length]!);
    let count = read;
    let status: CaptureStatus = read < length ? unreadable : truncated;
    if (originalLength === undefined) {
      for (let i = 0; i < read; i++) {
        if (this.scratch[i] !== 0) continue;
        count = i;
        status = complete;
        break;
      }
    } else if (read === requested) {
      status = complete;
    }

    const offset = slot * syscallCaptureSize + (index * syscallCaptureSize) / descriptorsPerSlot;
    this.bytes.set(this.readBuffers[count]!, offset);
    this.record(slot, index, argument, count, status, originalLength);
  }

  private captureWritev(
    slot: number,
    reader: ReadSyscallMemory,
    address: number,
    vectorCount: number,
  ): void {
    const headers = this.iovecBuffers[Math.min(vectorCount, maxIovecBytes / iovecSize)]!;
    const headerRead = headers.length === 0 ? 0 : reader(address, headers);
    const readableHeaders = headerRead - (headerRead % iovecSize);
    const dataBudget = syscallCaptureSize - headers.length;
    let originalLength: number | undefined;
    if (readableHeaders / iovecSize === vectorCount) {
      originalLength = 0;
      for (let i = 0; i < readableHeaders; i += iovecSize) {
        originalLength += this.iovec.getUint32(i + 4, true);
      }
    }

    let status: CaptureStatus = truncated;
    if (headerRead < headers.length) status = unreadable;
    else if (originalLength !== undefined && originalLength <= dataBudget) status = complete;

    let count = 0;
    for (let i = 0; i < readableHeaders && count < dataBudget; i += iovecSize) {
      const length = Math.min(this.iovec.getUint32(i + 4, true), dataBudget - count);
      if (length === 0) continue;
      const pointer = this.iovec.getUint32(i, true);
      const copied = reader(pointer, this.readBuffers[length]!);
      this.bytes.set(this.readBuffers[copied]!, slot * syscallCaptureSize + count);
      count += copied;
      if (copied < length) {
        status = unreadable;
        break;
      }
    }
    this.record(slot, 0, 1, count, status, originalLength);
  }

  private record(
    slot: number,
    index: number,
    argument: number,
    count: number,
    status: CaptureStatus,
    originalLength: number | undefined,
  ): void {
    const start = (slot * descriptorsPerSlot + index) * descriptorWidth;
    this.descriptors[start] = argument;
    this.descriptors[start + 1] = count;
    this.descriptors[start + 2] = status;
    this.descriptors[start + 3] = originalLength ?? -1;
    this.counts[slot] = index + 1;
  }

  read(slot: number): readonly SyscallArgumentCapture[] | undefined {
    const count = this.counts[slot]!;
    if (count === 0) return undefined;
    const captures: SyscallArgumentCapture[] = [];
    for (let index = 0; index < count; index++) {
      const start = (slot * descriptorsPerSlot + index) * descriptorWidth;
      const offset = slot * syscallCaptureSize + (index * syscallCaptureSize) / descriptorsPerSlot;
      const originalLength = this.descriptors[start + 3]!;
      captures.push({
        argument: this.descriptors[start]!,
        bytes: this.bytes.slice(offset, offset + this.descriptors[start + 1]!),
        ...(originalLength >= 0 ? { originalLength } : {}),
        status: captureStatuses[this.descriptors[start + 2]!]!,
      });
    }
    return captures;
  }
}
