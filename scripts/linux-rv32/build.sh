#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C TZ=UTC
umask 022

release=$1
export SOURCE_DATE_EPOCH=1776805436 # Buildroot 2026.02.1 release timestamp.
export BR2_DL_DIR=/build/downloads
mkdir "$BR2_DL_DIR" /build/output /build/artifacts
tar -xf "/upstream/buildroot-$release.tar.xz"
mv "buildroot-$release" buildroot

if [[ -d /sources ]]; then
  cp -R /sources/downloads/. "$BR2_DL_DIR/"
fi
if [[ -f /host-ca.crt ]]; then
  export WGETRC=/build/wgetrc
  printf 'ca_certificate = /host-ca.crt\n' > "$WGETRC"
fi

make=(make -C /build/buildroot O=/build/output)
"${make[@]}" BR2_DEFCONFIG=/inputs/linux-rv32/buildroot.defconfig defconfig
"${make[@]}" source
# Check the selected Linux and OpenSBI archives even when Buildroot's
# default recipes allow the downloads without a hash.
(
  cd "$BR2_DL_DIR"
  sha256sum --strict --check /inputs/linux-rv32/host-sources.sha256
  sha256sum -c <<'SOURCES'
ce5c4f1205f9729286b569b037649591555f31ca1e03cc504bd3b70b8e58a8d5  linux/linux-6.19.12.tar.xz
2cf856a4e5e2e052948ddb54ba48232b1f698b7f52e0374fc7d17d51e8c8f7ce  opensbi/opensbi-1.7.tar.gz
SOURCES
)
"${make[@]}"
if [[ ${GUEST_SKIP_SOURCE_ARCHIVE:-0} != 1 ]]; then
  "${make[@]}" legal-info
fi
/inputs/linux-rv32/finish.sh "$release"
