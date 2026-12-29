# Project state (2026-12-27)

- The native Steam Frame client (`frame/`: `vr-lobby-daemon` + `vr-lobby-xr` + `iris_decode_smoke` +
  `steam_ui_smoke`) has M2, M3, and latest protocol v1 / Agent World v1 wire support + VR fallback
  notice board/placeholders implemented (M2 committed as `c0f2e6a`, `origin/main` merged as `e87bf78`;
  M3 + protocol/fallback changes in working tree). M4 (polish, TURN, avatar tuning, live 2-peer
  hangout verification) is next.
- **Latest protocol & VR fallbacks (container-verified 2026-12-27, NOT yet verified on hardware):**
  `vr-lobby-proto` implements `protocol/world.md` (`world`, `world-state` `0xB1`, `world-assets`
  `0xC1`, `WorldStore` w/ 400-seed convergence test), `schema.json` `x-constants` parity (core +
  `world.*` + `world.assets.*`), and forward-compatible `parse_control_message()`. `vr-lobby-net`
  opens all 5 DataChannels and flags unknown channels/control messages/room tools; `vr-lobby-daemon`
  hosts `WorldStore` (`engines: ["none"]`, answers `world_asset_need` with `world_asset_none`);
  `vr-lobby-xr` adds a dirty-tracked `1024×1024` bitmap-font sign atlas (`ui_text.rs`,
  `shaders/sign.{vert,frag}`), `Cone` + `emissive` primitives, smooth `world-state` playback, and
  amber/magenta placeholders + VR Fallback Notice Board (`--demo-fallbacks` for standalone checks).
  `web/` tests after merge: `39/39` files (`651/651` tests) and `tsc --noEmit` pass.
- On the Frame hardware (measured 2026-12-27 with synthetic proximity/pose, not human-worn):
  `iris_decode_smoke` decoded `60/60` `1920×1088` NV12 frames at `1.26 ms/frame` with Turnip DMA-BUF
  import; `vr-lobby-daemon --host --self-check` persisted the same `tc...` link across runs, enabled
  OpenAL Soft HRTF, parsed PipeWire `steamos.mic-filters`, and reported `handoff_paused=false`;
  `vr-lobby-xr` rendered `1728×1728` multiview 4× MSAA at `71.8–72.4 fps` (`void`, 120 frames) and
  `74.7 fps` (baked `nebula`, 30 frames) with `depth_layer`, `hand_tracking`, `eye_gaze`,
  `cylinder_layer`, `foveation_eye_tracked`, and `dmabuf_import` enabled.
- **M3 Steam UI sharing & DMA-BUF fix (measured 2026-12-27):** `3d00000.gpu` (Adreno 750 / Turnip) is
  `dma-coherent=NO` while `aa00000.video-codec` (`iris`) is `dma-coherent=YES` (snoops CPU cache).
  Moving exported NV12 targets to `memoryTypes[1]` (`HOST_CACHED`) + mapping once +
  `vkInvalidateMappedMemoryRanges` + `DMA_BUF_IOCTL_SYNC` (`START|READ` + `END|READ`) after submit
  dropped `green_nv12_zero` from `1.56M / 2.05M` (`WC` type 0) to **`0` across `f00..f10` and `f30`**
  (`IDR #1 = 8213 B` vs `IDR #31 = 8212 B`, `frame0_luma min=16, max=16, mean=16.00`, `0.144–0.258 ms`
  avg GPU, `30.51 fps`). Concurrent `vr-lobby-daemon --host --no-mic` + `vr-lobby-xr --share-steam-ui
  --frames 150` ran at **`71.6 fps`** (`share_aus=63`) with clean daemon start/forward/stop logs after
  removing `OpenVr::connect_background()` from `streamer.rs` (it tore down the live OpenXR session in
  `vrclient.so`).
- **Panels pulled off the wrist (2026-12-29):** the wrist menu, any one of its pages and the hosted agent's panel can stand in the room
  as one of the player's screens (`web/src/screen/pinnedPanels.ts`; ids `w-…`, private until shared, sent to the friend as
  video, so no protocol change). Seen in headless Chromium with the fake WebXR session, two pages; not on a headset.
