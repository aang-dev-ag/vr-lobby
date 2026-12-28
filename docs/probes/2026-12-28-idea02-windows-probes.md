# IDEA-02 Windows 11 Probes — 2026-12-28

Non-elevated probes executed on `2026-12-28` inside an interactive desktop session on a **Windows 11 26H2** test laptop to validate the user-space tray app shell, OS integration primitives, Windows `vr-lobby-moonlight` build, and local video stream forwarding into Chrome `159`. All temporary probe sources, build outputs, Chrome profiles, registry entries, Credential Manager entries, and scratch directories were removed afterward.

> **Privacy note:** No usernames, hostnames, LAN/Tailscale IP addresses, or personal paths are recorded here. Generic placeholders (`%APPDATA%`, `%LOCALAPPDATA%`, `%USERPROFILE%`, `127.0.0.1`) are used throughout.

---

## Environment

- **Date:** `2026-12-28`
- **OS:** Windows 11 Home `26H2` (Build `26300.10251`)
  - *Note:* `HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProductName` still reports `"Windows 10 Home"` (standard Windows 11 registry legacy string), paired with `DisplayVersion=26H2`, `Build=26300.10251`.
- **Hardware:** Intel Core i5-10500H (6C/12T), 16 GB RAM, Intel UHD Graphics (`31.0.101.2140`) + NVIDIA GeForce RTX 3060 Laptop GPU (`32.0.16.2114`) + SudoMaker Virtual Display Adapter (`1.10.9.289`)
- **Toolchain & runtime:** `rustc 1.100.1`, `cargo 1.100.1` (`x86_64-pc-windows-msvc`), VS 2022 BuildTools, `git 2.56.1.windows.1`, PowerShell `7` (`pwsh`), Chrome `159.0.8154.113`, Apollo `7.1.431.-1` (`ApolloService` running on `47984/47989/47990`), Developer Mode OFF (`AllowDevelopmentWithoutDevLicense` unset), Node.js not installed in PATH.
- **Session context:** Executed inside the active interactive user desktop session (non-elevated, zero UAC) via the lab's interactive session runner; existing `desktop-agent.ps1` in `%LOCALAPPDATA%\VRLobbyHelper` reports `$ProtocolVersion = 7`.

---

## Summary Matrix

| Probe | Check | Result | Design Impact on `RUST-LOBBY-BRIDGE-PLAN.md` |
|---|---|---|---|
| **1 / A1** | `tray-icon 0.29.0` + `muda 0.22.3` pure Win32 loop (no `winit`) | **PASS** (`392 ms`) | Use hidden Win32 window + `GetMessageW`/`DispatchMessageW` + `WM_QUERYENDSESSION`/`WM_ENDSESSION`; zero `winit` dependency. |
| **1 / A2** | Single-instance guard (`CreateMutexW`) | **PASS** | `Local\vr-lobby-bridge-<hash>` mutex detects duplicate launch cleanly (`ERROR_ALREADY_EXISTS`). |
| **1 / A3** | User-scoped autostart (`HKCU\...\Run`) | **PASS** | Zero-UAC toggle works directly for `"<exe>" tray` (or GUI tray launcher). |
| **1 / A4** | File association (`AssocQueryStringW`) + `craft-atomic` | **PASS** *(2 findings)* | `cmd /c assoc .toml`/`.json` returns empty on Win11; use `AssocQueryStringW` with `notepad.exe` fallback. `craft-atomic` works on NTFS, but git dep clones the 278-crate `craft-libs` monorepo. |
| **1 / A5** | Windows Job Objects (`KILL_ON_JOB_CLOSE`) | **PASS** (`16 ms` / `4 ms`) | Graceful `TerminateJobObject` reaped grandchild in `16 ms`; hard-killing parent (`TerminateProcess`) caused kernel auto-reap in `4 ms`. |
| **1 / A6** | Locked running `.exe` self-update (`IDEA-05`) | **PASS** | Rename-to-`.old` + move staged v2 + `--version` check + spawn v2 `--cleanup-old` works unprivileged on NTFS. |
| **1 / A7** | OpenCode `auth.json` sharing without Developer Mode | **TRAP CONFIRMED** | `symlink_file` fails with `ERROR_PRIVILEGE_NOT_HELD (1314)` when Developer Mode is off (Node `isolation.js` silently swallows it). `std::fs::hard_link` **PASSES** unprivileged with live sync. |
| **1 / A8** | Windows Credential Manager & DPAPI | **PASS** | `CredWriteW`/`CredReadW`/`CredDeleteW` and `CryptProtectData`/`CryptUnprotectData` round-trip in user space with zero UAC. |
| **2** | `sidecars/moonlight` Windows MSVC build + live Apollo `info` | **PASS** *(1 gate)* | Only `tokio::net::UnixStream` failed on Windows (`libc` unused warning). Gating it produced a working `vr-lobby-moonlight.exe` that queried live Apollo `7.1.431.-1`. Add Named Pipe IPC. |
| **3 / 3b** | `str0m 0.26` loopback WebRTC vs. WebCodecs WS in Chrome `159` (`1080p60`) | **PASS** *(2 findings)* | `str0m` HW decode `0.42–0.49 ms` (`0` drops) for Baseline & High, `2×` streams `0.68–0.77 ms` (`0` drops), PLI `1/1` recovery, `playoutDelayHint = 0` cut 2× jitter buffer `60 → 34–36 ms`. Browser track re-share costs `12–13 ms/frame` encode and ramps down without tuning. WebCodecs WS decoded `120/120` HW frames (`0.41–0.44 ms`, `13–15 ms` first frame). |

