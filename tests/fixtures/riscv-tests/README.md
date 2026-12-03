# riscv-tests fixtures

Prebuilt ELF32 RISC-V executables and objdump disassemblies (ADR 0005).
CI uses the committed files and does not rebuild them.

## Provenance

- Upstream: https://github.com/riscv-software-src/riscv-tests
- Commit: `3df703cd52d5f0d8224e3c50bf03c6cb70efff98`
- env submodule: https://github.com/riscv/riscv-test-env
- env commit: `6de71edb142be36319e380ce782c3d1830c65d68`
- License: upstream BSD license, copied verbatim to `LICENSE`.
- Base image: `debian@sha256:734a72b3d6142a71993b4bc580ca01d8ca687f77a2c422d96a961d3376b179bc`
- Container platform: `linux/amd64` (also on ARM hosts, with emulation installed).
- Debian package snapshot: `20261109T000000Z`, using bookworm and bookworm-updates at
  http://snapshot.debian.org/archive/debian/ and bookworm-security at
  http://snapshot.debian.org/archive/debian-security/.
- Toolchain (also recorded in `toolchain.txt`):

```text
binutils-riscv64-unknown-elf 2.40-2+4+b1
gcc-riscv64-unknown-elf 12.2.0-14+deb12u1+11+b2
make 4.3-4.1
picolibc-riscv64-unknown-elf 1.8-1
riscv64-unknown-elf-gcc (12.2.0-14+deb12u1+11+b2) 12.2.0
GNU objdump (2.40-2+4+b1) 2.40
```

## Regeneration

From the repository root, with Bash, Git and Docker, network access to the Debian
snapshot and GitHub, and no host RISC-V toolchain:

```sh
./scripts/build-riscv-tests.sh rv32ui-p rv32ui-v rv32um-p rv32ua-p rv32mi-p rv32si-p
```

Omit arguments for `rv32ui-p`. Use `CONTAINER_RUNTIME=podman` for Podman.
The host fetches the pinned sources and env submodule and mounts them read-only
at `/upstream`. The container installs the toolchain from signed HTTP snapshots,
copies the sources into `/src`, and builds in the fixed `/src/isa` path. It needs
no HTTPS access or custom CA configuration. Both uppercase and lowercase proxy
variables are passed into the container. The container engine must be local so
it can bind-mount the host's temporary source directory.
Every invocation starts from the pinned base image and a fresh source checkout.
It replaces this directory only after the container build succeeds. Pass every
suite you want to retain.

The upstream make invocation for the physical suites is (TARGETS are the requested lists with `.dump`
appended, expanded from the copied upstream `*.Makefrag` files):

```sh
make --no-print-directory XLEN=32 RISCV_PREFIX=riscv64-unknown-elf- \
  'RISCV_GCC_OPTS=-static -mcmodel=medany -fvisibility=hidden -nostdlib -nostartfiles -march=rv32g_zicsr_zifencei -mabi=ilp32 -save-temps=obj -Wl,--build-id=none' \
  TARGETS
```

`SOURCE_DATE_EPOCH` is the upstream commit timestamp, `LC_ALL=C`, `TZ=UTC`.
Linker build IDs are disabled. `-save-temps=obj` gives intermediate objects stable
names, preventing random GCC temporary filenames in the ELF symbol table while
retaining symbols. ELF and dump content has no host paths or timestamps.

For `rv32ui-v`, the build appends
`-isystem /usr/lib/picolibc/riscv64-unknown-elf/include` to `RISCV_GCC_OPTS`.
The pinned `picolibc-riscv64-unknown-elf=1.8-1` package supplies the target C
headers used by the upstream `env/v` sources. The tests use the runtime
provided by `env/v`.

The conformance runner executes the committed suites via `pnpm test`.
Both `rv32ui` variants include `ma_data`, which performs misaligned accesses.
The virtual suite runs the user tests in U-mode with Sv32 demand paging.

## Tests

Each name below has both an ELF file and a corresponding `.dump` disassembly.
The copied Makefrags preserve the upstream suite membership for offline checks.

