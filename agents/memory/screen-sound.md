# Screen sound

Written 2026-12-29. What is built and what is not: [docs/SCREEN-AUDIO-ARCHITECTURE.md](../../docs/SCREEN-AUDIO-ARCHITECTURE.md#status-2026-12-29).
Everything below was seen in Playwright's headless Chromium on a cloud Linux machine with the stand-in
sidecar. None of it has been tried with a real Sunshine or Apollo host, on Windows, or in a headset.

## The path

Host Opus (stereo, 48 kHz, 5 ms packets) → `vr-lobby-moonlight` (`AudioPacket`, tag `0x04`) → bridge
(`video/peer.rs`, a second send-only m-section, payload type 111) → page (`bridgeVideo.ts`,
`picture.sound`) → two HRTF speakers at the screen (`audio/screenAudio.ts`) and a second audio
transceiver to the friend (`WebRTCPeer.setScreenAudioTrack`). Nothing is decoded on the way except by
the browser.

## Traps

- **Chromium is mono unless told.** It decodes a received Opus track as mono, and encodes one it sends
  as mono, unless the description on its side has `stereo=1` in that section's Opus `fmtp`. Its
  `createAnswer()` does not copy `stereo=1` from the offer. So both the page's answer to the bridge and
  the offers and answers between players go through `stereoOpus()` (`audio/stereoSdp.ts`) before
  `setLocalDescription`. A different `fmtp` for payload type 111 in two sections of one BUNDLE is
  accepted: the voice stays mono.
- **Which audio is which** is decided by the section: the voice is the first audio transceiver, anything
  else is screen sound (`voiceTransceiver()` in `webrtcPeer.ts`). Stats are split by `mid` the same way.
- **A remote WebRTC track is silent in WebAudio** without a muted `<audio>` element playing the same
  stream (crbug 933677), for screen sound as for the voice.
- **`createOffer` in `have-remote-offer` throws.** `renegotiate()` returns early there; what was not
  offered is offered after the answer.
- **A stopped share keeps its section** (`inactive`); the receiver learns of the stop from the track's
  `mute`, and of a restart from `unmute`, not from a new `ontrack`.
- **Versions.** The peer protocol is at 2 (`hello.version`); the screen sound section is only made when
  both sides are at 2 or more. A page handed over from a build that did not record the friend's version
  treats the link as version 1 until it reconnects. Pages older than 2026-12-28 refuse a `hello` that is
  not exactly 1.
- **The IPC is defined twice**, in `sidecars/moonlight/src/ipc.rs` (GPL) and `frame/crates/proto/src/ipc.rs`
  (MIT): change both. Receivers skip tags they do not know.
- The mock sidecar plays real Opus from the file named by `VR_LOBBY_MOCK_OPUS` (`[u16 BE length][packet]`…),
  which `check-bridge-video.mjs` makes with ffmpeg; without it the packets are made up and cannot be decoded.

## Checks

- `cargo test -p vr-lobby-bridge --test video` (packets arrive byte for byte; no sound unless asked).
- `node web/scripts/check-bridge-video.mjs`: a tone on the left channel only is heard on the left only.
- `node web/scripts/check-screen-sound.mjs`: two `WebRTCPeer`s in one page; stereo arrives beside the
  voice, a version 1 friend gets one audio section.
