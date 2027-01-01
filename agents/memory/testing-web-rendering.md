# Testing web rendering without a headset

- Build and serve: `pnpm build && pnpm preview` in `web/` (port 4173), then drive headless Chromium with
  Playwright using `--use-angle=swiftshader --enable-unsafe-swiftshader`.
- VR: inject the `iwer` npm package's `build/iwer.min.js` before load and call
  `new IWER.XRDevice(IWER.metaQuest3).installRuntime()`. Start Chromium with
  `--disable-blink-features=WebXR`, or its own WebXR wins and rejects the session.
- VR without `iwer`: `web/scripts/fake-webxr.js` (about 50 lines, header says how to use it) replaces `navigator.xr` with a session
  that runs on the page's own frames, with one view and two controllers whose poses and triggers a script sets on `window.__xr`.
  Used on 2026-12-27 in headless Chromium for the wrist menu, rays and the agent's panel. `__xr.hands(true)` turns the controllers into
  tracked hands with a skeleton, `__xr.pinch(side, on)` pinches. No stereo, no layers.
- To see text as small as a Frame draws it: `?gfx=frame`, a 1728 x 1728 viewport and `__xr.fovY = 110 * Math.PI / 180` (the angle is an assumption,
  not measured). The stub ignores the profile's eye width, so the viewport has to give it. It shows sharpness, not lenses or comfort.
- The helper that starts the bridge can be played by a WebSocket server on `localhost:47800` that sends `{t:'hello',version:7,bridge:true}` and answers
  `{t:'bridge',on:true}` with `{t:'bridge',on:true,ok:true,running:true,started:true,url,token}`; set `vr-lobby.helperOptIn` to `1` in localStorage first.
- A live update can be tried without a second build: route `/` so that the entry script's address in the HTML gets `?v=2`, then call `applyUpdate()`.
- In a scripted VR run, wait for `xrFramesRendered` to move on a few frames after each aim or trigger, not for a fixed time:
  software rendering ran at 7 to 13 fps and timed waits lost presses (2026-12-29).
- Frames are slow in software rendering, and a Playwright click takes long (2.5 s seen on 2026-12-27). What has to happen within
  a few hundred milliseconds must be dispatched from a script in the page.
- `window.__vrLobbyDiag()` exposes state, including `graphics` and `render` (draw calls of the last frame).
- Compare `?gfx=full` with `?gfx=frame` screenshots after any change to a sky or a material.
- Software rendering times are only good for comparing two builds; they say nothing about headset fps.
- Two tabs, voice: `--use-fake-device-for-media-stream` gives beeps. `totalAudioEnergy` in the receiver's
  WebRTC stats stayed 0 (seen in headless Chromium, 2026-12-27); measure the received track with an
  `AnalyserNode` instead.
- `__vrLobbyDiag().applyUpdate()` resolves only once nothing is held or pressed, and the wrist menu is closed, so do not await it while
  the script itself holds something.
- Two connected pages without a second machine: `?transport=local&room=<id>&role=host` and `&role=guest` in one browser
  context (they find each other over a BroadcastChannel, so one origin). A bridge can be played with Playwright's
  `context.routeWebSocket` on the address in `#agent=…`; give each page
  its own port. A script did both until 2026-12-30 (`check-agent-puppets.mjs`, removed with the legacy bridge whose
  protocol it played), with IWER headsets (turn one with
  `__dev.quaternion.set`, press the talk button with `__dev.controllers.left.updateButtonValue('x-button', 1)`). Run on 2026-12-28
  with Playwright 1.66 and Chromium 1223 on Windows; `pnpm` there has to be 12 (`corepack pnpm@12.28.0`), as 9 refuses
  `pnpm-workspace.yaml`.
- `pnpm lint` on Windows reports `no-static-three-examples` for `modelLoader.ts` (the rule compares a path with `/`);
  it does not on CI's Linux. Seen 2026-12-28.
- `worldStore.test.ts`'s seeded test ("random changes on both sides") timed out once at 5 s in a full `pnpm test` on a
  busy Windows PC and passed alone and on the next full run (2026-12-28).
- Worktrees share preview port 4173, and another one's server may already hold it, serving its build. Start yours on its own port with `./node_modules/.bin/vite preview --port <n> --strictPort` and read its output (2026-12-29).
- Two pages in one context share `localStorage`, so a value "arriving" in the other proves nothing: rename the key per page in an
  init script. A guest joins only with `--use-fake-device-for-media-stream --use-fake-ui-for-media-stream
  --autoplay-policy=no-user-gesture-required`. With two pages in software rendering a VR frame can take half a second: wait for
  `xrFramesRendered` to advance, not for a time. Seen on macOS, 2026-12-29.
- A second page in the same context also pairs with the stand-in bridge (stored pairing) and then gets the ops, so
  windows "vanish" from the first page's view. Give the guest `page.routeWebSocket(…, (ws) => ws.close())`. Playwright's
  `route.fulfill` adds a CORS header by itself; to test a refusal, send one for another origin. Seen 2026-12-29.
