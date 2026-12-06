# RV32 Linux guest fixtures

The [corresponding source archive][source] contains the full sources, licenses, applied
patches, configurations and build scripts for the pinned guest binaries. Its URL,
SHA-256 and compressed size are in [corresponding-source.json](corresponding-source.json).

## Provenance

| Component                                                | Pinned version | License                                                 |
| -------------------------------------------------------- | -------------- | ------------------------------------------------------- |
| [Buildroot](https://buildroot.org/)                      | 2026.02.1      | GPL-2.0-or-later                                        |
| [OpenSBI](https://github.com/riscv-software-src/opensbi) | v1.7           | BSD-2-Clause                                            |
| [Linux](https://www.kernel.org/)                         | 6.19.12        | GPL-2.0-only with the Linux syscall note                |
| [BusyBox](https://busybox.net/)                          | 1.37.0         | GPL-2.0-only                                            |
| [musl](https://musl.libc.org/)                           | 1.2.6          | MIT, with additional notices in `COPYRIGHT`             |
| [GCC](https://gcc.gnu.org/)                              | 14.3.0         | GPL-3.0-or-later with the GCC Runtime Library Exception |
| [GNU Binutils](https://www.gnu.org/software/binutils/)   | 2.44           | GPL-3.0-or-later                                        |

The archive's `legal-info/` includes the upstream URLs, package manifests and license
texts, including license exceptions and notices. It also includes the pinned Buildroot
source itself, the Linux, BusyBox, musl and OpenSBI downloads, the resolved Linux and
BusyBox configurations, and the build container's package versions.

Linux 6.19.12 is the default kernel of the pinned Buildroot release and is available
from its official mirror. The toolchain uses headers from that same kernel. musl
supports RV32 and keeps the static BusyBox userland small and independent of a dynamic
loader. The kernel uses Sv32, SBI, the SiFive PLIC and the ns16550a console. EFI
support is disabled because Linux also enables the C extension when EFI is selected.
BusyBox init starts an interactive ash shell on `ttyS0` without a login.

## Regeneration

From the repository root with Bash, curl, GNU coreutils and Docker:

```sh
GUEST_SKIP_SOURCE_ARCHIVE=1 ./scripts/build-linux-rv32.sh /path/to/empty-output
```

The pinned [container recipe](../../../scripts/linux-rv32/Dockerfile) uses Debian
bookworm on `linux/amd64` and Debian package snapshots at `20261109T000000Z`.
The script fetches the pinned Buildroot tarball from `buildroot.org`. Buildroot uses
`sources.buildroot.net` exclusively for package source downloads. With a TLS
intercepting proxy, set `GUEST_CA_CERTIFICATES` to a readable PEM trust bundle.
The source archive documents how to rebuild using its bundled guest sources and
retrieve the omitted build tools from the mirror.

The [Buildroot defconfig](../../../scripts/linux-rv32/buildroot.defconfig) builds the
RV32IMA/ILP32 toolchain, OpenSBI generic `fw_dynamic`, a
[Linux kernel](../../../scripts/linux-rv32/linux.config) with compressed instructions
and floating point disabled, and a statically linked [BusyBox
initramfs](../../../scripts/linux-rv32/busybox.config). Linux uses tickless idle
(`CONFIG_NO_HZ_IDLE=y`) to stop the periodic timer tick while idle. The running
tick rate stays at 250 Hz (`CONFIG_HZ=250`). Buildroot uses
`BR2_REPRODUCIBLE=y` and `SOURCE_DATE_EPOCH=1776805436`. The script checks executable
code in `vmlinux`, the kernel vDSO, `fw_dynamic.elf` and every ELF in the generated
initramfs. The disassembly check excludes the data fields in Linux's boot header,
data identified by RISC-V mapping symbols and aligned zero-filled linker padding.
The script stores each raw image with `gzip -n -9` to omit the original filename
and modification time. The pinned container fixes the gzip OS byte to Unix.

The rebuild writes the three gzip images, the firmware footprint and the two gzip
symbol tables. To compare them to the committed set, run `sha256sum -c` from the
output directory with the fixture's `SHA256SUMS` as input.

The corresponding source release remains `linux-rv32-2026.02.1-2`. The symbol tables
describe the same guest binaries. Two fresh container builds with independent
toolchains verified the images, footprint and corresponding source archive for that
release. Two fresh builds for the symbol update reproduced both tables and matched
the four pinned boot files byte for byte.

`GUEST_SKIP_SOURCE_ARCHIVE=1` skips local archive packaging during fixture
regeneration. With packaging enabled, the script writes
`linux-rv32-2026.02.1-local-corr-src.tar.gz` with the current build scripts.

## Omitted build-tool downloads

The archive omits host-side build-tool downloads under the system component
exception in GPLv2 section 3. The GCC Runtime Library Exception covers libgcc code
linked into the guest. The archive retains that exception text, the Buildroot
recipes, patches, and license notices. The build script verifies the omitted
downloads against [their SHA-256 manifest](../../../scripts/linux-rv32/host-sources.sha256)
as well as using Buildroot's source checks.

| Build tool                            | Version  | Buildroot mirror download                                                                             |
| ------------------------------------- | -------- | ----------------------------------------------------------------------------------------------------- |
| ACL                                   | 2.3.2    | [acl-2.3.2.tar.xz](https://sources.buildroot.net/acl/acl-2.3.2.tar.xz)                                |
| attr                                  | 2.5.2    | [attr-2.5.2.tar.xz](https://sources.buildroot.net/attr/attr-2.5.2.tar.xz)                             |
| Autoconf                              | 2.72     | [autoconf-2.72.tar.xz](https://sources.buildroot.net/autoconf/autoconf-2.72.tar.xz)                   |
| Automake                              | 1.16.5   | [automake-1.16.5.tar.xz](https://sources.buildroot.net/automake/automake-1.16.5.tar.xz)               |
| Binutils                              | 2.44     | [binutils-2.44.tar.xz](https://sources.buildroot.net/binutils/binutils-2.44.tar.xz)                   |
| Bison                                 | 3.8.2    | [bison-3.8.2.tar.xz](https://sources.buildroot.net/bison/bison-3.8.2.tar.xz)                          |
| cpio                                  | 2.15     | [cpio-2.15.tar.bz2](https://sources.buildroot.net/cpio/cpio-2.15.tar.bz2)                             |
| fakeroot                              | 1.37.1.2 | [fakeroot_1.37.1.2.orig.tar.gz](https://sources.buildroot.net/fakeroot/fakeroot_1.37.1.2.orig.tar.gz) |
| flex                                  | 2.6.4    | [flex-2.6.4.tar.gz](https://sources.buildroot.net/flex/flex-2.6.4.tar.gz)                             |
| GCC                                   | 14.3.0   | [gcc-14.3.0.tar.xz](https://sources.buildroot.net/gcc/gcc-14.3.0.tar.xz)                              |
| GNU gettext (gettext-tiny dependency) | 0.22.4   | [gettext-0.22.4.tar.xz](https://sources.buildroot.net/gettext-tiny/gettext-0.22.4.tar.xz)             |
| gettext-tiny                          | 0.3.2    | [gettext-tiny-0.3.2.tar.gz](https://sources.buildroot.net/gettext-tiny/gettext-tiny-0.3.2.tar.gz)     |
| GMP                                   | 6.3.0    | [gmp-6.3.0.tar.xz](https://sources.buildroot.net/gmp/gmp-6.3.0.tar.xz)                                |
| kmod                                  | 33       | [kmod-33.tar.xz](https://sources.buildroot.net/kmod/kmod-33.tar.xz)                                   |
| Libtool                               | 2.4.6    | [libtool-2.4.6.tar.xz](https://sources.buildroot.net/libtool/libtool-2.4.6.tar.xz)                    |
| M4                                    | 1.4.21   | [m4-1.4.21.tar.xz](https://sources.buildroot.net/m4/m4-1.4.21.tar.xz)                                 |
| MPC                                   | 1.3.1    | [mpc-1.3.1.tar.gz](https://sources.buildroot.net/mpc/mpc-1.3.1.tar.gz)                                |
| MPFR                                  | 4.1.1    | [mpfr-4.1.1.tar.xz](https://sources.buildroot.net/mpfr/mpfr-4.1.1.tar.xz)                             |
| patchelf                              | 0.13     | [patchelf-0.13.tar.bz2](https://sources.buildroot.net/patchelf/patchelf-0.13.tar.bz2)                 |
| pkgconf                               | 2.3.0    | [pkgconf-2.3.0.tar.xz](https://sources.buildroot.net/pkgconf/pkgconf-2.3.0.tar.xz)                    |
| tar                                   | 1.35     | [tar-1.35.cpio.gz](https://sources.buildroot.net/tar/tar-1.35.cpio.gz)                                |

## Firmware footprint

The virt board loads OpenSBI at `0x80000000`. The `firmwareBytes` entry is the
difference between `_fw_end` and `_fw_start` in the position-independent
`fw_dynamic.elf`, including the firmware's BSS and linker alignment. The
`runtimeSize` entry adds the stack and heap beyond `_fw_end`.

The board DTB declares one hart and supplies no OpenSBI heap override. The
[layout probe](../../../scripts/linux-rv32/firmware-layout.c) uses OpenSBI's
`SBI_PLATFORM_DEFAULT_HART_STACK_SIZE` and the default heap formula from
`platform/generic/platform.c`. It adds the TLB FIFO storage for one hart squared and
rounds the heap up to `HEAP_BASE_ALIGN`. The probe uses the same RV32 ABI as OpenSBI
so the TLB entry size comes from the actual structure layout.

## Function symbols

`vmlinux.sym.gz` and `fw_dynamic.sym.gz` come from `vmlinux` and `fw_dynamic.elf`
in the same pinned build. The cross-toolchain's `nm` extracts defined text symbols
and weak definitions, omitting RISC-V mapping symbols. The text is sorted in the C
locale and stored with `gzip -n -9`. Each line holds three space-separated fields.
The first two are the fixed-width 32-bit hexadecimal link address and the hexadecimal
byte size, followed by the symbol name.

Sized symbols cover the half-open byte range `[address, address + size)`. Lookup
prefers the sized symbol with the latest start that covers the address. A zero-sized
label covers otherwise unresolved addresses from its start up to the next distinct
symbol start. The final zero-sized label covers only its own start. At a shared
address, the longest range wins, with the lexically first name breaking ties. Name
lookup retains aliases and uses the lowest address for repeated names.

Linux links at `0xc0000000` and the virt board enters its raw image at `0x80400000`.
To symbolize a PC while executing the kernel image before enabling the MMU, translate
the physical PC by subtracting the load address and adding the linked entry address.
OpenSBI is position independent and this build links `_fw_start` at `0x00000000`.
On the virt board, subtract the firmware load base `0x80000000` and add that link
base to get the address to look up.

## Stored sizes

| File                      |  Raw bytes |  Stored bytes |
| ------------------------- | ---------: | ------------: |
| `fw_dynamic.bin.gz`       |    268,752 |        98,464 |
| `Image.gz`                | 21,490,696 |     1,832,061 |
| `rootfs.cpio.gz`          |    388,096 |       207,271 |
| `firmware-footprint.json` |          — |           117 |
| `vmlinux.sym.gz`          |    391,847 |       123,984 |
| `fw_dynamic.sym.gz`       |     24,807 |         7,926 |
| `SHA256SUMS`              |          — |           495 |
| **Total**                 |            | **2,270,318** |

The corresponding source archive is 166,769,539 bytes (159.04 MiB),
within the 250 MiB Pages limit in [ADR 0009](../../../docs/adr/0009-linux-guest-image-distribution.md).

[source]: https://github.com/yasukei/benchtop-riscv-guest-sources/releases/download/linux-rv32-2026.02.1-2/linux-rv32-2026.02.1-2-corr-src.tar.gz
