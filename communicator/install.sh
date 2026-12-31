#!/usr/bin/env bash
# Installs, updates or removes Frame Communicator. Run on the Frame itself, as your own user (no sudo).
set -euo pipefail

name="frame-communicator"
here="$(cd "$(dirname "$0")" && pwd)"
config_home="${XDG_CONFIG_HOME:-$HOME/.config}"
data_home="${XDG_DATA_HOME:-$HOME/.local/share}"
# A directory of its own, which the program's updater writes to.
dir="$data_home/$name"
bin="$dir/$name"
launcher="$dir/launch.sh"
registrar="$dir/register-steam-shortcut.py"
art_dir="$dir/art"
unit="$name.service"
unit_dir="$config_home/systemd/user"
desktop="$data_home/applications/$name.desktop"
icons="$data_home/icons/hicolor"
icon_sizes="48 128 256"
config_dir="$config_home/$name"

usage() {
    cat <<'EOF'
Usage: ./install.sh [--no-autostart | --uninstall]
  (no option)     install or update, start with SteamVR, and (re)start it now if SteamVR is running
  --no-autostart  install or update without starting it (start it from the + button in the dashboard)
  --uninstall     remove it (settings and logs are kept)
EOF
}

uninstall=0
autostart=1
for arg in "$@"; do
    case "$arg" in
        --uninstall) uninstall=1 ;;
        --no-autostart) autostart=0 ;;
        -h | --help) usage; exit 0 ;;
        *) echo "Unknown option: $arg" >&2; usage >&2; exit 2 ;;
    esac
done

# A copy started by hand runs outside the service; it leaves the usual way on SIGTERM.
stop_manual_instance() {
    local lock="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/$name.lock" pid argv0
    [[ -r "$lock" ]] || return 0
    pid="$(head -n 1 "$lock" | tr -dc '0-9')"
    # The file outlives the process, and its number may belong to another one by now.
    [[ -n "$pid" && -r "/proc/$pid/cmdline" ]] || return 0
    argv0="$( { tr '\0' '\n' <"/proc/$pid/cmdline"; } 2>/dev/null | head -n 1 || true)"
    [[ "$(basename -- "${argv0:-x}")" == "$name" ]] || return 0
    [[ "$pid" != "$(systemctl --user show -p MainPID --value "$unit" 2>/dev/null || echo 0)" ]] || return 0
    echo "Stopping the $name (PID $pid) that was started outside the service..."
    kill -TERM "$pid" 2>/dev/null || return 0
    for _ in $(seq 1 50); do
        [[ -d "/proc/$pid" ]] || return 0
        sleep 0.1
    done
    echo "Warning: PID $pid is still running. Quit it from its tab in the SteamVR dashboard." >&2
}

refresh_caches() {
    if command -v update-desktop-database >/dev/null 2>&1 && [[ -d "$data_home/applications" ]]; then
        update-desktop-database "$data_home/applications" || true
    fi
    if command -v gtk-update-icon-cache >/dev/null 2>&1 && [[ -f "$icons/index.theme" ]]; then
        gtk-update-icon-cache -q "$icons" || true
    fi
    if command -v kbuildsycoca6 >/dev/null 2>&1; then
        kbuildsycoca6 --noincremental >/dev/null 2>&1 || true
    fi
}

if [[ "$uninstall" == 1 ]]; then
    systemctl --user disable --now "$unit" 2>/dev/null || true
    stop_manual_instance
    if [[ -f "$registrar" ]] && command -v python3 >/dev/null 2>&1; then
        python3 "$registrar" --remove >/dev/null 2>&1 || true
    fi
    rm -f "$unit_dir/$unit" "$bin" "$bin".old* "$launcher" "$registrar" "$desktop"
    rm -rf "$art_dir"
    rmdir "$dir" 2>/dev/null || true
    for size in $icon_sizes; do
        rm -f "$icons/${size}x${size}/apps/$name.png"
    done
    systemctl --user daemon-reload || true
    refresh_caches
    echo "Removed $name. Settings stay in $config_dir, logs in ${XDG_STATE_HOME:-$HOME/.local/state}/$name."
    exit 0
fi

if [[ "$(uname -m)" != "aarch64" ]]; then
    echo "This build is for the Steam Frame (aarch64), but this machine is $(uname -m)." >&2
    exit 1
