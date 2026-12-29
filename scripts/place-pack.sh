#!/usr/bin/env bash
# Puts the signed shared pack beside the built lobby page, as <site dir>/bridge-pack/v1/, in
# the deploy job (.github/workflows/deploy-pages.yml). It never fails: the page goes out with
# this commit's pack, or with the pack that is on the site already, or with none.
#
# Usage: scripts/place-pack.sh <site dir> [<signed pack dir>]
#   VR_LOBBY_PACK_PUBKEY  the pack key's 32 public bytes, hex or base64
#   SITE                  where the page is published now, to keep its pack if there is no new one
#
# Whatever the pack came from, it is checked here once more, because this is the last step
# before it is public: the signature over the list by the pack key, and every file as listed.
# Bash, coreutils, openssl and curl only; nothing of the pack is run.
set -uo pipefail
export LC_ALL=C

site="${1:?the folder of the built page}"
signed="${2:-}"
key="${VR_LOBBY_PACK_PUBKEY:-}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
to="$site/bridge-pack/v1"
rm -rf "$site/bridge-pack"

name='[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}'
line="^[0-9a-f]{64}  (extensions\.toml|[a-z0-9][a-z0-9_-]{0,47}/(${name}|(recipes|behaviors)/${name}))$"

# Whether the folder holds a pack that the bridges will take.
sound() {
  local dir="$1"
  [[ -n "$key" && -f "$dir/SHA256SUMS" && -f "$dir/SHA256SUMS.sig" ]] || return 1
  if [[ "$key" =~ ^[0-9a-fA-F]{64}$ ]]; then
    printf '%s' "$key" | xxd -r -p > "$work/raw" || return 1
  else
    printf '%s' "$key" | base64 -d > "$work/raw" || return 1
  fi
  { printf '\x30\x2a\x30\x05\x06\x03\x2b\x65\x70\x03\x21\x00'; cat "$work/raw"; } > "$work/pub.der"
  base64 -d "$dir/SHA256SUMS.sig" > "$work/sig" || return 1
  openssl pkeyutl -verify -rawin -pubin -keyform DER -inkey "$work/pub.der" \
    -in "$dir/SHA256SUMS" -sigfile "$work/sig" > /dev/null || return 1
  [[ "$(head -n 1 "$dir/SHA256SUMS")" == "vr-lobby-pack v1" ]] || return 1
  tail -n +2 "$dir/SHA256SUMS" > "$work/sums"
  ! grep -qvE "$line" "$work/sums" || return 1
  mkdir -p "$dir/files"
  [[ -z "$(find "$dir/files" -mindepth 1 ! -type f ! -type d)" ]] || return 1
  diff <(cut -c67- "$work/sums" | sort) \
    <(cd "$dir/files" && find . -type f | sed 's#^\./##' | sort) > /dev/null || return 1
  [[ ! -s "$work/sums" ]] || (cd "$dir/files" && sha256sum --strict --quiet -c "$work/sums") || return 1
}

publish() {
  mkdir -p "$to"
  cp "$1/SHA256SUMS" "$1/SHA256SUMS.sig" "$to/"
  cp -r "$1/files" "$to/files"
  echo "The pack: $2, fingerprint $(sha256sum "$to/SHA256SUMS" | cut -c1-64)"
}

if [[ -n "$signed" ]] && sound "$signed"; then
  publish "$signed" "of this commit"
  exit 0
fi

# No pack of this commit: it did not pass the bridge's check, or could not be signed. The page
# goes out all the same, with the pack that is on the site now, which is signed already.
echo "::warning::This commit's pack is not published (see the pack and sign jobs). Keeping the one on the site."
old="$work/old"
mkdir -p "$old/files"
fetch() {
  [[ -n "${SITE:-}" ]] || return 1
  curl -fsS --max-time 20 --max-filesize 262144 -o "$2" "${SITE%/}/bridge-pack/v1/$1"
}
if fetch SHA256SUMS "$old/SHA256SUMS" && fetch SHA256SUMS.sig "$old/SHA256SUMS.sig"; then
  ok=true
  while IFS= read -r listed; do
    [[ "$listed" =~ $line ]] || { ok=false; break; }
    path="${listed:66}"
    mkdir -p "$old/files/$(dirname "$path")"
    fetch "files/$path" "$old/files/$path" || { ok=false; break; }
  done < <(tail -n +2 "$old/SHA256SUMS")
  if [[ "$ok" == true ]] && sound "$old"; then
    publish "$old" "the one that was on the site"
    exit 0
  fi
fi
echo "::warning::The site has no pack that checks out, so the page goes out without one. Bridges keep the pack they have."
exit 0
