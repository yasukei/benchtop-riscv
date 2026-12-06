# benchtop-riscv

A browser-based RISC-V emulator. It grows from RV32I user code to RV32IMA with privilege
modes, and finally to booting Linux in the browser. See [the architecture](docs/architecture.md)
for the milestones and the package layout, and [the ADRs](docs/adr/README.md) for design
decisions.

Open <https://yasukei.github.io/benchtop-riscv/> and select **Boot Linux**. At the
BusyBox prompt, try `ls`, then open the inspector views to follow the CPU state,
trap and interrupt timeline, SBI and Linux system calls, and board devices. The
inspector can also profile Linux and OpenSBI and walk an Sv32 address translation.
To run a bare-metal RV32IMA program, choose it under **ELF file**, then use **Run**
or **Step** and watch the registers. See the [changelog](CHANGELOG.md) for what
each release contains.

## RV32 Linux guest

The [Linux guest fixture README](tests/fixtures/linux-rv32/README.md) links to the
corresponding source for the pinned OpenSBI, Linux and BusyBox images and explains how to
rebuild them. The guest components carry their own licenses. The bundled Linux
kernel uses tickless idle. In the browser, the Worker paces guest time against the
host clock and sleeps between device deadlines while the guest idles.

Boot the pinned images on the virt board in Node.

```sh
pnpm run:virt tests/fixtures/linux-rv32
```

Pass a directory containing `fw_dynamic.bin.gz`, `Image.gz`, `rootfs.cpio.gz` and
`firmware-footprint.json`. The command builds the machine, boots the supplied images
and connects the guest UART to stdin and stdout. At the BusyBox prompt, type a shell
command. Press Ctrl+] in a terminal to leave the emulator. If the guest cannot
keep up with terminal input, the runner queues up to 64 KiB and discards excess
input until space is available.

## Development

Requirements: Node.js 26 or later (the CI major is pinned in `.node-version`) and pnpm (the
version is pinned in `package.json`).

```sh
pnpm install
pnpm typecheck   # TypeScript, strict mode
pnpm lint        # ESLint, dependency direction (dependency-cruiser), Prettier check
pnpm test        # unit and conformance tests (Vitest)
```

Other scripts:

- `pnpm dev` – start the web app
- `pnpm build` – build every package; run before submitting a PR
- `pnpm format` – format all files with Prettier
- `pnpm test:boot` – boot the pinned guest and check a shell command over UART (run separately
  from `pnpm test` and included in CI)
- `pnpm test:coverage` – unit and conformance tests with V8 coverage; open
  `coverage/index.html` for the HTML report
- `pnpm test:e2e` – end-to-end tests (Playwright) for UI changes, on port 14173 by default.
  Set `E2E_PORT` to override it.
- `pnpm test:e2e:pages` – GitHub Pages preview checks under `/benchtop-riscv/`, including
  Linux guest checksums, boot and a shell command. Set `E2E_PAGES_PORT` to override the default port 14174.

Both commands accept port numbers from 1 to 65535. By default, they fail if the selected port is in use.
Set `PW_REUSE_SERVER=1` locally after confirming that the configured URL serves the benchtop-riscv
preview you want to reuse. Playwright checks server availability using HTTP status codes. CI disables
reuse.

Before the first e2e run, install the browser matching the locked Playwright version:

```sh
pnpm exec playwright install chromium   # add --with-deps on Linux if libraries are missing
```

GitHub Actions workflows are checked by zizmor in CI; run `uvx zizmor==1.31.1 .github/` locally.

## Run a guest from the terminal

```sh
pnpm run:elf path/to/program.elf --max-instructions 1000000
```

This builds the machine and its dependencies, then runs the ELF on the test board
(RAM at `0x80000000`, 16 MiB). Node runs the TypeScript CLI directly; no loader is needed.
Relative ELF paths are resolved from the directory where you invoke the command.
The default limit is 100,000,000 instruction attempts, including traps that do not retire
an instruction. The report shows the stop reason, retired instruction count (`instret`),
and final PC with disassembly from current RAM (`<unreadable>` outside aligned RAM words).

Bare-metal programs stop through the ELF's `tohost` symbol. The process returns the HTIF
exit code (0 means pass); codes above 255 are printed in full and return status 1. Reaching
the instruction limit, failing to read or load the ELF, or an emulator fatal error also
returns status 1 with a diagnostic on stderr. Guest console output is not supported.

## License

[MIT](LICENSE)