- **Many movable screens in `web/` (2026-12-28/29, peer protocol v2):** up to 16 per player, moved
  and resized by their owner, shared by default. A v1 friend (and `frame/`, not ported) gets the first
  screen only.
  - **Seen in desktop Chromium only:** two browsers, new/new, new/old and old/new, a live update while
    connected, and VR grab/resize with a fake WebXR session.
  - **Not checked:** a headset, the XR quad-layer path (the fake session has no layers), a second real
    streaming source.
- **Dual-screen rendering & Moonlight zero-transcode pass-through (2026-12-27):**
  - **Measured on Steam Frame hardware (synthetic proximity/pose, not human-worn):**
    `iris_decode_smoke --instances 2` decoded `60/60` `1920×1088` NV12 frames concurrently on
    `/dev/video-dec0` at `1.96–1.97 ms/frame` each with Turnip Adreno 750 DMA-BUF import (`100%` luma
    nonzero). `vr-lobby-xr --probe-dual-video` rendered dual OpenXR Quad (`150` frames) and
    Cylinder (`60` frames) layers at `71.2 fps` (`local_video_active=true`,
    `remote_video_active=true`) after switching `VideoLayer` to a compute-scratch image +
    `cmd_copy_image` (OpenXR quad swapchains reject `VK_IMAGE_USAGE_STORAGE_BIT`).
  - Added standalone GPL-3.0-or-later sidecar `sidecars/moonlight/` (`vr-lobby-moonlight`, own
    empty `[workspace]` + lockfile, pinning `moonlight-common-rust` `985997ce`) with `info`, `pair`,
    `apps`, `stream`, `cancel` CLI commands, `0600` per-host cert storage, H.264 Annex-B AU assembly
    + SPS/PPS caching, and video-only Unix socket IPC (`--moonlight-sock`). `vr-lobby-daemon` fans
    out sidecar AUs to both `vr-lobby-xr` (`LocalVideo*`) and `str0m` WebRTC (with monotonic
    sidecar `conn_id` disconnect protection and profile-matched H.264 PT selection incl. High Profile
    `0x6400`), routing RTCP PLI back to `DaemonToSidecar::RequestKeyframe`.
  - **Verified:** `frame/` container tests, `clippy -D warnings`, and release build pass (incl.
    `selects_h264_tx_payload_type_matching_sps_profile` and
    `loopback_webrtc_forwards_high_profile_h264_and_pli`); `sidecars/moonlight/` (`9/9` tests,
    `clippy -D warnings`) passes on both macOS and ARM64 container (`frame/dist/vr-lobby-moonlight`,
    `5.1M` stripped `aarch64`); deployed to Frame and verified live `vr-lobby-moonlight info`
    against an Apollo `7.1.431.-1` server plus live `vr-lobby-daemon` IPC fan-out smoke check
    (including superseded-sidecar disconnect handling).
  - **Design proposal only:** `docs/SCREEN-AUDIO-ARCHITECTURE.md` captures the planned spatial stereo
    shared-screen audio architecture; desktop audio remains intentionally omitted for now.
