#!/usr/bin/env bash
# Build the RV32 Linux fixture and its corresponding source in a fresh container.
set -euo pipefail
export LC_ALL=C TZ=UTC
umask 022

if [[ ${1:-} == --help ]]; then
  echo "Usage: $0 OUTPUT_DIR [UNPACKED_SOURCE_ARCHIVE]"
  echo "OUTPUT_DIR must be empty. An unpacked archive supplies the guest sources."
  echo "Set GUEST_SKIP_SOURCE_ARCHIVE=1 to build guest files without packaging corresponding source."
  echo "Set CONTAINER_RUNTIME to use a runtime other than docker."
  echo "Set GUEST_CA_CERTIFICATES to a PEM trust bundle if the container needs a custom CA."
  exit 0
fi
if (( $# < 1 || $# > 2 )); then
  echo "Usage: $0 OUTPUT_DIR [UNPACKED_SOURCE_ARCHIVE]" >&2
  exit 2
fi

runtime=${CONTAINER_RUNTIME:-docker}
if ! command -v -- "$runtime" >/dev/null; then
  echo "Container runtime '$runtime' not found. Set CONTAINER_RUNTIME to an installed runtime." >&2
  exit 1
fi
scripts=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
release=2026.02.1
image="benchtop-riscv-linux-rv32:$release"
mkdir -p -- "$1"
output=$(cd -- "$1" && pwd)
if [[ -n $(find "$output" -mindepth 1 -maxdepth 1 -print -quit) ]]; then
  echo "Output directory must be empty ($output)." >&2
  exit 2
fi

staging=$(mktemp -d)
container=
cleanup() {
  if [[ -n $container ]]; then "$runtime" rm -f "$container" >/dev/null; fi
  rm -rf -- "$staging"
}
trap cleanup EXIT
chmod a+rx "$staging"
tarball="buildroot-$release.tar.xz"
mounts=()
cp -- "$scripts/../LICENSE" "$staging/LICENSE"
if (( $# == 2 )); then
  sources=$(cd -- "$2" && pwd)
  test -d "$sources/downloads"
  cp -- "$sources/$tarball" "$staging/"
  mounts+=(--mount "type=bind,src=$sources,dst=/sources,readonly")
else
  curl --fail --silent --show-error --location --retry 2 \
    "https://buildroot.org/downloads/$tarball" -o "$staging/$tarball"
fi
(
  cd -- "$staging"
  printf '%s  %s\n' a2216fdc46b5e81e529acb9077324f7b4a9403366922f350bf7be67f46231b66 \
    "$tarball" | sha256sum -c
)
if [[ -n ${GUEST_CA_CERTIFICATES:-} ]]; then
  cp -- "$GUEST_CA_CERTIFICATES" "$staging/host-ca.crt"
  chmod a+r "$staging/host-ca.crt"
  mounts+=(--mount "type=bind,src=$staging/host-ca.crt,dst=/host-ca.crt,readonly")
fi

"$runtime" build --platform linux/amd64 \
  --build-arg "http_proxy=${http_proxy:-${HTTP_PROXY:-}}" \
  --build-arg "https_proxy=${https_proxy:-${HTTPS_PROXY:-}}" \
  --build-arg "no_proxy=${no_proxy:-${NO_PROXY:-}}" \
  -t "$image" - < "$scripts/linux-rv32/Dockerfile"
container=$("$runtime" create --platform linux/amd64 --hostname buildroot \
  -e "http_proxy=${http_proxy:-${HTTP_PROXY:-}}" \
  -e "https_proxy=${https_proxy:-${HTTPS_PROXY:-}}" \
  -e "no_proxy=${no_proxy:-${NO_PROXY:-}}" \
  -e "GUEST_SKIP_SOURCE_ARCHIVE=${GUEST_SKIP_SOURCE_ARCHIVE:-0}" \
  --mount "type=bind,src=$scripts,dst=/inputs,readonly" \
  --mount "type=bind,src=$staging,dst=/upstream,readonly" \
  "${mounts[@]}" "$image" /inputs/linux-rv32/build.sh "$release")
"$runtime" start --attach "$container"
test "$("$runtime" inspect --format '{{.State.ExitCode}}' "$container")" = 0
"$runtime" cp "$container:/build/artifacts/." "$output/"
