# `vr-lobby-moonlight` (GPL-3.0-or-later Sidecar)

Standalone Moonlight/Sunshine receiver sidecar for `vr-lobby`.
It runs out-of-process from the MIT-licensed [Minimal Bridge](../../minimal-bridge/README.md), which
starts it to forward video to the lobby in a browser, and streams zero-transcode H.264 Annex-B access
units to it over a local Unix domain socket; on Windows it connects to the named pipe given with
`--daemon-sock`.

With `--audio` it forwards the host's sound too, as Opus packets:
[docs/SCREEN-AUDIO-ARCHITECTURE.md](../../docs/SCREEN-AUDIO-ARCHITECTURE.md).

## Licensing

This crate is licensed under **GPL-3.0-or-later** because it depends on
`moonlight-common-rust`. It has its own empty `[workspace]` table and lockfile
so the rest of the repository stays free of GPLv3 dependencies.

## Build

With the bridge and its tray, into `minimal-bridge/target/bundle`: `cargo bundle` in `minimal-bridge/`.

On its own (for local tests or querying a host):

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

# 4. Stream H.264 video to the program listening on the socket (the bridge starts this itself)
vr-lobby-moonlight stream <HOST_IP> --app Desktop --width 1920 --height 1080 --fps 30 --bitrate 6000

# 5. Stop the active host session (optional)
vr-lobby-moonlight cancel <HOST_IP>
```

## Recommended Host Settings (Pass-Through MVP)

Because the bridge forwards the same H.264 Annex-B access units over WebRTC without transcoding:

- Codec: **H.264** (zero B-frames, standard IDR frames preferred over intra-refresh)
- Resolution / FPS / Bitrate: **`1920×1080 @ 30 fps`, `6000 kbps`** (default flags)
- For diagnostics without a bridge: add `--no-daemon --dump-h264 out.h264 --max-frames 90`
