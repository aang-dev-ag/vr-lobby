# Common UI and OpenUI (`web/src/ui/`)

As of 2026-12-29. Catalog, rules, reasons and how to add a component:
[docs/UI-COMPONENTS.md](../../docs/UI-COMPONENTS.md). The user wants every agent, coding or in the room, to
use components and to build missing ones as components (2026-12-29).

- **A shared window is pressed by the friend everywhere** (bar, chips, footer, dialogs; 2026-12-30), so mark a button
  `ownerOnly` when it works on its owner's computer or shows keys and tokens, and for nothing else.
- Component arguments in an OpenUI library are positional: only append. A new enum value makes an older page drop
  the whole element, so sets that may grow are strings. (Probed in Node with `lang-core`.)
- `lang-core` evaluates a program with no size limit: a self-doubling string or tree, or nested `@Each`, freezes the
  page. `inspectProgram` sizes it first; keep every new way to evaluate behind `Program`.
- Only `ui/openui/` and `world/prototypes/sceneLibrary.ts` import `@openuidev` (dependency-cruiser), and only through
  `world/roomUiLang.ts` is it loaded, on demand. A static import from the entry chunk breaks the bundle budget
  (200 KiB gzipped; 182 KiB used).
- The game table is drawn but not part of world physics: an object spawned at `z` 0.85 to 1.55 under `y` 0.92 falls
  through it. Seen in the emulator.
- `marked` reads some documents of 12 000 characters for over a minute or overflows the stack (deep quotes and lists,
  many `*` and `_`); measured in Node 2026-12-29. `ui/markdown.ts` bounds nesting, lines and emphasis; use it, not
  `marked` directly.
- `Html` is an SVG `foreignObject` picture (2026-12-29, Chromium). A `data:` address keeps the canvas clean; a
  `blob:` one taints it and WebGL refuses it. Nothing in it ran or loaded in a test with a logging server.
- Painting it blocks the main thread and cannot be stopped: CSS blurs took 41 s and stacked box shadows 143 s in
  software rendering. `htmlClean.ts` takes shadows and filters out; 900 full-size layers still take about 7 s.
- A video in a window is a mesh over the canvas, not drawn on it (`ui/videoPlayer.ts`). A picture made from a
  window's canvas needs `UiWindow.drawVideos`, which leaves screens out. Agents' pictures of the room show screens
  and videos (the project owner's decision, 2026-12-29).
- Names, labels, signs, the shelf's screen, cartridge fronts, and `virtualScreen.ts` (waiting screen, hint strip, and resize corner; moved 2026-12-29) are `ui/tag.ts` and `ui/picture.ts`, leaving zero hand-drawn UI elements outside `src/ui/`. Every
  `Surface` shares one plane geometry; never dispose `surface.mesh.geometry` or walk over it in a `traverse` that does.
- To look at elements like these without a bridge or a second page: a temporary page under `web/` that imports the
  classes, served by `vite` (dev), with IWER injected. Seen in the emulator 2026-12-29.
- `UiWindow`'s look can be checked pixel by pixel against an earlier commit without the app: `git archive <rev>
  web/src` into a temp folder beside a copy of the new `src`, serve both with Vite, make the same window from each and
  compare the canvases of `picture()`. Used 2026-12-29: the move onto `flatPanel`/`frame`/`paint` changed no pixel.
- `web/`'s TypeScript `lib` has no `findLast` (below ES2023).
- The first download is more than the entry file: `check-bundle.mjs` measures `index-*.js` only, and a module it
  imports statically that lazy chunks also use lands in a chunk of its own, unmeasured. A static import of
  `ui/window.ts` from the entry added about 38 KiB gzipped (layout, `marked`, HTML, video) while the measured file
  stayed the same. Add up the entry's static imports to see it (2026-12-29).
- To see two builds side by side or press what has no script way in: `vite build --outDir <tmp>` with a temporary
  `Object.assign(window, {…})` in `main.ts`, the previous commit's from `git archive HEAD web tools`, and a stand-in
  bridge with IWER headsets (the script that set them up, `check-agent-puppets.mjs`, was removed on 2026-12-30). The conversation windows' sharing was checked so, both ways
  against the build before (2026-12-29).
- `UiWindow` compares nothing: its owner calls `setContent` only on a change. `agentUi/agentPanel.ts` compares the
  content as JSON, where a control's `press` counts as there or not; a plain `JSON.stringify` drops functions, and a
  button that had lost its `press` kept doing it (found by a test, 2026-12-29).
- A `UiWindow` button without a `key` answers only if the content was not set again between the trigger going down
  and up. An owner that calls `setContent` every frame therefore kills every button while hover still lights them
  (the approval question, 2026-12-29). Tests that mock `ui/windows.ts` cannot see this: press with a ray on real
  windows (`persona/approvalPress.test.ts`).
- `depthTest: false` also stops depth writes, so all drawn later paints over it, nearer or not (2026-12-29: a move
  handle behind a puppet's name covered the letters). For what shows through things but must not cover a nearer name,
  use `drawThrough` (`ui/layers.ts`) with an alpha test, and keep names on a layer after it.
- **HTML reflows when its window is pulled, it is never zoomed** (the owner, 2027-01-02). `UiWindow` decides by its
  content (`hasHtml`), so every window with an `Html` does. Only the one document at the top level gets the window's
  height (`giveRoom`); a document with fixed widths inside its body cannot follow. While it is pulled, one picture at a
  time is drawn for each document and the one before is shown cut, not squeezed. Seen in headless Chromium.
