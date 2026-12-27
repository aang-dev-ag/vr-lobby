#!/usr/bin/env bash
set -euo pipefail

HERE="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"

# Pin runtime dir to /run/user/<uid> so daemon and XR client agree across
# Steam/gamescope, systemd --user, and Plasma/nested_plasma shells.
RUNTIME_DIR="/run/user/$(id -u)"
if [[ ! -d "${RUNTIME_DIR}" ]]; then
  RUNTIME_DIR="${XDG_RUNTIME_DIR:-/tmp}"
fi
export XDG_RUNTIME_DIR="${RUNTIME_DIR}"

# Unset Steam Runtime overrides that can pull in incompatible host/container libs.
unset LD_LIBRARY_PATH LD_PRELOAD
while IFS='=' read -r name _; do
  if [[ "${name}" == STEAM_RUNTIME* ]]; then
    unset "${name}"
  fi
done < <(env)

CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/vr-lobby"
if [[ -r "${CONFIG_DIR}/launcher.env" ]]; then
  # shellcheck source=/dev/null
  source "${CONFIG_DIR}/launcher.env"
fi

SOCK="${VR_LOBBY_DAEMON_SOCK:-${RUNTIME_DIR}/vr-lobby-daemon.sock}"
LOGDIR="${VR_LOBBY_LOG_DIR:-$HOME/.local/state/vr-lobby}"
mkdir -p "${LOGDIR}"

EXTRA_ARGS=()
if [[ -n "${VR_LOBBY_DAEMON_ARGS:-}" ]]; then
  read -r -a EXTRA_ARGS <<< "${VR_LOBBY_DAEMON_ARGS}"
else
  EXTRA_ARGS=(--host)
fi

export RUST_LOG="${RUST_LOG:-info}"

echo "== $(date -Is) starting vr-lobby-daemon sock=${SOCK} args=${EXTRA_ARGS[*]} $*"
exec "${HERE}/bin/vr-lobby-daemon" --sock "${SOCK}" "${EXTRA_ARGS[@]}" "$@"