- **Steam Frame launcher & shortcut (deployed & smoke-verified 2026-12-27):** `scripts/deploy-frame.sh`
  deploys `frame/dist/{vr-lobby-daemon,vr-lobby-xr,iris_decode_smoke,steam_ui_smoke}`, launcher
  wrappers (`frame/launcher/vr-lobby.sh`, `vr-lobby-daemon-run.sh`), systemd user unit
  (`vr-lobby-daemon.service`, started on demand rather than enabled at boot), `.desktop` entry +
  `hicolor` icon, and generated Steam artwork (`frame/launcher/generate_art.py` →
  `frame/launcher/art/*.png`) via `rex`, and registers a live non-Steam VR shortcut (`OpenVR: 1`,
  `register-steam-shortcut.py` via Steam CEF `SharedJSContext` + `vr-lobby.vrmanifest` in
  `appconfig.json`). Launcher wrappers pin `XDG_RUNTIME_DIR=/run/user/<uid>` so Plasma/Steam/systemd
  agree on the daemon socket path and strip Steam `LD_LIBRARY_PATH` / `MESA_GL_*` overrides.
  Smoke-verified on hardware with synthetic worn (`physical_worn: false`): `SELF_CHECK OK`
  (`hrtf_enabled=true`, `handoff_paused=false`), `vr-lobby-daemon.service` started and listened
  cleanly, `vr-lobby.sh --frames 30 --demo-fallbacks` rendered `30` frames at `75.1 fps`
  (`1728×1728` multiview 4× MSAA) with `vr-lobby-xr connected` in `daemon.log`, and the service
  stopped cleanly afterwards.
- **Pipelined Vulkan submission (deployed & worn-verified 2026-12-27):** `VkRenderer` switched from a
  single command buffer + post-submit `wait_for_fences()` stall to double-buffered
  (`FRAMES_IN_FLIGHT = 2`) command buffers/fences with an `EXTERNAL -> 0` `SubpassDependency2` on
  the transient 4× MSAA attachments, dedicated `aux_cmd_buf`/`aux_fence` (+ `wait_all_in_flight()`)
  for `bake_sky()` / `upload_sign_atlas()`, stack-allocated `ClearValue` arrays, hoisted
  `punch_models`, and 720-frame/PASS CPU+submit timing logs. Earlier worn SteamVR session measured
  `11,747` presents (`6` dropped, `5` on startup), `3.81–3.87 ms` app GPU, and `13.21–13.57 ms`
  SteamVR-reported app CPU (prior to this fix). After deploying the pipelined build, a 60-frame
  synthetic-worn smoke test (`physical_worn: false`) passed at **`72.5 fps`** with
  `avg_app_cpu=1.11 ms` and `avg_vk_submit=0.14 ms` (`clippy -D warnings` clean, `43/43` container
  tests). **Live worn headset verification** (with live `1920×1080 @ 30 fps` Steam UI H.264 capture
  active, launched from the Steam Frame UI shortcut): SteamVR `vrcmd --stats` reported
  `average_application_cpu_time_ms` **`0.65 ms`** (down from `13.21–13.57 ms`, `−95%`),
  `average_application_gpu_time_ms` **`3.61 ms`**, `71.88 Hz` steady-state (`362/362`
  presents/submits over 5 s), `0` post-startup dropped frames across `3,615` frames (`8` startup),
  `2` reprojected (`0.06%`, during backdrop cubemap bakes), and `0` dropped / `0` reprojected in
  steady state; in-app 720-frame logs showed `avg_app_cpu=0.49–0.53 ms` (`max=0.95–1.48 ms` steady
  state) and `avg_vk_submit=0.11–0.13 ms`, with Adreno 750 at `366–500 MHz` (`36.6–38.5 °C`,
  `8.33 W` total battery draw).
  - **Live paired Moonlight/Apollo streaming & inline video fix (2026-12-27):**
    - Vendored and patched `moonlight-common-proto` inside
      `sidecars/moonlight/vendor/moonlight-common-proto/` via `[patch]` so idle desktop gaps
      (`IDLE_FRAME_TIMEOUT = 2000 ms`) no longer trigger the upstream `100 ms`
      `FULL_FRAME_RECEIVE_TIMEOUT` unsync/IDR loop (`84/84` proto tests, `9/9` sidecar tests,
      `clippy -D warnings` clean). Verified live paired `1920×1080 @ 30 fps` H.264 streaming from
      Apollo into `vr-lobby-daemon` and `vr-lobby-xr` (`4,320+` frames, `0` dropped, `0` IDR
      unsyncs after the first video packet).
    - **Human-worn visual check & fix:** the separate OpenXR `CompositionLayerQuad` underlay
      floated/lagged relative to its 3D bezel in `CompositionLayerProjection`, compounded by a
      synchronous `vkWaitForFences` stall in `VideoLayer::upload_one` (`avg_app_cpu` rose from
      `0.53 ms` to `2.0–3.7 ms`, `max 12.8 ms`). Replaced the underlay quad with inline mipmapped
      (`4` mips, trilinear, IEC sRGB→linear `shaders/video.frag`) textured quads inside
      `VkRenderer`'s main multiview 4× MSAA render pass with per-frame-slot (`2`) zero-stall async
      compute recorded into the frame command buffer. Deployed to Frame (`iris` `1920×1088` decode
      active; `frame/` tests, `clippy -D warnings`, and release build pass).
