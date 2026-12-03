#!/usr/bin/env bash
# Regenerate committed fixtures. CI uses the committed copies (ADR 0005).
# The tooling test checks for a missing runtime and exits before fetching sources.
set -euo pipefail
export LC_ALL=C TZ=UTC
umask 022

base_image=debian@sha256:734a72b3d6142a71993b4bc580ca01d8ca687f77a2c422d96a961d3376b179bc
snapshot=20261109T000000Z
revision=3df703cd52d5f0d8224e3c50bf03c6cb70efff98
env_revision=6de71edb142be36319e380ce782c3d1830c65d68
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
output="$root/tests/fixtures/riscv-tests"

if [[ ${1:-} == --help ]]; then
  echo "Usage: $0 [rv32ui-p rv32ui-v rv32um-p rv32ua-p rv32mi-p rv32si-p ...]"
  echo "Default: rv32ui-p. Replaces the output directory with exactly the requested suites."
  echo "Set CONTAINER_RUNTIME=docker or CONTAINER_RUNTIME=podman (default: docker)."
  exit 0
fi
if (( $# == 0 )); then set -- rv32ui-p; fi
for suite in "$@"; do
  case "$suite" in
    rv32ui-p|rv32ui-v|rv32um-p|rv32ua-p|rv32mi-p|rv32si-p) ;;
    *) echo "Unsupported suite: $suite (see --help)" >&2; exit 2 ;;
  esac
done
runtime=${CONTAINER_RUNTIME:-docker}
if ! command -v -- "$runtime" >/dev/null; then
  printf 'Container runtime "%s" not found. Set CONTAINER_RUNTIME to an installed runtime.\n' \
    "$runtime" >&2
  exit 1
fi
staging=$(mktemp -d)
source_tree="$staging/source"
artifacts="$staging/fixtures"
mkdir "$artifacts"
container_id=
cleanup() {
  if [[ -n $container_id ]]; then "$runtime" rm -f "$container_id" >/dev/null; fi
  rm -rf -- "$staging"
}
trap cleanup EXIT

# Fetch on the host so its normal HTTPS trust and Git configuration apply. The
# build container needs only HTTP access to the signed Debian package snapshots.
git init "$source_tree"
git -C "$source_tree" remote add origin https://github.com/riscv-software-src/riscv-tests.git
git -C "$source_tree" fetch --depth=1 origin "$revision"
git -C "$source_tree" checkout --detach FETCH_HEAD
git -C "$source_tree" submodule update --init --depth=1 env
test "$(git -C "$source_tree" rev-parse HEAD)" = "$revision"
test "$(git -C "$source_tree/env" rev-parse HEAD)" = "$env_revision"
source_date_epoch=$(git -C "$source_tree" show -s --format=%ct HEAD)

# Pass lowercase proxies explicitly: apt does not read HTTP_PROXY/HTTPS_PROXY.
container_id=$("$runtime" create --interactive --platform linux/amd64 \
  --mount "type=bind,src=$source_tree,dst=/upstream,readonly" \
  -e HTTP_PROXY -e HTTPS_PROXY -e NO_PROXY \
  -e "http_proxy=${http_proxy:-${HTTP_PROXY:-}}" \
  -e "https_proxy=${https_proxy:-${HTTPS_PROXY:-}}" \
  -e "no_proxy=${no_proxy:-${NO_PROXY:-}}" \
  -e "SOURCE_DATE_EPOCH=$source_date_epoch" -e "SNAPSHOT=$snapshot" \
  "$base_image" bash -s -- "$@")
"$runtime" start --attach --interactive "$container_id" <<'CONTAINER'
set -euo pipefail
export LC_ALL=C TZ=UTC DEBIAN_FRONTEND=noninteractive
umask 022
rm /etc/apt/sources.list.d/debian.sources
printf 'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/%s bookworm main\n' \
  "$SNAPSHOT" > /etc/apt/sources.list
printf 'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/%s bookworm-updates main\n' \
  "$SNAPSHOT" >> /etc/apt/sources.list
printf 'deb [check-valid-until=no] http://snapshot.debian.org/archive/debian-security/%s bookworm-security main\n' \
  "$SNAPSHOT" >> /etc/apt/sources.list
# Keep APT and the build recipes from reading the script on stdin.
apt-get -o APT::Update::Error-Mode=any update </dev/null
toolchain_packages=(gcc-riscv64-unknown-elf binutils-riscv64-unknown-elf make)
if [[ " $* " == *" rv32ui-v "* ]]; then
  toolchain_packages+=(picolibc-riscv64-unknown-elf=1.8-1)
fi
apt-get install -y --no-install-recommends "${toolchain_packages[@]}" </dev/null

# Upstream make writes next to its sources. Build a private writable copy while
# the host checkout stays mounted read-only (no host .git data is needed).
mkdir /src
cp -R /upstream/isa /upstream/env /src/

# Check the exact ISA/ABI used below, including the CSR and fence.i extensions.
riscv64-unknown-elf-gcc -march=rv32g_zicsr_zifencei -mabi=ilp32 \
  -c -x assembler /dev/null -o /tmp/probe.o
mkdir /fixtures
cp /upstream/LICENSE /fixtures/LICENSE
dpkg-query -W -f='${Package} ${Version}\n' \
  "${toolchain_packages[@]%%=*}" > /fixtures/toolchain.txt