---

## Detailed Results

### Probe 1 — Windows User-Space Tray Shell, OS Integration, Job Objects, Self-Update, Auth Links & Secrets

Built and executed a native release probe binary (`tray-icon 0.29.0`, `muda 0.22.3`, `windows-sys 0.59.0`, `craft-atomic 0.1.0` pinned to `storytold/craft-libs` rev `a9949872bd91ecf6bcec4e86339e3f50ad007fb9`) inside the active interactive desktop session:

- **A1 (`tray-icon` + `muda` without `winit`):** **`PASS A1_TRAY_NO_WINIT elapsed_ms=392`**
  - Registered a minimal Win32 window class (`CreateWindowExW`, `GetMessageW`, `TranslateMessage`, `DispatchMessageW`) handling `WM_QUERYENDSESSION`, `WM_ENDSESSION`, and a custom `WM_APP_WAKE` (`WM_USER + 42`).
  - Note: `windows-sys 0.59` requires the `Win32_Graphics_Gdi` feature for `RegisterClassW` / `WNDCLASSW` alongside `Win32_UI_WindowsAndMessaging`.
  - Built a full menu (`Status` disabled header, `Open Config File`, `Reload Config`, `Copy Pairing Link`, `Check for Updates`, `Start at Login` check item, `Restart`, `Quit`), updated tooltip and icon dynamically, received `WM_APP_WAKE` from a worker thread, and destroyed the tray/window cleanly with zero `winit` dependency.
- **A2 (Single-Instance Guard):** **`PASS A2_SINGLE_INSTANCE_MUTEX`**
  - `CreateMutexW("Local\\vr-lobby-bridge-probe-mutex-v1")` held by the parent; a spawned child immediately observed `ERROR_ALREADY_EXISTS` and exited with sentinel code `42`.
- **A3 (User-Scoped Autostart):** **`PASS A3_HKCU_RUN`**
  - `RegCreateKeyExW` / `RegSetValueExW` / `RegQueryValueExW` / `RegDeleteValueW` under `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` round-tripped `"%LOCALAPPDATA%\VRLobbyBridge\vr-lobby-bridge.exe" tray` cleanly without elevation (test value deleted immediately).
