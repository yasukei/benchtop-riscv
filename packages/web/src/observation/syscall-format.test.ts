import { expect, it } from "vitest";
import { formatSyscall, formatSyscallResult } from "./syscall-format.js";
import { syscallDetails, syscallName } from "./syscall-table.js";

const callsWithExplanations = [
  [17, "getcwd"],
  [23, "dup"],
  [24, "dup3"],
  [25, "fcntl64"],
  [29, "ioctl"],
  [34, "mkdirat"],
  [35, "unlinkat"],
  [48, "faccessat"],
  [49, "chdir"],
  [56, "openat"],
  [57, "close"],
  [59, "pipe2"],
  [61, "getdents64"],
  [62, "llseek"],
  [63, "read"],
  [64, "write"],
  [66, "writev"],
  [78, "readlinkat"],
  [93, "exit"],
  [94, "exit_group"],
  [95, "waitid"],
  [96, "set_tid_address"],
  [99, "set_robust_list"],
  [134, "rt_sigaction"],
  [135, "rt_sigprocmask"],
  [139, "rt_sigreturn"],
  [154, "setpgid"],
  [160, "uname"],
  [172, "getpid"],
  [173, "getppid"],
  [174, "getuid"],
  [175, "geteuid"],
  [176, "getgid"],
  [177, "getegid"],
  [214, "brk"],
  [215, "munmap"],
  [220, "clone"],
  [221, "execve"],
  [222, "mmap2"],
  [226, "mprotect"],
  [261, "prlimit64"],
  [276, "renameat2"],
  [278, "getrandom"],
  [281, "execveat"],
  [291, "statx"],
  [403, "clock_gettime64"],
  [414, "ppoll_time64"],
  [422, "futex_time64"],
] as const;

// Linux v6.19.12, scripts/syscall.tbl filtered by the RISC-V 32-bit ABI set.
it.each(callsWithExplanations)("names and explains RV32 syscall %i as %s", (number, name) => {
  expect(syscallName(number)).toBe(name);
  expect(syscallDetails(number)?.explanation).toMatch(/\.$/);
});

it("uses RV32 numbers, retaining raw arguments when no signature is known", () => {
  expect(syscallName(258)).toBe("riscv_hwprobe");
  expect(syscallName(79)).toBe("syscall 79"); // newfstatat is RV64.
  expect(syscallName(98)).toBe("syscall 98"); // futex_time64 is RV32.
  expect(formatSyscall([1, 2, 3, 4, 5, 6, 7, 900]).args).toEqual(
    Array.from({ length: 6 }, (_, i) => ({ name: `a${i}`, value: `0x0000000${i + 1}` })),
  );
});

it.each([
  [0, "0"],
  [81, "81"],
  [0xffff_fffe, "-2 ENOENT"],
  [0xffff_fff2, "-14 EFAULT"],
  [0xffff_ffda, "-38 ENOSYS"],
  [0xffff_ffb5, "-75 EOVERFLOW"],
  [0xffff_ff7b, "-133 EHWPOISON"],
  [0xffff_f001, "-4095"],
  [0xffff_f000, "0xfffff000"],
  [0x8123_4000, "0x81234000"],
])("formats a0=%i according to the RV32 result convention", (word, result) => {
  expect(formatSyscallResult(word, 63)).toBe(result);
});

it("formats path arguments and leaves flags numeric", () => {
  const open = formatSyscall(
    [0xffff_ff9c, 0x1000, 0x08_0000, 0, 0, 0, 0, 56],
    [{ argument: 1, bytes: Uint8Array.of(47), status: "complete" }],
  );
  expect(open.args).toEqual([
    { name: "dirfd", value: "-100" },
    { name: "path", value: '"/"' },
    { name: "flags", value: "0x00080000" },
    { name: "mode", value: "0x00000000" },
  ]);
});

it("escapes binary writes and formats known and unknown truncated lengths", () => {
  const bytes = Uint8Array.of(65, 0, 34, 92, 10, 9, 13, 255);
  expect(
    formatSyscall(
      [1, 0x1234, 12, 0, 0, 0, 0, 64],
      [{ argument: 1, bytes, originalLength: 12, status: "truncated" }],
    ).args[1]?.value,
  ).toBe(String.raw`"A\x00\"\\\n\t\r\xff"… (truncated, 8 of 12 bytes)`);
  expect(
    formatSyscall(
      [0x1234, 0, 0, 0, 0, 0, 0, 221],
      [{ argument: 0, bytes: Uint8Array.of(47), status: "truncated" }],
    ).args[0]?.value,
  ).toBe('"/"… (truncated, length unknown)');
});

it("shows the address of an unreadable pointer, preserving a readable prefix", () => {
  const words = [0x1234, 0, 0, 0, 0, 0, 0, 221];
  expect(
    formatSyscall(words, [{ argument: 0, bytes: new Uint8Array(), status: "unreadable" }]).args[0]
      ?.value,
  ).toBe("0x00001234 (unreadable)");
  expect(
    formatSyscall(words, [{ argument: 0, bytes: Uint8Array.of(47), status: "unreadable" }]).args[0]
      ?.value,
  ).toBe('0x00001234 "/"… (unreadable suffix)');
});
