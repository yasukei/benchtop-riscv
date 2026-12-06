# 0012. Linux guest symbol tables

- Status: Accepted
- Date: 2026-12-06
- Extends: [0009](0009-linux-guest-image-distribution.md)

## Context

The kernel profile ([#117]) needs function names and precise ranges for sampled PCs
in Linux and OpenSBI. The image set already pins the corresponding binaries and
defines how the browser finds and verifies them.

## Decision

Add `vmlinux.sym.gz` and `fw_dynamic.sym.gz` to the pinned guest set and its
`SHA256SUMS`. The two tables add 131,910 compressed bytes. With the manifest, the
extended set uses 2,270,318 bytes of the 16 MiB limit. The [fixture README] records
the individual sizes, symbol format and rules for lookup and address mapping.
Generate both tables from the linked ELFs in the same reproducible build as the guest
images. The symbol update retains the byte-identical boot files and pinned
corresponding source release.

Serve both compressed files alongside the four boot files in Vite development and the
production build, under the asset directory keyed by `SHA256SUMS`. Deliver the stored
gzip bytes so the app can decompress them. Boot fetches only the four boot files.
A view requests symbols when it needs them. The Pages preview checks the symbol
responses against the committed checksums independently of boot.

## Consequences

Observation views can resolve both guest layers using the same asset version that
boots the machine. Download and decompression work occurs only when a view needs
symbols. The tables carry function ranges and names. Debug information and user
program symbols are outside this decision.

[#117]: https://github.com/yasukei/benchtop-riscv/issues/117
[fixture README]: ../../tests/fixtures/linux-rv32/README.md
