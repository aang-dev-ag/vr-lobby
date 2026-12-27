# Redneck Golf (ladder toss), added 2026-12-27

Code: `web/src/golf/` (`bolaSim.ts` physics, `rules.ts` score, `golfCourse.ts` Three.js and input);
wiring in `web/src/main.ts`; wire messages `golf_*` and `room_tool: redneck_golf` in `protocol/README.md`.

## Not checked on a headset (emulator and headless only)

- Throwing: the line is 3.0 m from the ladder and the racks 3.25 m. The hand's release speed is
  measured over 70 ms and multiplied by `THROW_BOOST` (1.25), capped at 9 m/s. These are guesses;
  if real throws fall short or fly over, tune `THROW_BOOST`, `TOSS_LINE_Z` and `RACK_Z` at the top
  of `golfCourse.ts` first. In the IWER emulator a 4.6 m/s swing at 38° flew about 3 m past the ladder.
- A grabbed ball sits 6 cm ahead of the wrist or controller grip (`setHand`), the same for both.

## Things that are easy to break

- Both players must get the same flight: `bolaSim.ts` uses fixed 1/600 s steps and only
  `+ - * /` and `Math.sqrt`. Do not add `Math.sin`/`cos`/`pow`, frame-time-dependent steps or
  randomness there. The thrower quantises to the wire integers *before* simulating (`launch`).
- Changing any constant in `bolaSim.ts` changes flights; players on different builds then disagree
  for a moment and the thrower's `golf_result` wins (the bola jumps to a tidy pose). Live updates
  make mixed builds short-lived, so this is acceptable, not a protocol break.
- A rope only stays on a rung because of the grip in `stepBola` (`RUNG_SLIDE`, applied to the
  position as well as the velocity) and `WRAP_DAMPING_PER_SEC`. Without them fewer than 5% of
  throws that reach a rung stay on it (measured in the unit-test harness); with them 30–70%.
- Landed bolas are frozen: a later throw cannot knock one off. Deliberate, to keep the two
  players' pictures the same.
- The host sends `golf_state` once per connection (`golfSynced`). Sending it again while a guest's
  `golf_result` is on its way would undo that throw for the guest only.

## Testing

- Flatscreen: `window.__vrLobbyDiag().golf` (state, bola modes), `.golfCourse.grabPosition(seat, i)`
  with `.roomToClientXY(pos)` gives where to click. Face the course by dragging until
  `xrRigPose.yawRad` is about π, then walk ~0.7 m (W) so the racks are in view.
- Headless Chromium needs `--autoplay-policy=no-user-gesture-required` or a `?transport=local`
  session never starts (the page waits for audio).
