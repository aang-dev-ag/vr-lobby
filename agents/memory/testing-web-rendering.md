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
- Two tabs joining by themselves (`?transport=local&room=…&role=…`): without `--autoplay-policy=no-user-gesture-required` the page stays
  "Idle", waiting for a click to resume its audio (2026-12-29). Local signaling does not reconnect a friend who comes back.
- A friend who closed their tab left `connectionState` at `connected` with the data channels already shut (headless Chromium, 2026-12-29):
  ask `peer.linked`, not the connection state, for whether they are still there.
