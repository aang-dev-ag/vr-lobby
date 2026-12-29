# `vr-lobby-moonlight` (GPL-3.0-or-later Sidecar)

Standalone Moonlight/Sunshine receiver sidecar for `vr-lobby` on Steam Frame.
It runs out-of-process from the MIT-licensed `frame/` workspace and streams
zero-transcode H.264 Annex-B access units to `vr-lobby-daemon` over a local
Unix domain socket (`--moonlight-sock`). `vr-lobby-bridge` starts it too, to forward video to the
lobby in a browser; on Windows it connects to the named pipe given with `--daemon-sock`.

Desktop audio is forwarded too: the host's stereo Opus packets (48 kHz, 5 ms each), decrypted and
otherwise untouched, as `AudioPacket` messages (tag `0x04`: a time in microseconds from the first
packet, then the packet). `stream --no-audio` leaves them out, and `--mute-host-audio` silences the
host's own speakers. The bridge passes them to the lobby page; the Frame daemon ignores them for now.
See [docs/SCREEN-AUDIO-ARCHITECTURE.md](../../docs/SCREEN-AUDIO-ARCHITECTURE.md).

## Licensing

This crate is licensed under **GPL-3.0-or-later** because it depends on
`moonlight-common-rust`. It has its own empty `[workspace]` table and lockfile
so `frame/` stays free of GPLv3 dependencies.

## Build

ARM64 Linux (Steam Frame, via OrbStack container):

```bash
./scripts/build-frame.sh sidecar-test
./scripts/build-frame.sh sidecar-clippy
./scripts/build-frame.sh sidecar-build   # outputs frame/dist/vr-lobby-moonlight
```

Native host (for local tests or querying a host):

```bash
cd sidecars/moonlight
cargo test
cargo clippy --all-targets -- -D warnings
cargo run -- info <HOST_IP>
```

## CLI Usage

Per-host pairing certs and metadata are stored under
`${XDG_CONFIG_HOME:-$HOME/.config}/vr-lobby/moonlight/hosts/<host>/`
(override with `--config-dir`). Private keys are saved with mode `0600`.

```bash
# 1. Inspect Sunshine/Apollo host
vr-lobby-moonlight info <HOST_IP>

# 2. Pair once (enter the printed 4-digit PIN in the host web UI at https://<HOST_IP>:47990/pin)
vr-lobby-moonlight pair <HOST_IP> --name vr-lobby-frame

# 3. List apps exposed by the host
vr-lobby-moonlight apps <HOST_IP>

# 4. Stream H.264 video into a running vr-lobby-daemon
vr-lobby-moonlight stream <HOST_IP> --app Desktop --width 1920 --height 1080 --fps 30 --bitrate 6000

# 5. Stop the active host session (optional)
vr-lobby-moonlight cancel <HOST_IP>
```

## Recommended Host Settings (Pass-Through MVP)

Because `vr-lobby-daemon` forwards the same H.264 Annex-B access units both to
the local Steam Frame `iris` decoder and over WebRTC to the remote peer:

- Codec: **H.264** (zero B-frames, standard IDR frames preferred over intra-refresh)
- Resolution / FPS / Bitrate: **`1920×1080 @ 30 fps`, `6000 kbps`** (default flags)
- For diagnostics without a daemon: add `--no-daemon --dump-h264 out.h264 --max-frames 90`
