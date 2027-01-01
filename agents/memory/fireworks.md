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
  show starts, each for itself (no message), and it stays afterwards.
- Player's requests, 2026-12-31: the show starts by itself at 23:51:40 in Chicago that night (`NEW_YEAR_SHOW_AT_MS`
  in `door.ts`; a page opened during it joins in), and the last 30 seconds to midnight are counted down in a caption
  by the computer's clock (`countdownText`), not by the show. Both are for that one night and can be taken out after it.
- Switching the show on while it runs does nothing (a second press, an agent's timer): off and on again restarts it.
- 2026-12-31, later: the friend lives an hour ahead, so there are two shows and two countdowns that night, one for
  each midnight (`MIDNIGHTS_MS`, fixed moments in UTC).
- 2026-12-31, after the first show (nine minutes, seed 2027): the players found it good but its sound muted and far
  away, and missed whistling, spinning rockets. The show is now a second one (`program.ts`, five minutes, "2027" at
  280 s, so it starts by itself at 23:55:20 in Chicago): screamers that corkscrew up (`spinner`), wheels of fire
  (`wheel`), spiders, dahlias, confetti, fish, horsetails and smileys. The first programme is in the git history.
- Sound since then: three layers per burst (crack, body, rumble) and a thump, whistles with a warble, the delay a
  third of the true one, and a limiter with a ceiling of 0.8 before the output. Measured in headless Chromium with an
  analyser after the limiter: peaks 0.60 to 0.76 (before: 0.04 to 0.31). Not heard on a headset.
- The show lights the room (`glow.ts`; the player asked for "global illumination"): the room's own two lights are
  dimmed to night and coloured by what is bursting, from where the show is, and given back when it ends. No light
  is added, so no shader is built anew. Seen on the floor in headless Chromium; not on a headset. The players' PCs
  have an RTX 3090 and an RTX 5070 Ti (said 2026-12-31).
