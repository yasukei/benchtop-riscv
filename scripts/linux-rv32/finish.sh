#!/usr/bin/env bash
set -euo pipefail

release=$1
inputs=/inputs/linux-rv32
output=/build/output
artifacts=/build/artifacts
images=$output/images
kernel=$output/build/linux-6.19.12
opensbi=("$output"/build/opensbi-*/)
busybox=("$output"/build/busybox-*/)
cross=$output/host/bin/riscv32-buildroot-linux-musl-

# The resolved kernel configuration is what the image actually uses.
for required in ARCH_RV32I MMU RISCV_SBI SIFIVE_PLIC BLK_DEV_INITRD BINFMT_ELF \
  BINFMT_SCRIPT DEVTMPFS SERIAL_8250_CONSOLE SERIAL_OF_PLATFORM NO_HZ_IDLE; do
  grep -Fx "CONFIG_$required=y" "$kernel/.config"
done
grep -Fx "CONFIG_HZ=250" "$kernel/.config"
for disabled in RISCV_ISA_C FPU EFI SMP MODULES NET HZ_PERIODIC; do
  if grep -q "^CONFIG_$disabled=" "$kernel/.config"; then
    echo "Kernel option CONFIG_$disabled must be disabled" >&2
    exit 1
  fi
done

python3 "$inputs/check-isa.py" "${cross}objdump" "$images/rootfs.cpio" "$images/Image" \
  "$kernel/vmlinux" "$kernel/arch/riscv/kernel/vdso/vdso.so.dbg" \
  "$images/fw_dynamic.elf"

fw_symbols=$("${cross}nm" "$images/fw_dynamic.elf")
start=$(awk '$3 == "_fw_start" { print $1 }' <<<"$fw_symbols")
end=$(awk '$3 == "_fw_end" { print $1 }' <<<"$fw_symbols")
"${cross}gcc" -c -march=rv32ima_zicsr_zifencei -mabi=ilp32 \
  -I "${opensbi[0]}/include" "$inputs/firmware-layout.c" -o /build/firmware-layout.o
layout=$("${cross}nm" --print-size /build/firmware-layout.o)
harts=$(awk '$4 == "hart_count" { print $2 }' <<<"$layout")
stack=$(awk '$4 == "stack_bytes" { print $2 }' <<<"$layout")
heap=$(awk '$4 == "heap_bytes" { print $2 }' <<<"$layout")
link_bytes=$((16#$end - 16#$start))
runtime_bytes=$((link_bytes + 16#$stack + 16#$heap))
(( runtime_bytes >= $(stat -c %s "$images/fw_dynamic.bin") ))
cat > "$artifacts/firmware-footprint.json" <<JSON
{
  "hartCount": $((16#$harts)),
  "firmwareBytes": $link_bytes,
  "stackBytes": $((16#$stack)),
  "heapBytes": $((16#$heap)),
  "runtimeSize": $runtime_bytes
}
JSON

for image in fw_dynamic.bin Image rootfs.cpio; do
  gzip -n -9 -c "$images/$image" > "$artifacts/$image.gz"
  printf '%s: %s bytes raw, %s bytes gzip\n' "$image" \
    "$(stat -c %s "$images/$image")" "$(stat -c %s "$artifacts/$image.gz")"
done

# Keep function ranges and named text labels, including weak definitions and
# labels without .size. Omit RISC-V mapping symbols and sort aliases in C locale.
write_symbols() {
  "${cross}nm" --defined-only --print-size --format=posix "$1" |
    awk '$2 ~ /^[TtWw]$/ && $1 !~ /^\$/ {
      size = (NF == 4 ? $4 : 0)
      address = substr("00000000", length($3) + 1) $3
      print address, size, $1
    }' |
    LC_ALL=C sort |
    gzip -n -9 > "$artifacts/$2"
}

write_symbols "$kernel/vmlinux" vmlinux.sym.gz
write_symbols "$images/fw_dynamic.elf" fw_dynamic.sym.gz

if [[ ${GUEST_SKIP_SOURCE_ARCHIVE:-0} == 1 ]]; then
  exit 0
fi

# Buildroot's legal-info hardlinks source downloads. Preserve the links so the
# bundled download cache and legal-info do not store two copies of each tarball.
bundle=linux-rv32-$release-local
mkdir -p "/build/$bundle"/{configs,scripts}
cd "/build/$bundle"
mv "$output/legal-info" .
cp -al "$BR2_DL_DIR" downloads
find downloads -type f -name '.lock' -delete
cp "/upstream/buildroot-$release.tar.xz" /upstream/LICENSE .
cp "$inputs/SOURCE-README.md" README.md
cp -a /inputs/build-linux-rv32.sh "$inputs" scripts/
cp "$kernel/.config" configs/linux.config
cp "${busybox[0]}/.config" configs/busybox.config
{
  "${cross}gcc" --version
  "${cross}objdump" --version
  dpkg-query -W -f='${Package} ${Version}\n'
} > toolchain.txt
"$inputs/package-source.sh" "/build/$bundle" "$artifacts"
