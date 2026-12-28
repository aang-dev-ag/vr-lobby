#!/usr/bin/env bash
set -euo pipefail

# Deploy prebuilt Steam Frame ARM64 binaries, launcher scripts, systemd user service,
# desktop entry, artwork, and Steam shortcut registration via rex.

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REX_HOST="${REX_HOST:-frame}"
DO_BUILD=0

for arg in "$@"; do
  case "${arg}" in
    --build) DO_BUILD=1 ;;
    *)
      echo "Usage: $0 [--build]" >&2
      exit 1
      ;;
  esac
done

if [[ "${DO_BUILD}" -eq 1 ]]; then
  "${REPO_ROOT}/scripts/build-frame.sh" build
fi

for bin in vr-lobby-update vr-lobby-daemon vr-lobby-xr iris_decode_smoke steam_ui_smoke; do
  if [[ ! -f "${REPO_ROOT}/frame/dist/${bin}" ]]; then
    echo "Missing ${REPO_ROOT}/frame/dist/${bin} (run ./scripts/build-frame.sh build or pass --build)" >&2
    exit 1
  fi
done

for asset in icon.png grid.png wide.png hero.png logo.png; do
  if [[ ! -f "${REPO_ROOT}/frame/launcher/art/${asset}" ]]; then
    echo "Missing ${REPO_ROOT}/frame/launcher/art/${asset} (run uv run --with pillow python3 frame/launcher/generate_art.py)" >&2
    exit 1
  fi
done

echo "== Checking rex connectivity to ${REX_HOST}"
if ! rex -S "${REX_HOST}" ls --json >/dev/null 2>&1; then
  sleep 1
  if ! rex -S "${REX_HOST}" ls --json >/dev/null 2>&1; then
    echo "Could not reach '${REX_HOST}' via rex. If mDNS failed, try REX_HOST=ssh://steamos@<frame-ip> $0" >&2
    exit 1
  fi
fi

rex_run_capture() {
  local script="$1"
  local blk rc=0
  blk="$(rex -S "${REX_HOST}" run --focus=false --keep-open --json --wait -- bash -c "${script}" | jq -er '.block_ids[0]')" || rc=$?
  if [[ -n "${blk}" ]]; then
    rex -S "${REX_HOST}" capture -b "${blk}" --trim --unwrap
    rex -S "${REX_HOST}" block close "${blk}" >/dev/null 2>&1 || true
  fi
  return "${rc}"
}

echo "== Stopping running vr-lobby processes and preparing directories on ${REX_HOST}"
rex_run_capture '
set -euo pipefail
systemctl --user stop vr-lobby-daemon.service 2>/dev/null || true
pkill -INT -x vr-lobby-daemon 2>/dev/null || true
pkill -TERM -x vr-lobby-xr 2>/dev/null || true
for _ in $(seq 1 20); do
  if ! pgrep -x vr-lobby-daemon >/dev/null 2>&1 && ! pgrep -x vr-lobby-xr >/dev/null 2>&1; then
    break
  fi
  sleep 0.1
done
UID_NUM="$(id -u)"
rm -f "/run/user/${UID_NUM}/vr-lobby-daemon.sock" "/run/user/${UID_NUM}/vr-lobby-moonlight.sock" \
      "/run/user/${UID_NUM}/nested_plasma/vr-lobby-daemon.sock" "/run/user/${UID_NUM}/nested_plasma/vr-lobby-moonlight.sock"
mkdir -p \
  "$HOME/Applications/vr-lobby/bin" \
  "$HOME/Applications/vr-lobby/art" \
  "$HOME/.config/systemd/user" \
  "$HOME/.local/state/vr-lobby" \
  "$HOME/.local/share/applications" \
  "$HOME/.local/share/icons/hicolor/256x256/apps"
echo "prepared"
'

echo "== Copying binaries, launcher scripts, service, artwork, and desktop entry via rex cp"
REMOTE_HOME="/home/steamos"
rex -S "${REX_HOST}" cp \
  "${REPO_ROOT}/frame/dist/vr-lobby-update" \
  "${REPO_ROOT}/frame/dist/vr-lobby-daemon" \
  "${REPO_ROOT}/frame/dist/vr-lobby-xr" \
  "${REPO_ROOT}/frame/dist/iris_decode_smoke" \
  "${REPO_ROOT}/frame/dist/steam_ui_smoke" \
  ":${REMOTE_HOME}/Applications/vr-lobby/bin/"

rex -S "${REX_HOST}" cp \
  "${REPO_ROOT}/frame/launcher/vr-lobby.sh" \
  "${REPO_ROOT}/frame/launcher/vr-lobby-daemon-run.sh" \
  "${REPO_ROOT}/frame/launcher/register-steam-shortcut.py" \
  ":${REMOTE_HOME}/Applications/vr-lobby/"

rex -S "${REX_HOST}" cp \
  "${REPO_ROOT}/frame/launcher/art/icon.png" \
  "${REPO_ROOT}/frame/launcher/art/grid.png" \
  "${REPO_ROOT}/frame/launcher/art/wide.png" \
  "${REPO_ROOT}/frame/launcher/art/hero.png" \
  "${REPO_ROOT}/frame/launcher/art/logo.png" \
  ":${REMOTE_HOME}/Applications/vr-lobby/art/"

rex -S "${REX_HOST}" cp \
  "${REPO_ROOT}/frame/launcher/vr-lobby-daemon.service" \
  ":${REMOTE_HOME}/.config/systemd/user/vr-lobby-daemon.service"

rex -S "${REX_HOST}" cp \
  "${REPO_ROOT}/frame/launcher/art/icon.png" \
  ":${REMOTE_HOME}/.local/share/icons/hicolor/256x256/apps/vr-lobby.png"

rex -S "${REX_HOST}" cp \
  "${REPO_ROOT}/frame/launcher/vr-lobby.desktop" \
  ":${REMOTE_HOME}/.local/share/applications/vr-lobby.desktop"

echo "== Finalizing permissions, systemd unit, and Steam shortcut on ${REX_HOST}"
rex_run_capture '
set -euo pipefail
chmod +x \
  "$HOME/Applications/vr-lobby/bin/vr-lobby-update" \
  "$HOME/Applications/vr-lobby/bin/vr-lobby-daemon" \
  "$HOME/Applications/vr-lobby/bin/vr-lobby-xr" \
  "$HOME/Applications/vr-lobby/bin/iris_decode_smoke" \
  "$HOME/Applications/vr-lobby/bin/steam_ui_smoke" \
  "$HOME/Applications/vr-lobby/vr-lobby.sh" \
  "$HOME/Applications/vr-lobby/vr-lobby-daemon-run.sh" \
  "$HOME/Applications/vr-lobby/register-steam-shortcut.py"
systemctl --user daemon-reload
python3 "$HOME/Applications/vr-lobby/register-steam-shortcut.py"
update-desktop-database "$HOME/.local/share/applications" 2>/dev/null || true
gtk-update-icon-cache -f -t "$HOME/.local/share/icons/hicolor" 2>/dev/null || true
'
echo "== Done"