- With `fake-webxr.js` the local-floor point `[0, 1.6, 0]` is put on the player's seat (seat 0: `[-0.62, 1.5, 1.95]`, turned -0.14 rad), so
  convert room positions before posing `__xr.head` or a controller at something in the room. Seen 2026-12-29.

## The virtual player (`pnpm check:vr`, 2027-01-01, emulator only)

`web/scripts/check-vr.mjs` plays through the room in `fake-webxr.js` after a build, in about two and a half minutes: the menu editor and its
dots, pinches, quick keys, the corner of Settings, portals (alone, and with a friend's page), and a reload. Name scenarios to run only those.
`web/scripts/vr/player.js` is the player: it finds things by the words painted on them, aims from a hand that trembles, and measures frames.
Add to `vr/scenarios.mjs` what a new thing in the room has to do.

- It marks each number: `same` (sizes, distances, what is hidden) holds everywhere; `estimate` rests on an assumed tremor and an assumed
  wrist; `here` is the computer's. In the cloud that is software rendering, good for comparing two builds only. `--gpu` opens a window
  on the computer's own card: run it on a player's PC for times that mean something there (written, not yet tried on one).
- It does not cover a conversation's window after a reload (that needs an agent), how anything feels, lenses, or the headset's own compositor.
- The grip is `__xr.grip(side, on)`: it sends the session's `squeezestart` and `squeezeend`. Gamepad button 1 does nothing.
- Found with it, not fixed: the game table takes the pointer up to 1.02 m from the floor (`DESK_BOUNDS`), which is empty air beside its
  console. A menu pulled off and left low over the table never shows its ring, so its options and the editor cannot be reached until it is moved.

## Windows in the room, and two players, without a headset

Seen in headless Chromium on 2026-12-29: a plain mouse click at a window's screen position presses its button, so a
whole flow against a real bridge (with `acp_mock_agent`) can be scripted. "Local 2-Tab Test" gives a real peer
connection. Both tabs share one browser identity: rename the IndexedDB database `vr-lobby-person` in the second tab
(an init script) or the personas take both for the same person, and set `vr-lobby.ai.on` to `0` there, or it takes the
bridge from the first.

## Whether the friend is in the room (2026-12-29, headless Chromium)

- A friend who closed their tab left `connectionState` at `connected` with the data channels already shut: ask
  `peer.linked`, not the connection state. Local signaling does not reconnect a friend who comes back.
- A screen of the friend's changes its height for a moment after it appears (its video has no size yet), so a scripted click
  computed at once lands elsewhere. Wait until the point found by `flatInput.flatHitTest` stays put. Seen 2026-12-29.
- Two players, mixed versions: `node scripts/check-two-peers.mjs --old <dir of an older build>` in `web/` joins two headless pages over
  `?transport=local` and requires that each sees the other's head and receives their voice, for every pairing of the two builds, and
  across an update in place and a guest's reload. On 2026-12-29 it passed for `c1027fc` against `f57657e`. A reloading host is not in it:
  only the lobby's real signaling brings that pair back together, the local one never did.
- `__vrLobbyDiag().world.actors.spawn(spec)` puts a puppet of this player's in the room without a bridge (`agent: true` for one that looks
  like an agent's body); `check-two-peers.mjs` uses it for a host with puppets. Real agents' bodies need a bridge: on 2026-12-29 a locally
  built legacy bridge (removed 2026-12-30) with the stand-in agent and three MCP clients gave a host four of them, and a guest (with one of its own from a
  second bridge, both pages in the emulated VR session of `fake-webxr.js`) joined and came back after a reload. Two pages of one browser
  profile share the stored pairing, so the second one takes the first one's bridge unless its storage is kept apart.
- Until 2026-12-29 the status "Friend connected via tailcat" meant the signalling stream only (`net/tailcatSignaling.ts`), not that the players were together:
  it now says "Your friend is joining…" there.
- Since 2026-12-29 the host lets nobody take the friend's place while their connection is alive (`net/newcomer.ts`: up, and a pose,
  voice packet or message within 3 s); whoever dials meanwhile waits and is let in when it is not. `__vrLobbyDiag().connection` has
  where a join stands and the connection log (`diag/joinWatch.ts`, `diag/connectionLog.ts`); the status says "Connected" only once
  something arrives from the friend's page. A transport that a build from before this handed over in a live update still replaces
  at once, until the page is reloaded.

- Two players with one real bridge, without the lobby: bundle a harness around `createPersonas` and `createBridgeLink`
  (as `web/scripts/check-minimal-bridge-e2e.mjs` does) into two pages of one context joined by a `BroadcastChannel`,
  give both the same `fingerprints()`, and prefix the guest's `localStorage` keys and IndexedDB names in an init script.
  Press window buttons by wrapping `personas.panel.show` and calling the elements' `press`. Used 2026-12-31 for sharing.
