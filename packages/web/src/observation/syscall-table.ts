import { linuxRv32SyscallNames } from "./linux-rv32-numbers.js";

type Argument = string | readonly [label: string, format: "signed" | "unsigned"];

interface SyscallDetails {
  readonly args: readonly Argument[];
  readonly explanation: string;
  readonly neverReturns?: true;
}

// Argument labels and explanations for calls commonly seen in the pinned BusyBox shell.
const details: Readonly<Partial<Record<string, SyscallDetails>>> = {
  getcwd: {
    args: ["buffer", ["size", "unsigned"]],
    explanation: "Get the current working directory.",
  },
  dup: { args: [["fd", "signed"]], explanation: "Duplicate a file descriptor." },
  dup3: {
    args: [["oldfd", "signed"], ["newfd", "signed"], "flags"],
    explanation: "Duplicate a file descriptor to a particular number.",
  },
  fcntl64: {
    args: [["fd", "signed"], "command", "arg"],
    explanation: "Query or change a file descriptor's properties.",
  },
  ioctl: {
    args: [["fd", "signed"], "request", "arg"],
    explanation: "Send a device-specific request, such as querying the terminal.",
  },
  mkdirat: {
    args: [["dirfd", "signed"], "path", "mode"],
    explanation: "Create a directory.",
  },
  unlinkat: {
    args: [["dirfd", "signed"], "path", "flags"],
    explanation: "Remove a directory entry.",
  },
  faccessat: {
    args: [["dirfd", "signed"], "path", "mode"],
    explanation: "Check access permissions for a path.",
  },
  chdir: { args: ["path"], explanation: "Change the current working directory." },
  openat: {
    args: [["dirfd", "signed"], "path", "flags", "mode"],
    explanation: "Open a file or directory relative to a directory descriptor.",
  },
  close: { args: [["fd", "signed"]], explanation: "Close a file descriptor." },
  pipe2: { args: ["fds", "flags"], explanation: "Create a pipe between file descriptors." },
  getdents64: {
    args: [["fd", "signed"], "buffer", ["count", "unsigned"]],
    explanation: "Read directory entries.",
  },
  llseek: {
    args: [["fd", "signed"], "offset_high", "offset_low", "result", "whence"],
    explanation: "Change the position of an open file.",
  },
  read: {
    args: [["fd", "signed"], "buffer", ["count", "unsigned"]],
    explanation: "Read bytes from a file descriptor.",
  },
  write: {
    args: [["fd", "signed"], "buffer", ["count", "unsigned"]],
    explanation: "Write bytes to a file descriptor, such as the terminal.",
  },
  writev: {
    args: [["fd", "signed"], "iov", ["iovcnt", "unsigned"]],
    explanation: "Write bytes from a list of buffers.",
  },
  readlinkat: {
    args: [["dirfd", "signed"], "path", "buffer", ["size", "unsigned"]],
    explanation: "Read the target of a symbolic link.",
  },
  exit: { args: [["status", "signed"]], explanation: "End this thread.", neverReturns: true },
  exit_group: {
    args: [["status", "signed"]],
    explanation: "End all threads in this process.",
    neverReturns: true,
  },
  waitid: {
    args: ["which", "id", "info", "options", "rusage"],
    explanation: "Wait for a child process to change state.",
  },
  set_tid_address: {
    args: ["tidptr"],
    explanation: "Register an address the kernel clears at thread exit.",
  },
  set_robust_list: {
    args: ["head", ["len", "unsigned"]],
    explanation: "Register a thread's list of locks for cleanup at exit.",
  },
  rt_sigaction: {
    args: [["signal", "signed"], "action", "old_action", ["sigsetsize", "unsigned"]],
    explanation: "Install or query a signal handler.",
  },
  rt_sigprocmask: {
    args: ["how", "set", "old_set", ["sigsetsize", "unsigned"]],
    explanation: "Change which signals the thread blocks.",
  },
  rt_sigreturn: { args: [], explanation: "Restore execution after a signal handler." },
  setpgid: {
    args: [
      ["pid", "signed"],
      ["pgid", "signed"],
    ],
    explanation: "Set a process group for shell job control.",
  },
  uname: { args: ["buffer"], explanation: "Get kernel and system identification." },
  getpid: { args: [], explanation: "Get the calling process ID." },
  getppid: { args: [], explanation: "Get the parent process ID." },
  getuid: { args: [], explanation: "Get the real user ID." },
  geteuid: { args: [], explanation: "Get the effective user ID." },
  getgid: { args: [], explanation: "Get the real group ID." },
  getegid: { args: [], explanation: "Get the effective group ID." },
  brk: { args: ["address"], explanation: "Query or change the end of the process heap." },
  munmap: {
    args: ["address", ["length", "unsigned"]],
    explanation: "Remove a range of virtual memory mappings.",
  },
  clone: {
    args: ["flags", "stack", "parent_tid", "tls", "child_tid"],
    explanation: "Start a new thread or process.",
  },
  execve: {
    args: ["path", "argv", "envp"],
    explanation: "Replace the current program with an executable.",
  },
  mmap2: {
    args: ["address", ["length", "unsigned"], "prot", "flags", ["fd", "signed"], "page_offset"],
    explanation: "Map memory, with a file offset in units of 4 KiB.",
  },
  mprotect: {
    args: ["address", ["length", "unsigned"], "prot"],
    explanation: "Change the access permissions of mapped memory.",
  },
  prlimit64: {
    args: [["pid", "signed"], "resource", "new_limit", "old_limit"],
    explanation: "Query or change a process resource limit.",
  },
  renameat2: {
    args: [["olddirfd", "signed"], "oldpath", ["newdirfd", "signed"], "newpath", "flags"],
    explanation: "Rename or move a directory entry.",
  },
  getrandom: {
    args: ["buffer", ["length", "unsigned"], "flags"],
    explanation: "Get random bytes from the kernel.",
  },
  execveat: {
    args: [["dirfd", "signed"], "path", "argv", "envp", "flags"],
    explanation: "Replace the current program using a path relative to a directory descriptor.",
  },
  statx: {
    args: [["dirfd", "signed"], "path", "flags", "mask", "buffer"],
    explanation: "Read file metadata, such as type, permissions and size.",
  },
  clock_gettime64: {
    args: [["clockid", "signed"], "time"],
    explanation: "Read the current time from a clock.",
  },
  ppoll_time64: {
    args: ["fds", ["nfds", "unsigned"], "timeout", "sigmask", ["sigsetsize", "unsigned"]],
    explanation: "Wait for activity on file descriptors.",
  },
  futex_time64: {
    args: ["address", "operation", "value", "timeout_or_value", "address2", "value3"],
    explanation: "Wait or wake a thread using a shared memory word.",
  },
};

const addressResultCalls = new Set(["brk", "mmap2", "mremap", "shmat"]);

export function syscallReturnsAddress(number: number): boolean {
  const name = linuxRv32SyscallNames[number];
  return name !== undefined && addressResultCalls.has(name);
}

export function syscallName(number: number): string {
  return linuxRv32SyscallNames[number] ?? `syscall ${number}`;
}

export function syscallDetails(number: number): SyscallDetails | undefined {
  const name = linuxRv32SyscallNames[number];
  return name === undefined ? undefined : details[name];
}
