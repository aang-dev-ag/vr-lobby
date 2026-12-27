# Testing web rendering without a headset

- Build and serve: `pnpm build && pnpm preview` in `web/` (port 4173), then drive headless Chromium with
  Playwright using `--use-angle=swiftshader --enable-unsafe-swiftshader`.
- VR: inject the `iwer` npm package's `build/iwer.min.js` before load and call
  `new IWER.XRDevice(IWER.metaQuest3).installRuntime()`. Start Chromium with
  `--disable-blink-features=WebXR`, or its own WebXR wins and rejects the session.
- `window.__vrLobbyDiag()` exposes state, including `graphics` and `render` (draw calls of the last frame).
- Compare `?gfx=full` with `?gfx=frame` screenshots after any change to a sky or a material.
- Software rendering times are only good for comparing two builds; they say nothing about headset fps.
