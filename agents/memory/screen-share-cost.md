# What a shared screen costs the viewer

Reported 2026-12-27: sharing a PC screen makes the friend's Steam Frame drop frames.

- The browser copies each video frame to the GPU **synchronously on the thread that draws VR**. Time per
  frame on a 4-core cloud machine with software rendering, sender on the same machine: 10 ms at 720p,
  24 ms at 1080p, 40 ms at 1440p. Compare sizes only; these are not Frame timings. A 72 fps frame has 13.9 ms.
- On a Frame, Chromium also decodes H.264 on the CPU (4-6 ms a frame at 1080p, from research).
- Detail beyond 1080p is wasted: from the seat a screen spans roughly 500-600 px of a 1728 px eye buffer
  (calculated from the layout and an assumed 100-110° field of view).

So the viewer sets the limit (`web/src/screen/shareQuality.ts`): it sends `screen_limits`, the sharer
scales its encoder. `ShareGovernor` steps down when the viewer's frame rate falls more than 15% below
normal, and tries a step back up after 60 s (5 min at most after failed tries).

Until 2026-12-30 it never stepped up, so quality fell the longer a player stayed. Seen on a PC headset in
the page's console: page updates and other slowdowns took the friend's share from 1080p30 to 540p15
(3 Mbps ceiling) within 4 and 8 minutes of a page update, with no packet loss and 0.5 ms hardware
decode. To check a live page: `__vrLobbyDiag().screenLimits`, and `pc.getStats()` for the real size (the
HUD's video numbers mix in the dead streams of earlier shares). **Both** players need a build with this; an old
sharer ignores the message.

Not yet verified on a Frame. The viewer's page shows `Video: H264 1280x720 30fps ... dec N ms`.
If 720p is still too heavy there, the next step is moving the frame copy off the main thread (a worker
with `MediaStreamTrackProcessor`). The lasting fix is hardware decoding in the native app (M2).

A screen forwarded by the bridge (Moonlight) is **encoded twice** for the friend: by the host, then by the
sharer's browser. Reported 2026-12-28 as visibly softer than a direct capture, which had the same 6 Mbps cap;
forwarded pictures now get 12 Mbps at 1080p (`FORWARDED_BITRATE`). Read from the code, not measured: whether
12 is enough, or what it costs a Frame's decoder, is unverified. Forwarding the H.264 without the second encode
would need the bridge to talk to the friend.

## Per-player quality-first streaming (2026-12-31)

`SHARE_TIERS` now starts at `3840×2160 @ 60 fps` (down to `960×540 @ 15 fps`), within protocol v2
`screen_limits` bounds so N-1 builds still accept them. `ShareGovernor` supports `autoAdapt = false` (default on
PC `quality` / `max` presets so a fast PC never gets silently downgraded), and `ScreenChannel` supports
`max` / `high` / `standard` outgoing bitrate profiles (up to `50 Mbps` ceiling, High-profile H.264 preferred).
All three knobs (`screens.receive_quality`, `screens.auto_reduce`, `screens.send_bitrate`) are configurable per
player in **All settings → Screens**. Bridge video presets now include `ultra` (4K60, 100 Mbps) and `max`
(4K90, 140 Mbps), and `DEFAULT_STREAM_PREFS` is `1440p60` at `60 Mbps`. `XRQuadLayer` allows up to 4K and
rebuilds when video dimensions change. Verified in unit tests, not yet re-checked on a worn headset.