- **Not yet verified on hardware:** post-fix human-worn visual stability and `Perf (720 frames)`
  CPU timing for inline video quads (waiting for next headset focus), remote Chrome WebRTC receipt
  of live paired Moonlight H.264 frames, lit `valve.steam.gamepadui.main` frames (window stayed
  `visible=false` / valid `Y=16` black during the unattended run), visual check of the shortcut
  tile/artwork and `--demo-fallbacks` VR fallback notice board/placeholders, a live 2-peer
  Frame↔Windows WebRTC session (including voice, bidirectional H.264 video, and Agent World
  interoperability), and live external game voice handoff triggering.
- Web changes made after commit `8e27342` have not been re-checked on a real headset. NOTES.md says so
  per entry; keep that up.
- Pushing to `main` deploys `web/` to GitHub Pages at once.

- **Steam Frame self-update (`vr-lobby-update`, 2026-12-27):** `frame/crates/update` wraps
  `self_update` 1.4 for GitHub releases tagged `frame-v0.2.<run number>`
  (`vr-lobby-frame-aarch64-unknown-linux-gnu.tar.gz`, `SHA256SUMS`, optional `SHA256SUMS.sig`),
  enforces `https://` + GitHub host allowlist (`http://` loopback-only for `--api-base-url`),
  rejects symlinks/special files via `symlink_metadata`, verifies SHA-256 and strict Ed25519
  signatures when `VR_LOBBY_RELEASE_PUBKEY`/`--public-key` is set (never executes unsigned staged
  binaries unless `--allow-unsigned-exec`), installs atomically via `MoveAll`, and restarts an
  active daemon. On 2026-12-28 the Frame release workflow was removed (the project owner: no Actions on the client for now).
  Before that, `release-frame.yml` published a signed release
  from every push to `main` that touches the client (no tags made by hand, no stable channel; the
  project owner's choice while development is early). The signing secret and public key variable are
  set on GitHub. Installing on the Frame is still manual. Verified in the ARM64 container with `16/16` tests, `clippy -D warnings`,
  and `--locked` release build (`GLIBC_2.39`) on 2026-12-27; **not yet released or run on the
  Frame**.
- **Steam Frame Wave 2 parity & wire interop (2026-12-27):** `frame/` now integrates `ui`,
  `world` (with `2b24b7a` dynamic-body prediction), `assets` (P2P chunks, PBR GLBs, 16-source
  OpenAL Soft pool + OGG Opus fallback), `games` (SteamOS fail-closed `GameDesk`/launcher),
  `rules` (QuickJS sandbox, `3d210db` shared rule scripts, `AgentLink` client), `ShareGovernor`,
  Cloudflare TURN (`rustls-tls`), privacy-safe `SceneCapture` (blank panels, no inline
  `VideoQuadInput`), and `2dd5253`/`e90095b`/`caefc1d` (`AgentTalk` keeps voice live, two-note
  chime, `world_talk` spatial peer earcon). Container-verified (`215/215` tests, `clippy -D warnings`,
  `--locked` release build, `GLIBC <= 2.39`, zero `libssl.so`); **not yet verified on a real
  Steam Frame**. Wave 3 / P7 (`347bab0`..`524c36e`: ACP-hosted agent UI panel, two-drawer Wrist
  Menu + saved games, multi-agent chat) is not yet ported (see `docs/FRAME-PARITY-PLAN.md`).