riscv64-unknown-elf-gcc --version | head -n 1 >> /fixtures/toolchain.txt
riscv64-unknown-elf-objdump --version | head -n 1 >> /fixtures/toolchain.txt
cd /src/isa
gcc_options='-static -mcmodel=medany -fvisibility=hidden -nostdlib -nostartfiles'
gcc_options+=' -march=rv32g_zicsr_zifencei -mabi=ilp32 -save-temps=obj -Wl,--build-id=none'
for suite in "$@"; do
  family=${suite%-*}
  cp "$family/Makefrag" "/fixtures/$family.Makefrag"
  # Expand the upstream list using the selected family and execution environment.
  make --no-print-directory -f - FAMILY="$family" SUITE="$suite" <<'MAKE' > /tmp/tests
include $(FAMILY)/Makefrag
.PHONY: list
list:
	@echo $(sort $($(subst -,_,$(SUITE))_tests))
MAKE
  read -r -a tests < /tmp/tests
  (( ${#tests[@]} > 0 ))
  dumps=("${tests[@]/%/.dump}")
  suite_gcc_options=$gcc_options
  if [[ $suite == rv32ui-v ]]; then
    suite_gcc_options+=' -isystem /usr/lib/picolibc/riscv64-unknown-elf/include'
  fi
  # Stable intermediate object names also stabilize STT_FILE symbol table entries.
  make --no-print-directory XLEN=32 RISCV_PREFIX=riscv64-unknown-elf- \
    "RISCV_GCC_OPTS=$suite_gcc_options" \
    "${dumps[@]}" </dev/null
  cp "${tests[@]}" "${dumps[@]}" /fixtures/
done
CONTAINER
test "$("$runtime" inspect --format '{{.State.ExitCode}}' "$container_id")" = 0
"$runtime" cp "$container_id:/fixtures/." "$artifacts/"

cat > "$artifacts/README.md" <<README
# riscv-tests fixtures

Prebuilt ELF32 RISC-V executables and objdump disassemblies (ADR 0005).
CI uses the committed files and does not rebuild them.

## Provenance

- Upstream: https://github.com/riscv-software-src/riscv-tests
- Commit: \`$revision\`
- env submodule: https://github.com/riscv/riscv-test-env
- env commit: \`$env_revision\`
- License: upstream BSD license, copied verbatim to \`LICENSE\`.
- Base image: \`$base_image\`
- Container platform: \`linux/amd64\` (also on ARM hosts, with emulation installed).
- Debian package snapshot: \`$snapshot\`, using bookworm and bookworm-updates at
  http://snapshot.debian.org/archive/debian/ and bookworm-security at
  http://snapshot.debian.org/archive/debian-security/.
- Toolchain (also recorded in \`toolchain.txt\`):

\`\`\`text
$(cat "$artifacts/toolchain.txt")
\`\`\`

## Regeneration

From the repository root, with Bash, Git and Docker, network access to the Debian
snapshot and GitHub, and no host RISC-V toolchain:

\`\`\`sh
./scripts/build-riscv-tests.sh $*
\`\`\`

Omit arguments for \`rv32ui-p\`. Use \`CONTAINER_RUNTIME=podman\` for Podman.
The host fetches the pinned sources and env submodule and mounts them read-only
at \`/upstream\`. The container installs the toolchain from signed HTTP snapshots,
copies the sources into \`/src\`, and builds in the fixed \`/src/isa\` path. It needs
no HTTPS access or custom CA configuration. Both uppercase and lowercase proxy
variables are passed into the container. The container engine must be local so
it can bind-mount the host's temporary source directory.
Every invocation starts from the pinned base image and a fresh source checkout.
It replaces this directory only after the container build succeeds. Pass every
suite you want to retain.

The upstream make invocation for the physical suites is (TARGETS are the requested lists with \`.dump\`
appended, expanded from the copied upstream \`*.Makefrag\` files):

\`\`\`sh
make --no-print-directory XLEN=32 RISCV_PREFIX=riscv64-unknown-elf- \\
  'RISCV_GCC_OPTS=-static -mcmodel=medany -fvisibility=hidden -nostdlib -nostartfiles -march=rv32g_zicsr_zifencei -mabi=ilp32 -save-temps=obj -Wl,--build-id=none' \\
  TARGETS
\`\`\`

\`SOURCE_DATE_EPOCH\` is the upstream commit timestamp, \`LC_ALL=C\`, \`TZ=UTC\`.
Linker build IDs are disabled. \`-save-temps=obj\` gives intermediate objects stable
names, preventing random GCC temporary filenames in the ELF symbol table while
retaining symbols. ELF and dump content has no host paths or timestamps.

For \`rv32ui-v\`, the build appends
\`-isystem /usr/lib/picolibc/riscv64-unknown-elf/include\` to \`RISCV_GCC_OPTS\`.
The pinned \`picolibc-riscv64-unknown-elf=1.8-1\` package supplies the target C
headers used by the upstream \`env/v\` sources. The tests use the runtime
provided by \`env/v\`.

The conformance runner executes the committed suites via \`pnpm test\`.
Both \`rv32ui\` variants include \`ma_data\`, which performs misaligned accesses.
The virtual suite runs the user tests in U-mode with Sv32 demand paging.

## Tests

Each name below has both an ELF file and a corresponding \`.dump\` disassembly.
The copied Makefrags preserve the upstream suite membership for offline checks.

README
for binary in "$artifacts"/rv32*-[pv]-*; do
  [[ $binary == *.dump ]] || printf '%s\n' "${binary##*/}"
done | LC_ALL=C sort | while IFS= read -r binary; do
  printf -- '- `%s`\n' "$binary"
done >> "$artifacts/README.md"
mkdir -p -- "$output"
# Only generated files live here. A failed container build leaves existing fixtures intact.
rm -rf -- "$output"
mkdir -p -- "$output"
cp -R "$artifacts/." "$output/"
echo "Fixtures written to $output"
