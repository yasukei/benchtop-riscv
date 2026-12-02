# RV32 Linux guest corresponding source

This archive supplies the source for the benchtop-riscv RV32IMA Linux guest.
The images are distributed with the emulator and its fixtures.

- The original Buildroot release tarball includes the Buildroot license, build
  recipes, bundled patches and its Libtool modifications.
- `legal-info/` contains Buildroot's package and license manifests, license texts,
  applied patches and their order, the resolved Buildroot config and the included
  package sources.
- `downloads/` contains the original Linux, BusyBox, musl, musl compatibility header
  and OpenSBI downloads in Buildroot's cache layout.
- `scripts/` holds the project build and verification scripts, container recipe,
  Buildroot defconfig, Linux and BusyBox config inputs, and initramfs overlay.
  The project scripts and overlay are under the accompanying MIT license.
- `configs/` holds the resolved Linux and BusyBox build configurations.
  `toolchain.txt` records the compiler, assembler toolchain and container packages.

From the extracted archive root, verify the contents and rebuild with Bash, Docker
and GNU coreutils.

```sh
sha256sum -c SHA256SUMS
./scripts/build-linux-rv32.sh ./rebuilt .
```

The script uses the bundled sources as a cache and fetches missing build-tool
downloads only from the official Buildroot mirror. Container setup can pull the
pinned Debian base image and fetch host build dependencies from the pinned Debian
snapshots in the Dockerfile. The build writes the three gzip files, firmware
memory footprint and a new corresponding source archive into the output directory.

## Omitted build-tool downloads

The archive omits host-side build-tool downloads under the system component
exception in GPLv2 section 3. The GCC Runtime Library Exception covers libgcc code
linked into the guest. The archive retains that exception text, the Buildroot
recipes, patches, and license notices.

Buildroot verifies sources using the hash files in its pinned release. The build
script also checks every omitted download against
[its SHA-256 manifest](scripts/linux-rv32/host-sources.sha256).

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
