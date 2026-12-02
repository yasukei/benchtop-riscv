#!/usr/bin/env bash
# Package the staging tree assembled by finish.sh.
set -euo pipefail
export LC_ALL=C TZ=UTC
umask 022

inputs=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
stage=$(cd -- "$1" && pwd)
artifacts=$(cd -- "$2" && pwd)
bundle=${stage##*/}
cd "$stage"

(
  cd downloads
  sha256sum --strict --check "$inputs/host-sources.sha256"
)
# Buildroot lists GCC for both the host compiler and the target runtime.
# Remove omitted downloads from both legal-info source trees, keeping patches.
while read -r _ path; do
  rm -- "downloads/$path"
  find legal-info/sources legal-info/host-sources -type f -name "${path##*/}" -delete
done < "$inputs/host-sources.sha256"
find downloads -mindepth 1 -type d -empty -delete
find legal-info/host-sources -mindepth 1 -type d -empty -delete

unexpected=$(find downloads -mindepth 1 -maxdepth 1 \
  ! -name busybox ! -name linux ! -name musl ! -name musl-compat-headers ! -name opensbi \
  -print -quit)
if [[ -n $unexpected ]]; then
  echo "Unclassified source download: $unexpected" >&2
  exit 1
fi

# Recompute Buildroot's manifest after removing archive copies.
(
  cd legal-info
  {
    printf '%s\n\n' 'This release omits build-tool downloads. See the archive README for their pins.'
    cat README
  } > README.new
  mv README.new README
  rm legal-info.sha256
  find . -type f -print0 | sort -z | xargs -0 sha256sum > ../legal-info.sha256
  mv ../legal-info.sha256 legal-info.sha256
)
rm -f SHA256SUMS
find . -type f -print0 | sort -z | xargs -0 sha256sum > "$stage.sha256"
mv "$stage.sha256" SHA256SUMS

tar --sort=name --mtime="@${SOURCE_DATE_EPOCH:?}" --owner=0 --group=0 --numeric-owner \
  -C "$(dirname -- "$stage")" -cf - "$bundle" | gzip -n -1 > "$artifacts/$bundle-corr-src.tar.gz"
