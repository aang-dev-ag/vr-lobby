#!/usr/bin/env bash
# Starts Frame Communicator from Steam or an application menu without inheriting Steam's game runtime overrides,
# and outside Steam's reaper so voice stays up across game launches. If it is already running, launches the binary
# directly so it sends SIGUSR1 to show or hide the panel.
set -euo pipefail

# Strip Steam-injected GL/runtime overrides meant for games so native Vulkan/PipeWire/OpenVR load cleanly.
unset MESA_GL_VERSION_OVERRIDE MESA_GLSL_VERSION_OVERRIDE LD_LIBRARY_PATH LD_PRELOAD
while IFS='=' read -r name _; do
    if [[ "${name}" == STEAM_RUNTIME* ]]; then
        unset "${name}"
    fi
done < <(env)

# Pin runtime dir to /run/user/<uid> so Steam, systemd, and the binary agree on the lock path.
UID_NUM="$(id -u)"
if [[ -d "/run/user/${UID_NUM}" ]]; then
    export XDG_RUNTIME_DIR="/run/user/${UID_NUM}"
fi
RUNTIME_DIR="${XDG_RUNTIME_DIR:-/tmp}"
if [[ "${RUNTIME_DIR}" == "/tmp" ]]; then
    LOCK="/tmp/frame-communicator-${UID_NUM}.lock"
else
    LOCK="${RUNTIME_DIR}/frame-communicator.lock"
fi

DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
BIN="${DATA_HOME}/frame-communicator/frame-communicator"
UNIT="frame-communicator.service"

if [[ $# -gt 0 ]]; then
    exec "${BIN}" "$@"
fi

is_running() {
    [[ -e "${LOCK}" ]] && ! flock -n "${LOCK}" true 2>/dev/null
}

if is_running; then
    exec "${BIN}"
fi

if command -v systemctl >/dev/null 2>&1 && systemctl --user cat "${UNIT}" >/dev/null 2>&1; then
    systemctl --user reset-failed "${UNIT}" 2>/dev/null || true
    systemctl --user start "${UNIT}"
elif command -v systemd-run >/dev/null 2>&1; then
    systemd-run --user --collect --quiet --unit=frame-communicator-manual "${BIN}"
else
    setsid "${BIN}" </dev/null >/dev/null 2>&1 &
fi

for _ in $(seq 1 30); do
    is_running && break
    sleep 0.1
done
