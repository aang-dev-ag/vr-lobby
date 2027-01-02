# Sound of shared screens (2027-01-01)

Design: [docs/SCREEN-AUDIO-ARCHITECTURE.md](../../docs/SCREEN-AUDIO-ARCHITECTURE.md). What it does not make obvious:

- **Why two PCs could not both be heard:** a host's capture (Sunshine or Apollo, through the bridge) holds
  everything the PC plays, the lobby included. Two of those feed each other. Every rule of §5 (one PC at a time,
  turning down for voices) follows from that, and none of them can be loosened while such a capture is in play.
- **What makes both possible:** a capture without the lobby in it. The browser gives one: `getDisplayMedia` with
  `audio: { restrictOwnAudio: true }` (Chrome 141+, Windows and macOS; from the Chrome documentation and the
  blink-dev "Intent to Ship", not tried on a PC). It leaves only the asking page out, so a video in another tab
  of the same browser is still in it.
- **The invariant to keep:** a page never plays a capture of all the friend's PC plays while it sends its own
  PC's sound. Both at once is allowed only when both claims say `clean` (`bothClean` in `web/src/audio/pcSound.ts`).
- **Not verified on real hardware:** that the track's `getSettings().restrictOwnAudio` reads `true` on Windows
  Chrome and that the lobby is then truly absent. If a player reports an echo with "Both PCs are heard at once"
  showing, look there first. Linux Chromium has no such capture, so `web/scripts/check-screen-sound.mjs` uses a
  stand-in graph.
- The picker never shows inside VR: the capture is started on the page before entering, and a reload ends it. From a
  screen's gizmo (`soundSwitch.ts`) it is asked for in VR too; Chrome then opens it on the PC's own screen (from
  Chromium's source, 2027-01-02, not tried in a headset).
- The owner's wish that is still open: hearing their **own** PC from the screen in the room. That needs the PC
  not to play its sound itself, which was tried (`mute_host_audio`) and removed on 2026-12-31 after it left a
  player with no sound.
