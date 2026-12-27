#!/usr/bin/env bash
set -euo pipefail

HERE="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"

# Strip Steam-injected GL/runtime overrides meant for games so native Mesa/Vulkan/PipeWire load cleanly.
unset MESA_GL_VERSION_OVERRIDE MESA_GLSL_VERSION_OVERRIDE LD_LIBRARY_PATH LD_PRELOAD
while IFS='=' read -r name _; do
  if [[ "${name}" == STEAM_RUNTIME* ]]; then
    unset "${name}"
  fi
done < <(env)

# Pin runtime dir to /run/user/<uid> so daemon and XR client match across Steam, systemd, and Plasma.
RUNTIME_DIR="/run/user/$(id -u)"
if [[ ! -d "${RUNTIME_DIR}" ]]; then
  RUNTIME_DIR="${XDG_RUNTIME_DIR:-/tmp}"
fi
export XDG_RUNTIME_DIR="${RUNTIME_DIR}"

if [[ ! -e "$HOME/.config/openxr/1/active_runtime.json" && -e /opt/steamvr/steamxr_linuxarm64.json ]]; then
  export XR_RUNTIME_JSON=/opt/steamvr/steamxr_linuxarm64.json
fi

CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/vr-lobby"
if [[ -r "${CONFIG_DIR}/launcher.env" ]]; then
  # shellcheck source=/dev/null
  source "${CONFIG_DIR}/launcher.env"
fi

SOCK="${VR_LOBBY_DAEMON_SOCK:-${RUNTIME_DIR}/vr-lobby-daemon.sock}"
LOGDIR="${VR_LOBBY_LOG_DIR:-$HOME/.local/state/vr-lobby}"
mkdir -p "${LOGDIR}"

if [[ -f "${LOGDIR}/xr.log" ]]; then
  mv -f "${LOGDIR}/xr.log" "${LOGDIR}/xr.log.1"
fi

# Start vr-lobby-daemon outside Steam's reaper so lobby voice stays alive across game launches.
if command -v systemctl >/dev/null 2>&1 && systemctl --user cat vr-lobby-daemon.service >/dev/null 2>&1; then
  systemctl --user start vr-lobby-daemon.service >>"${LOGDIR}/xr.log" 2>&1 || true
elif [[ ! -S "${SOCK}" ]]; then
  if command -v systemd-run >/dev/null 2>&1; then
    systemd-run --user --collect --unit=vr-lobby-daemon "${HERE}/vr-lobby-daemon-run.sh" >>"${LOGDIR}/xr.log" 2>&1 || true
  else
    setsid "${HERE}/vr-lobby-daemon-run.sh" </dev/null >>"${LOGDIR}/daemon.log" 2>&1 &
  fi
fi

# Wait briefly for the daemon IPC socket so initial status/world sync arrives promptly.
for _ in $(seq 1 20); do
  [[ -S "${SOCK}" ]] && break
  sleep 0.1
done

XR_EXTRA=()
if [[ -n "${VR_LOBBY_XR_ARGS:-}" ]]; then
  read -r -a XR_EXTRA <<< "${VR_LOBBY_XR_ARGS}"
fi

export RUST_LOG="${RUST_LOG:-info}"

{
  echo "== $(date -Is) launching vr-lobby-xr SteamAppId=${SteamAppId:-none} sock=${SOCK} extra=${XR_EXTRA[*]} args=$*"
  exec "${HERE}/bin/vr-lobby-xr" --daemon-sock "${SOCK}" "${XR_EXTRA[@]}" "$@"
} >>"${LOGDIR}/xr.log" 2>&1
