# Project state (2026-12-27)

- There is **no native Steam Frame renderer yet**. `frame/` holds only `crates/capture` (Steam UI capture
  and H.264 encode). `vr-lobby-xr` and `vr-lobby-daemon` are Milestone 2.
- On a Frame, the lobby is therefore drawn by the `web/` client: either on a PC and streamed, or by the
  headset's own Chromium 157+ (WebXR). The native app stays the production target.
- Web changes made after commit `8e27342` have not been re-checked on a real headset. NOTES.md says so
  per entry; keep that up.
- Pushing to `main` deploys `web/` to GitHub Pages at once.
- Room tools so far: the game table (on by default) and Redneck Golf (off by default), both switched from the wrist menu.
