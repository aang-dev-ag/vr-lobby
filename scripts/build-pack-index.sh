#!/usr/bin/env bash
# Lays the shared pack (pack/) out as it is published beside the lobby page:
#
#   <out>/SHA256SUMS     "vr-lobby-pack v1", then `<sha256>  <path>` for every file
#   <out>/files/<path>   the files
#
# Usage: scripts/build-pack-index.sh <pack dir> <out dir>
#
# It signs nothing and runs nothing of the pack: bash and coreutils only. Whether the bridge
# would take the pack is `vr-lobby-bridge pack check <pack dir> --index <out>/SHA256SUMS`.
set -euo pipefail
export LC_ALL=C

src="${1:?the pack folder}"
out="${2:?where to write}"
[[ -d "$src" ]] || { echo "$src is not a folder" >&2; exit 1; }

# Where a file of a pack can be (ext/pack/mod.rs, is_path): extensions.toml, <extension>/<file>,
# <extension>/recipes/<file>, <extension>/behaviors/<file>. Nothing hidden, nothing deeper.
name='[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}'
place="^(extensions\.toml|[a-z0-9][a-z0-9_-]{0,47}/(${name}|(recipes|behaviors)/${name}))$"

other="$(cd "$src" && find . -mindepth 1 ! -type f ! -type d)"
if [[ -n "$other" ]]; then
  echo "a pack has files and folders only, not: $other" >&2
  exit 1
fi

files=()
while IFS= read -r file; do
  # For whoever reads the folder; not published.
  [[ "$file" == "README.md" ]] && continue
  if [[ ! "$file" =~ $place ]]; then
    echo "\"$file\" is no place for a file of a pack" >&2
    exit 1
  fi
  if (( $(stat -c %s "$src/$file") > 262144 )); then
    echo "$file is larger than 256 KiB" >&2
    exit 1
  fi
  files+=("$file")
done < <(cd "$src" && find . -type f | sed 's#^\./##' | sort)

if (( ${#files[@]} > 256 )); then
  echo "a pack has at most 256 files" >&2
  exit 1
fi

rm -rf "$out"
mkdir -p "$out/files"
{
  echo "vr-lobby-pack v1"
  for file in "${files[@]}"; do
    mkdir -p "$out/files/$(dirname "$file")"
    cp "$src/$file" "$out/files/$file"
    (cd "$out/files" && sha256sum --binary -- "$file" | sed 's/ \*/  /')
  done
} > "$out/SHA256SUMS"
echo "$out/SHA256SUMS: ${#files[@]} files, fingerprint $(sha256sum "$out/SHA256SUMS" | cut -c1-64)"