- **A4 (`.toml` Association & `craft-atomic`):** **`PASS A4_CRAFT_ATOMIC_WIN32`**
  - Legacy `cmd /c assoc .toml` and `assoc .json` returned empty on Windows 11 (only `.txt=txtfilelegacy` appeared).
  - Win32 `AssocQueryStringW(ASSOCF_NONE, ASSOCSTR_EXECUTABLE, ext, "open", ...)` resolved the per-user handler accurately:
    - `.toml` → `Zed.exe` (user's installed editor on the test laptop)
    - `.json` → `Zed.exe`
    - `.txt` → `Notepad.exe`
  - Fallback rule: when `AssocQueryStringW` returns an error / no association on a fresh PC, launch `notepad.exe <path>` instead of triggering the Windows "Choose an app" dialog.
  - `craft_atomic::WriteOptions::default().with_new_file_permissions(NewFilePermissions::Private)` succeeded for both initial creation and atomic overwrite of `config.toml` on NTFS.
  - **Dependency trade-off (`IDEA-18`):** Pulling `craft-atomic` from `git = "https://github.com/storytold/craft-libs"` made Cargo clone the entire 278-crate monorepo (cold build waited several minutes for git fetch and crate cache lock). CI caching or a thin internal atomic-write seam avoids punishing contributors until crates.io publishing lands.
- **A5 (Windows Job Objects):**
  - **`PASS A5A_JOB_TERMINATE grandchild_pid=17004 reaped_ms=16`** — `TerminateJobObject` on `cmd.exe /d /c powershell ...` terminated the `powershell.exe` grandchild in `16 ms`.
  - **`PASS A5B_JOB_KILL_ON_CRASH grandchild_pid=18896 reaped_ms=4`** — Hard-killing the parent process with `TerminateProcess(..., 9)` caused the kernel (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) to reap the `powershell.exe` grandchild in `4 ms`.
- **A6 (Locked Running `.exe` Self-Update):** **`PASS A6_LOCKED_EXE_SELF_UPDATE`**
  - While `vr-lobby-bridge.exe` was executing on NTFS, renaming itself to `vr-lobby-bridge.exe.old`, renaming `staged_v2.exe` to `vr-lobby-bridge.exe`, running `--version` smoke-check, spawning v2 with `--cleanup-old`, exiting v1, and retrying deletion of `.old` in v2 succeeded cleanly and left no `.old` file behind.
- **A7 (OpenCode `auth.json` Sharing Without Developer Mode):** **`PASS A7_AUTH_LINK symlink=ERR raw_os_error=Some(1314) kind=Uncategorized hard_link=OK_LIVE_SYNC`**
  - `std::os::windows::fs::symlink_file` failed with **`ERROR_PRIVILEGE_NOT_HELD (1314)`** because Developer Mode is off by default on Windows 11. Because `tools/lobby-bridge/src/acp/isolation.js` catches and ignores symlink failures, OpenCode auth sharing silently fails on standard Windows PCs.
  - `std::fs::hard_link` succeeded unprivileged on the same NTFS volume and immediately reflected updates (`{"token":"v1"}` → `{"token":"v2"}`). Use `hard_link` first on Windows, falling back to atomic copy on cross-volume errors (`EXDEV` / `ERROR_NOT_SAME_DEVICE`).
- **A8 (Windows Credential Manager & DPAPI):** **`PASS A8_CREDMAN_AND_DPAPI`**
  - `CredWriteW` / `CredReadW` / `CredDeleteW` (`CRED_TYPE_GENERIC`, `CRED_PERSIST_LOCAL_MACHINE`) and `CryptProtectData` / `CryptUnprotectData` (`CRYPTPROTECT_UI_FORBIDDEN`) both round-tripped cleanly in user space with zero UAC.

---

### Probe 2 — `sidecars/moonlight` (`vr-lobby-moonlight`) Windows MSVC Build & Live Apollo Query

- Ran `cargo check --locked` on an unmodified copy of `sidecars/moonlight/` with `x86_64-pc-windows-msvc`.
- **Build result:** All dependencies (`moonlight-common-rust` `985997ce`, vendored `moonlight-common-proto`, `rustcrypto`, `ring`, `tokio 1.55.0`, `clap 4.6.10`, `rustls-webpki`) compiled cleanly with zero OpenSSL. The **only** compile error was `tokio::net::UnixStream` (`sidecars/moonlight/src/main.rs:31`, configured out on non-Unix), plus an unused-dependency warning for `libc` on Windows.
- After temporarily gating `UnixStream` / `connect_daemon_ipc` under `#[cfg(unix)]`, `cargo build --locked` succeeded (`BUILD_EXIT=0`, debug binary `13,048,832` bytes), and running `vr-lobby-moonlight.exe info 127.0.0.1` queried the live local Apollo server:

```text
hostname: <redacted>
app_version: 7.1.431.-1
server_type: Apollo
state: SUNSHINE_SERVER_FREE
paired: false
https_port: 47984
current_game: 0
codec_support: ServerCodecModeSupport(H264)
apollo_permissions: ApolloPermissions(0x0)
```

- **Conclusion:** Move `libc` under `[target.'cfg(unix)'.dependencies]` and add Windows Named Pipe IPC (`tokio::net::windows::named_pipe`, `\\.\pipe\vr-lobby-moonlight-<hash>`) in `sidecars/moonlight/src/ipc.rs` and `main.rs` so `vr-lobby-moonlight.exe` runs as an out-of-process GPL-3.0-or-later child supervised inside a Windows Job Object by the MIT `vr-lobby-bridge`.

---

### Probe 3 & 3b — Video Stream Forwarder → Chrome `159` (`str0m 0.26` Loopback WebRTC vs. WebCodecs WS)

Built a native Rust probe (`str0m 0.26.0` with `rust-crypto` + `axum 0.8.9` WS, ICE-Lite loopback `127.0.0.1`, profile-matching `select_h264_pt`) feeding synthetic `1920×1080 @ 60 fps` zero-latency H.264 Annex-B streams (Constrained Baseline `42c02a` and High `64002a`, `g=60`, `bf=0`, `repeat-headers=1`) into Chrome `159.0.8154.113` (fresh isolated temp profile in interactive Session 2).

Chrome `159` offered 7 H.264 payload types in SDP:
`pt=102 (42001f)`, `pt=104 (42001f)`, `pt=108 (42e01f)`, `pt=114 (42e01f)`, `pt=116 (4d001f)`, `pt=39 (4d001f)`, `pt=118 (64001f)`.

| Benchmark (`1920×1080 @ 60 fps`) | Profile → Selected PT | Frames Decoded (Drops) | Avg Decode (ms) | Avg Jitter Buffer (ms) | PLI Sent / Rust Rx | Notes |
|---|---|---:|---:|---:|---:|---|
| `str0m` WebRTC 1× Baseline (IDR start) | `42c02a` → `pt=108 (42e01f)` | `101` (`0`) | `0.42` | `15.45` | `0 / 0` | Full 1080p decode |
| `str0m` WebRTC 1× High (IDR start) | `64002a` → `pt=118 (64001f)` | `132` (`0`) | `0.49` | `31.61` | `0 / 0` | Full 1080p High Profile decode |
| `str0m` WebRTC 2× High (no hint) | `64002a` → `pt=118 (64001f)` | `193 + 193` (`0`) | `0.88 / 0.82` | `60.05 / 59.77` | `0 / 0` | Single `RTCPeerConnection`, 2 tracks |
| `str0m` WebRTC 1× Baseline (P-frame start + `playoutDelayHint=0`) | `42c02a` → `pt=108 (42e01f)` | `114` (`0`) | `0.49` | `55.83` | `1 / 1` | Immediate PLI → IDR recovery |
| `str0m` WebRTC 1× High (P-frame start + `playoutDelayHint=0`) | `64002a` → `pt=118 (64001f)` | `119` (`0`) | `0.47` | `35.20` | `1 / 1` | Immediate PLI → IDR recovery |
| `str0m` WebRTC 2× High (P-frame start + `playoutDelayHint=0`) | `64002a` → `pt=118 (64001f)` | `188 + 188` (`0`) | `0.68 / 0.77` | `35.81 / 34.09` | `1+1 / 2` | `playoutDelayHint=0` cut 2× JB by ~43% |
| Chrome track re-share (`pc_rx.track` → `pcTx` → `pcFriend`) | Untuned `RTCRtpSender` | `158` / `152` | `0.37–0.66` (rx) | `7.85–8.20` | — | Re-encode cost **`12.02–13.28 ms/frame`**; ramped down to **`480×270`** (Probe 3) / **`640×360`** (Probe 3b) |
| WebCodecs `VideoDecoder` over binary WS | `avc1.64002a` (`prefer-hardware`) | `120` (`0` errors) | `0.41–0.44` | N/A (`13–15 ms` 1st frame) | Custom WS | `supportHw: true`, `hasMstg: true` (`MediaStreamTrackGenerator`) |

*Notes:* `firstFrameAt` via `requestVideoFrameCallback` remained empty because the offscreen probe `<video>` elements were not painted to a visible layout frame in the 640×480 window; Chrome `getStats()` `framesDecoded`, `keyFramesDecoded`, `avgDecodeMs`, `avgJitterBufMs`, and `pliCount` confirmed live decoding and PLI recovery. `decoderImplementation` / `encoderImplementation` were omitted by Chrome `getStats()` in this context (`avgDecodeMs` of `0.41–0.88 ms` at 1080p60 is consistent with HW decode).

**Key traps confirmed by Probe 3:**
1. **Multi-slice H.264 AU grouping:** Zero-latency encoders (`x264 -tune zerolatency`, NVENC sliced mode) emit multiple slice NALs per frame. Grouping on every VCL NAL broke decoding (`1440` bogus AUs instead of `120`!). AU boundaries must check `first_mb_in_slice == 0` (MSB `0x80` of the byte immediately after the NAL header) in addition to SPS/PPS/SEI/AUD boundaries.
2. **Browser track re-share cost:** Re-sharing a `str0m`-received `MediaStreamTrack` through Chrome's `RTCRtpSender` works as a zero-protocol-change MVP, but incurs `12.02–13.28 ms/frame` re-encode latency and aggressively scales down resolution (`480×270` / `640×360`) unless `contentHint = 'detail'` and `degradationPreference = 'maintain-resolution'` are applied. True zero-transcode sharing to friends requires Phase 2 bridge-level `str0m` multi-consumer fan-out.
