# 0009. Linux guest image distribution

- Status: Accepted
- Date: 2026-12-02
- Extends: [0005](0005-prebuilt-guest-binaries-as-fixtures.md), [0007](0007-static-hosting-on-github-pages.md)

## Context

The Node boot test and the web app need the same OpenSBI firmware, Linux kernel and
BusyBox initramfs. The virt board also needs the firmware's runtime footprint, which
includes allocations beyond the bytes in the firmware image. The build in [#79] will
produce the set. CI needs it on PRs before the first Linux-capable release.

## Decision

### Storage and test inputs

Commit one set under `tests/fixtures/linux-rv32/`. Store the three images as separate,
deterministic gzip files: `fw_dynamic.bin.gz`, `Image.gz` and `rootfs.cpio.gz`. Compress
the raw firmware binary, kernel image and initramfs cpio archive once. Store the
single-hart firmware footprint as `firmware-footprint.json`. A committed `SHA256SUMS`
records SHA-256 digests over the exact stored bytes of the four files. Update the images,
footprint, checksums and provenance README together in one commit.

The three compressed images, footprint and checksum manifest have a combined limit of
16 MiB. The first build records the measured compressed and uncompressed sizes. If a
future set exceeds the limit, reduce the set or replace this decision with a new ADR
before committing it.

A normal checkout supplies the pinned set to PR CI and local tests. The tooling test in
[#79] checks the size limit and verifies the four entries against `SHA256SUMS`. The Node
boot test in [#80] reads the same files, decompresses the images, and passes the footprint
to the loader with them. These checks need no cross toolchain or network access beyond
checkout and the project's existing dependency installation.

### Browser and Pages

The web build copies the compressed images, JSON and checksum manifest unchanged into
its static output. The same files are available in development. Derive the asset
directory from the SHA-256 of `SHA256SUMS` so that a new set has a new URL. Resolve asset
URLs relative to the configured Vite base so they work under `/benchtop-riscv/`.

**Boot Linux** fetches the three gzip files and the JSON on demand from that same origin.
The browser decompresses the image bodies before handing them to the loader. Gzip is part
of the file format, so the app can read the compressed bytes without relying on custom
HTTP headers. The release or manual Pages build takes the set from the Git ref it checks
out, using the same inputs as CI for that ref.

In [#82], the Pages preview test hashes the successful response bodies for the four
requests made by **Boot Linux**, before any application decompression, and compares them
with the checkout's `SHA256SUMS`. In [#83], run the same check against the deployed app
using the manifest from the release tag. The manifest served by the site is available to
recipients, while the independent copy from Git lets the test detect a stale or mismatched
deployment.

### Corresponding source

For each set, [#79] records the exact upstream source revisions and licenses, the
Buildroot defconfig, kernel and userland configurations, local patches, the toolchain
and pinned container image, and the build script and command in the fixture README
or in files it links to. Publish a complete corresponding source archive for the
kernel and the distributed userland under [GPLv2 section 3][gplv2]. Include the exact
sources, license texts, applied patches, configurations and scripts that control how
the distributed guest is built and installed, including the pinned Buildroot source.
Use [Buildroot's `legal-info` output][legal-info] as a starting point and supply any
required material it omits.

In [#79], set up a project-owned source-only repository and publish the archive as a
public GitHub Release asset before the first public push of its image set, including a
push for PR review. Commit the archive's versioned download URL and SHA-256 with the
images and expose the download in the fixture README. Link prominently from the root
README to that fixture README at the same ref, and state that the guest components carry
their own licenses. Git recipients, including PR users, can then find the corresponding
source from the repository download page. Keep each archive available for as long as the
project offers its binaries.

In [#82], the production Pages build downloads the pinned source archive from GitHub,
checks its digest and publishes it beside the image set. The deployed app offers a
corresponding source download next to **Boot Linux**. Local builds and PR CI can build
and test the app without retrieving the source archive. In [#83], follow the app's
source link on the deployed site and verify the downloaded archive against the digest
from the release tag.

Budget roughly 150–250 MiB for the compressed source archive. This is a planning estimate
based on a mainline kernel source tarball of roughly 140 MB plus userland and build
sources. [#79] records the measured size with the archive URL and digest. Cap the Pages
copy at 250 MiB, about a quarter of the [1 GB site limit][pages-limits]. If the archive
exceeds that budget, keep the GitHub Release asset available and stop the Pages rollout
for that image set until a new ADR provides another way for Pages users to get equivalent
access to the matching source.

## Alternatives considered

- **Compressed files in Git.** A stripped-down kernel and BusyBox root filesystem are
  expected to bring the gzip set to a few MiB. This is a planning estimate until [#79]
  measures the build. The 16 MiB cap keeps each file below [GitHub's 50 MiB warning and
  100 MiB hard limit][git-limits], and leaves room in the [1 GB Pages site limit][pages-limits].
  Each replacement can add up to another 16 MiB of poorly delta-compressible data to Git
  history. Checkouts carry the current set even when developers only work on bare-metal code.
- **Git LFS.** Keeps the binary history out of Git and can pin each version in a commit.
  It still requires LFS hydration for the same number of bytes in a fresh checkout and
  adds an LFS client, endpoint and storage and bandwidth quotas to local, PR CI and Pages
  builds. The app would still need an ordinary static copy on Pages.
- **GitHub Release assets.** Keeps the binary history and its download out of an ordinary
  checkout and allows [files under 2 GiB each][release-limits]. PR CI and local tests would need a
  separately published, pinned asset set before a release, plus a fetch and verification
  step. Having browsers fetch directly from another origin would also make boot depend on
  that host and its cross-origin response policy.

## Consequences

A checkout pins both the boot inputs and the bytes that Pages serves. Users download the
guest images only when they choose to boot Linux. The project takes on Git history growth
and the Pages storage and bandwidth costs for the compressed files. The source archive
adds a GitHub download during production deployment and counts toward the Pages site
limit. It stays out of Git history and is downloaded by site visitors on request.

[#79]: https://github.com/yasukei/benchtop-riscv/issues/79
[#80]: https://github.com/yasukei/benchtop-riscv/issues/80
[#82]: https://github.com/yasukei/benchtop-riscv/issues/82
[#83]: https://github.com/yasukei/benchtop-riscv/issues/83
[git-limits]: https://docs.github.com/en/repositories/working-with-files/managing-large-files/about-large-files-on-github
[pages-limits]: https://docs.github.com/en/pages/getting-started-with-github-pages/github-pages-limits
[release-limits]: https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases#storage-and-bandwidth-quotas
[gplv2]: https://github.com/torvalds/linux/blob/master/LICENSES/preferred/GPL-2.0
[legal-info]: https://github.com/buildroot/buildroot/blob/master/docs/manual/legal-notice.adoc
