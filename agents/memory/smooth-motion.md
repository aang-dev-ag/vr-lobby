# Smooth motion of things in the room (2027-01-01)

The owner found the physics of a game stuttery and laggy. All of this was measured in `web/src/world/smoothness.test.ts`
(two pages in Node, 40 ms latency, 12 ms jitter, 72 and 90 frames a second), **not** on a headset or between two PCs. The measure is
the largest change of a thing's shown velocity from one frame to the next, for a ball at 5 to 7 m/s; gravity alone is 0.1.

| What | Before | After |
|---|---|---|
| The friend's page, a body in flight (each packet moved what was shown) | 1.4–1.8 m/s | < 0.2 |
| The friend's page, a throw leaving the hand (100 ms behind, made up in jumps) | 12–13 m/s | < 1 |
| The thrower's page with `simple`: the first frame out of the hand fell short | 1.2–4.5 m/s | < 0.2 |
| `setPose` of a script, its page, answers on time / often a frame late | 0.8 / 7.3 m/s | 0.15 / 0.35 |
| The same on the friend's page | 3.6 / 6.2 m/s | 0.35 |

- A script's very first late answer still shows, as one uneven frame: only from then on does the page know to wait.
- **Not the cause:** the engines' steps. A body in flight is even with all three, also with the variable step of `rapier`
  and `box3d`. Nor garbage: 30 moving bodies on two pages gave about 50 collections in 9000 frames, mostly well under 2 ms.
- **Time in a frame.** `performance.now()` read in a frame jitters by what the page did before. What moves per frame goes by
  `WorldRuntime.timeMs` (`frameClock.ts`), and so do the ticks of scripts.
- **The body and what is shown of it are two things.** `Tracked.pose` is the engine's and is what is sent; the store and the view
  get it with the `Easing` offset. Call `easing.settle` where a body stops being simulated, `clear` where it is teleported.
- `Easing.shift` takes up only small changes of speed: with larger ones, a body its owner holds up against gravity
  hung 10 cm too low on the other page.
- **`init()` of `rapier3d-compat` twice in one process makes two worlds share memory**, and bodies then move twice as fast. The page
  calls it once. A test that loads two copies of `rapierBackend.ts` (to try N against N-1) does not; use `simple` or `box3d` there.
- `main.ts` is at or near its line limit. The simple engine is in several files (`physics/simple*.ts`) since 2027-01-02.
- Unverified: real networks, a headset, and the saved game `rgolf` itself, which is not in the repository.
- `DrivePath` goes on by a part's speed while a script's answer is late, but never by the way from where the part waited: that
  way can be long and lasts 10 ms, and parts were shown up to 4 m off for a moment after a reload (fixed 2027-01-01, seen in
  `check-room-cycles.mjs` as a gate that "swings by" metres).