fi
for file in "$name" "contrib/$unit" "contrib/$name.desktop" "contrib/$name-launch.sh" "contrib/register-steam-shortcut.py"; do
    if [[ ! -f "$here/$file" ]]; then
        echo "Missing $here/$file. Unpack a release archive and run install.sh from there." >&2
        exit 1
    fi
done

# Written beside and renamed, so a running copy is not disturbed.
install -Dm755 "$here/$name" "$bin.new"
mv -f "$bin.new" "$bin"
install -Dm755 "$here/contrib/$name-launch.sh" "$launcher.new"
mv -f "$launcher.new" "$launcher"
install -Dm755 "$here/contrib/register-steam-shortcut.py" "$registrar.new"
mv -f "$registrar.new" "$registrar"
if [[ -d "$here/contrib/art" ]]; then
    mkdir -p "$art_dir"
    for png in "$here/contrib/art/"*.png; do
        [[ -f "$png" ]] || continue
        install -m644 "$png" "$art_dir/$(basename -- "$png")"
    done
fi

# The program draws its own icon.
for size in $icon_sizes; do
    mkdir -p "$icons/${size}x${size}/apps"
    "$bin" --dump-settings-png /dev/null --size "$size" \
        --thumbnail-png "$icons/${size}x${size}/apps/$name.png" >/dev/null 2>&1 ||
        echo "Warning: couldn't draw the ${size}px icon" >&2
done

mkdir -p "$(dirname "$desktop")"
sed -e "s|@LAUNCHER@|$launcher|g" -e "s|@BINARY@|$launcher|g" "$here/contrib/$name.desktop" >"$desktop.tmp"
chmod 644 "$desktop.tmp"
mv -f "$desktop.tmp" "$desktop"
refresh_caches

shortcut_registered=0
if command -v python3 >/dev/null 2>&1 && [[ -f "$art_dir/icon.png" ]]; then
    if python3 "$registrar" >/dev/null 2>&1; then
        shortcut_registered=1
    else
        echo "Note: couldn't register the Steam shortcut (is Steam running?). Run later: python3 $registrar"
    fi
fi

# The first time, take the lobby that the VR lobby's own client on this headset joins, if there is one.
launcher="$config_home/vr-lobby/launcher.env"
if [[ ! -e "$config_dir/config.json" && -r "$launcher" ]]; then
    invite="$(sed -n "s/^VR_LOBBY_DAEMON_ARGS=.*--join[ =][\"']*\([^\"' ]*\).*/\1/p" "$launcher" | tail -n 1)"
    # Nothing that would need escaping in JSON.
    if [[ -n "$invite" && "$invite" != *[\"\\]* ]]; then
        mkdir -p "$config_dir"
        (umask 077 && printf '{ "lobby": { "invite": "%s" } }\n' "$invite" >"$config_dir/config.json")
        echo "Took the lobby's invite link from $launcher."
    fi
fi

install -Dm644 "$here/contrib/$unit" "$unit_dir/$unit"
systemctl --user daemon-reload

steamvr_running=0
if systemctl --user is-active --quiet steamvr.service; then
    steamvr_running=1
fi

if [[ "$autostart" == 1 ]]; then
    systemctl --user enable "$unit"
    if [[ "$steamvr_running" == 1 ]]; then
        stop_manual_instance
        systemctl --user restart "$unit"
    fi
else
    systemctl --user disable "$unit" 2>/dev/null || true
    # One already running as the service starts again from the new file.
    if systemctl --user is-active --quiet "$unit"; then
        systemctl --user restart "$unit"
    fi
fi

echo
echo "$name $("$bin" --version 2>/dev/null | awk '{print $2}') is installed."
if [[ "$autostart" == 1 ]]; then
    echo "  It starts with SteamVR$([[ "$steamvr_running" == 1 ]] && echo ", and is running now")."
    echo "  While it runs and voice is on, the friend in the lobby can hear you."
else
    echo "  Autostart is off. Start it from Steam Library (Non-Steam -> Frame Communicator)"
    echo "  or the + button in the SteamVR dashboard."
fi
if [[ "$shortcut_registered" == 1 ]]; then
    echo "  Steam:    Library -> Non-Steam -> Frame Communicator (run again to show/hide)"
fi
cat <<EOF
  Settings: its tab in the SteamVR dashboard, or $config_dir/config.json
  Logs:     journalctl --user -u $name -f
  Remove:   ./install.sh --uninstall
EOF