- `rv32mi-p-breakpoint`
- `rv32mi-p-csr`
- `rv32mi-p-illegal`
- `rv32mi-p-instret_overflow`
- `rv32mi-p-lh-misaligned`
- `rv32mi-p-lw-misaligned`
- `rv32mi-p-ma_addr`
- `rv32mi-p-ma_fetch`
- `rv32mi-p-mcsr`
- `rv32mi-p-pmpaddr`
- `rv32mi-p-sbreak`
- `rv32mi-p-scall`
- `rv32mi-p-sh-misaligned`
- `rv32mi-p-shamt`
- `rv32mi-p-sw-misaligned`
- `rv32mi-p-zicntr`
- `rv32si-p-csr`
- `rv32si-p-dirty`
- `rv32si-p-ma_fetch`
- `rv32si-p-sbreak`
- `rv32si-p-scall`
- `rv32si-p-wfi`
- `rv32ua-p-amoadd_w`
- `rv32ua-p-amoand_w`
- `rv32ua-p-amomax_w`
- `rv32ua-p-amomaxu_w`
- `rv32ua-p-amomin_w`
- `rv32ua-p-amominu_w`
- `rv32ua-p-amoor_w`
- `rv32ua-p-amoswap_w`
- `rv32ua-p-amoxor_w`
- `rv32ua-p-lrsc`
- `rv32ui-p-add`
- `rv32ui-p-addi`
- `rv32ui-p-and`
- `rv32ui-p-andi`
- `rv32ui-p-auipc`
- `rv32ui-p-beq`
- `rv32ui-p-bge`
- `rv32ui-p-bgeu`
- `rv32ui-p-blt`
- `rv32ui-p-bltu`
- `rv32ui-p-bne`
- `rv32ui-p-fence_i`
- `rv32ui-p-jal`
- `rv32ui-p-jalr`
- `rv32ui-p-lb`
- `rv32ui-p-lbu`
- `rv32ui-p-ld_st`
- `rv32ui-p-lh`
- `rv32ui-p-lhu`
- `rv32ui-p-lui`
- `rv32ui-p-lw`
- `rv32ui-p-ma_data`
- `rv32ui-p-or`
- `rv32ui-p-ori`
- `rv32ui-p-sb`
- `rv32ui-p-sh`
- `rv32ui-p-simple`
- `rv32ui-p-sll`
- `rv32ui-p-slli`
- `rv32ui-p-slt`
- `rv32ui-p-slti`
- `rv32ui-p-sltiu`
- `rv32ui-p-sltu`
- `rv32ui-p-sra`
- `rv32ui-p-srai`
- `rv32ui-p-srl`
- `rv32ui-p-srli`
- `rv32ui-p-st_ld`
- `rv32ui-p-sub`
- `rv32ui-p-sw`
- `rv32ui-p-xor`
- `rv32ui-p-xori`
- `rv32ui-v-add`
- `rv32ui-v-addi`
- `rv32ui-v-and`
- `rv32ui-v-andi`
- `rv32ui-v-auipc`
- `rv32ui-v-beq`
- `rv32ui-v-bge`
- `rv32ui-v-bgeu`
- `rv32ui-v-blt`
- `rv32ui-v-bltu`
- `rv32ui-v-bne`
- `rv32ui-v-fence_i`
- `rv32ui-v-jal`
- `rv32ui-v-jalr`
- `rv32ui-v-lb`
- `rv32ui-v-lbu`
- `rv32ui-v-ld_st`
- `rv32ui-v-lh`
- `rv32ui-v-lhu`
- `rv32ui-v-lui`
- `rv32ui-v-lw`
- `rv32ui-v-ma_data`
- `rv32ui-v-or`
- `rv32ui-v-ori`
- `rv32ui-v-sb`
- `rv32ui-v-sh`
- `rv32ui-v-simple`
- `rv32ui-v-sll`
- `rv32ui-v-slli`
- `rv32ui-v-slt`
- `rv32ui-v-slti`
- `rv32ui-v-sltiu`
- `rv32ui-v-sltu`
- `rv32ui-v-sra`
- `rv32ui-v-srai`
- `rv32ui-v-srl`
- `rv32ui-v-srli`
- `rv32ui-v-st_ld`
- `rv32ui-v-sub`
- `rv32ui-v-sw`
- `rv32ui-v-xor`
- `rv32ui-v-xori`
- `rv32um-p-div`
- `rv32um-p-divu`
- `rv32um-p-mul`
- `rv32um-p-mulh`
- `rv32um-p-mulhsu`
- `rv32um-p-mulhu`
- `rv32um-p-rem`
- `rv32um-p-remu`
