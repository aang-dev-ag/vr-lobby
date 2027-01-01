# The fireworks show (2027-01-01)

Player's request on New Year's Eve: a show of 7 to 10 minutes that gets better towards the finale, for both players.

- `web/src/scene/fireworks/`: `program.ts` is the show (what is fired when, from a seed, so both pages make the same
  one; `ACTS` are its parts), `shells.ts` the effects, `sparks.ts` the one set of points that draws every spark,
  `sound.ts` its sound (made from noise, nothing downloaded), `door.ts` what the page holds (the rest is a lazy chunk).
- A spark is written once, when fired; the vertex shader works out where it is. So the page does nothing per spark
  and frame, and the whole show is one draw call without a texture. Nothing of it exists while no show runs.
- It is farther away than the camera's far plane (80 m): the shader puts every spark at the far end of the depth
  range, so the room covers it and the sky does not (`LAYERS.skyShow`).
- Started and ended in All settings, Room, Look (`room.fireworks`), for both: control message `fireworks`
  (`protocol/README.md`), which a build without it drops.
- Seen in headless Chromium with software rendering only (flat page, 2027-01-01). **Not seen on a headset**: the
  frame rate during the finale, the size of sparks per eye, and the sound's direction are unmeasured there.
- The listener of the audio context follows the head only while a friend's voice or another placed sound needs it
  (`setExternalListenerNeed`), so alone in the room the booms come from where the head last was.
- The show is seen best against `void` (Night Void, the darkest sky, and never baked). Every page shows it when the
  show starts, each for itself (no message), and it stays afterwards. Player's request, 2026-12-31: the room also
  turns to it by itself at 23:51:40 in Chicago that night (`NIGHT_SKY_AT_MS` in `door.ts`), a one-time moment that can
  be taken out after it.
