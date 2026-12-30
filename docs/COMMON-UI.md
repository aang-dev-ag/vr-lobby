# Common UI in VR — research and plan (`IDEA-22`)

*Plan of 2026-12-29, with the first slice built the same day. Scope: every UI element drawn in the room, in `web/`;
`frame/` follows later ([AGENTS.md](../AGENTS.md)).*

## Status

Checked with unit tests and in headless Chromium with the IWER headset emulator and a stand-in bridge.
**Not yet seen in a headset.**

| Built | Where |
|---|---|
| Theme, text measuring and wrapping (also used by the agent panel now), element types with typed builders, layout, drawing | [web/src/ui/](../web/src/ui/elements.ts) |
| Windows: move, resize, close, scroll, stand above a thing; at most 8 | [window.ts](../web/src/ui/window.ts), [windows.ts](../web/src/ui/windows.ts) |
| What a window is made of, for every flat panel to use: one pointer behaviour, one frame, one set of control painters ([UI-COMPONENTS.md](UI-COMPONENTS.md)) | [flatPanel.ts](../web/src/ui/flatPanel.ts), [frame.ts](../web/src/ui/frame.ts), [paint.ts](../web/src/ui/paint.ts) |
| Showing an element to the friend: a **Private** / **Shared** switch in the menu of every window's gizmo. Windows of games and agents, web pages and the agent's panel are shared at first, others private; a shared one says so in its bar. The friend presses a shared window on the picture of it (`panel_input`), but for what is marked `ownerOnly`. What is shared goes as video, one more screen over the channel screens already use, so it works for anything drawn and needs no new protocol. Pulled wrist panels use the same copy | [share.ts](../web/src/ui/share.ts), [mirror.ts](../web/src/ui/mirror.ts) |
| Names, puppet speech and icons, object labels, the game table's plates, keys, screen and cartridge fronts, and shared screens' waiting screen, hint strip and resize corner | [tag.ts](../web/src/ui/tag.ts), [picture.ts](../web/src/ui/picture.ts) |
| Notices: status lines of the page are shown in VR | [notices.ts](../web/src/ui/notices.ts) |
| In view: captions, the talk strip and notices are one component that follows, fades and keeps them apart | [hud.ts](../web/src/ui/hud.ts) |
| Agents write windows in OpenUI Lang: `window_help`, `window_show`, `window_patch`, `window_close`, `window_list` | [ui/openui/](../web/src/ui/openui/windowLibrary.ts) |
| `Html` in a window: HTML, CSS and inline SVG drawn as an inert still picture | [html.ts](../web/src/ui/html.ts), [htmlClean.ts](../web/src/ui/htmlClean.ts) |
| Object prototypes, written the same way: `world_build` with a `Scene` library | [world/prototypes/](../web/src/world/prototypes/builders.ts) |
| Markdown in windows: `marked`'s lexer, our own drawing; links, images and HTML are text | [markdown.ts](../web/src/ui/markdown.ts) |
| `Video` in a window: shared and forwarded screens by name, `https` videos after a press | [video.ts](../web/src/ui/video.ts), [videoPlayer.ts](../web/src/ui/videoPlayer.ts) |
| The panel a player's agent writes: its nodes become the library's elements (`Flex` for its rows and columns), in a window; the protocol is unchanged | [panelContent.ts](../web/src/agentUi/panelContent.ts), [flex.ts](../web/src/ui/flex.ts) |

The wrist menu keeps its own layout on a `FlatPanel` and is painted by the library's controls. The conversation
windows, the agent's panel and the standing boards are windows of the library (fetched when first needed).

Not built: menus and lists as library elements;
images in windows (step 6); a preview page.

The language (`lang-core`, `zod`) and the windows are fetched only when first needed: the page's first chunk grew by
a few KiB, the two lazy chunks are about 11 and 66 KiB gzipped. `lang-core` is pinned at 1.4.0, as 1.4.3 was still
inside the workspace's minimum release age. An OpenUI program can grow without bound when evaluated (a string or tree
that doubles itself), so the page sizes a program before it runs it ([program.ts](../web/src/ui/openui/program.ts)).

## 1. Recommendation

- **One component library for every element**: windows, panels, menus, bubbles, status, notices, nameplates.
  Defined once, with a schema per component. Our features and players' agents build from the same parts.
- **Base it on [OpenUI](https://github.com/thesysdev/openui) itself**, not only on the idea: declare the library with
  `@openuidev/lang-core`, and let agents write **OpenUI Lang**.
- **Write our own VR renderer** for it, with Canvas 2D, grown from the one the agent panel already has.
- The library says **what** an element is. The lobby decides **where** it stands, draws its frame and keeps the
  player in control of it.

```text
our features ── typed builders ─────────┐
                                        ├──► element tree ──► layout ──► draw ──► surface in the room
agents ── OpenUI Lang ── lang-core ─────┘    (one library)    (web/src/ui/, placement, pointer, one look)
```

## 2. What binds this design

| From | Rule |
|---|---|
| `IDEA-22` | One standard framework of composable primitives that agents build with easily. Windows that are spawned and resized, with any 2D content in them; standard bubbles and status. Model: OpenUI. |
| [REQUIREMENTS.md](../REQUIREMENTS.md) §1, §4 | Calm and lightweight. At least 72 fps on the Frame; text legible there and on the Index; small footprint. |
| §3.4, §3.5 | Agents and peers send data, never code or markup to run. |
| [AGENTS.md](../AGENTS.md) | Every protocol keeps working with the version one back. |
| `IDEA-08`, `IDEA-04`, `IDEA-18` | A fault in an optional feature must not stop the core; less code in `main.ts`; use what exists before writing our own. |

`VISION.md` does not exist yet (`IDEA-09`). When it does, check this plan against it.

## 3. Where we are

Read from the code at `4b0cbca`.

| Element today | Code | Becomes |
|---|---|---|
| Conversation windows: title bar, buttons, resize, gizmo | [chatWindow.ts](../web/src/world/chatWindow.ts) | `Window` + `MessageList` |
| Agent panel: rows, text, buttons, toggles, sliders, progress | [agentUi/](../web/src/agentUi/panelContent.ts) (moved, 2026-12-29) | `Window` + the basic components |
| Wrist menu and its pages | [xr/menu/](../web/src/xr/menu/pages.ts) | `Menu`, `Tabs`, `List`, `Button` |
| Talk and dictation strip | [talkIndicator.ts](../web/src/world/talkIndicator.ts) | `Status` |
| Captions, puppet speech | [captionPanel.ts](../web/src/world/captionPanel.ts), [actorView.ts](../web/src/world/actorView.ts) | `Bubble` |
| Player and puppet names | [minimalBustRenderer.ts](../web/src/avatar/minimalBustRenderer.ts), [actorView.ts](../web/src/world/actorView.ts) | `Nameplate` |
| Screen placeholder and hint strip | [virtualScreen.ts](../web/src/screen/virtualScreen.ts) | `Screen`, `Banner` |
| Game shelf TV, cartridge and world labels | [gameDesk.ts](../web/src/games/gameDesk.ts), [worldView.ts](../web/src/world/worldView.ts) | `Card`, `Label` |
| Messages of `setStatus()` | [main.ts](../web/src/main.ts) | `Notice` |

- **Every element draws itself.** Ten files hold 84 different colour literals and three font stacks, and each has its
  own rounded box, placement and pointer handling.
- **A player in VR misses most status.** `setStatus()` has about 60 call sites and writes only to the HTML page.
- **A good start exists.** The agent panel already is a small version of this: a fixed set of node types as data,
  validated, laid out by a pure function, drawn with `fillText` only, with a frame only the host can draw
  ([agent-ui.md](../protocol/agent-ui.md)).

## 4. The basis: research and probes

### 4.1 Candidates

| Basis | For | Against |
|---|---|---|
| **OpenUI** (MIT; language 1.0, packages 1.4.3) | Library with schemas; the agent's instructions are generated from it; compact line-based language that streams and can be patched; core has no React or DOM; [conformance fixtures](https://github.com/thesysdev/openui/tree/main/spec) for other implementations | Young; arguments are positional; no Rust parser; we write the renderer |
| [A2UI](https://github.com/a2ui-project/a2ui) 1.0 (Apache-2.0) | Versioned catalogs, data binding, JSON | More protocol (surfaces, catalog negotiation) than one page needs; wordier for agents; its web package brings Lit |
| Grow [agent-ui](../protocol/agent-ui.md) JSON | Ours, validated in the bridge | We would design and document the language, streaming and patching ourselves |
| [UIKitML](https://developers.meta.com/horizon/documentation/iwsdk/concepts/spatial-ui/uikitml/) | Made for spatial UI | HTML-like markup tied to Meta's IWSDK toolkit; no component library for agents |

### 4.2 What was tried

`@openuidev/lang-core` 1.4.3 with `zod` 4, in Node, outside the repository.

| Question | Result |
|---|---|
| Does it work without React? | Yes. The parser gives a tree of `{ typeName, props }` with props by name |
| Do state and buttons work? | Yes, with `createRendererRuntime`: `@Set` changed `$state`, `@ToAssistant` reached the host as an event |
| Streaming and patching | A cut-off program still gave a valid tree; `mergeStatements` replaced and deleted elements by name |
| Text beyond ASCII | Accents and emoji pass through |
| Older library meets a new component | Dropped, reported, the rest renders |
| Older library meets a new argument | Ignored, reported, the element renders |
| Older library meets a new enum value | **The whole element is dropped** |
| Size | About 52 KiB gzipped for the parser, `zod` and a small library. Our app chunk is 185 KiB. Can be loaded on demand |
| Telemetry | Install-time telemetry is a `postinstall` script, which our `allowBuilds: {}` blocks. Runtime telemetry is off unless an environment variable turns it on; a browser has none. The code is still in the bundle |

Not tried: anything in a browser or headset, and drawing the tree.

## 5. Design

### 5.1 The library

`web/src/ui/`, a leaf that imports `three`, `zod` and `lang-core` and no feature:

| Group | Components |
|---|---|
| Frames | `Window` (title bar, resize, close), `Menu`, `Drawer` |
| Layout | `Column`, `Row`, `Card`, `Divider`, `Spacer`, `List`, `ListItem` |
| Content | `Title`, `Text`, `Label`, `Value`, `Badge`, `Progress`, `Markdown`, `Image`, `Screen`, `MessageList` |
| Controls | `Button`, `Toggle`, `Slider` |
| About a thing | `Status`, `Bubble` (speech, thought), `Nameplate`, `Notice`, `Banner` |

Behind it: `theme` (colours by meaning, type scale, spacing), `layout` and `draw` (generalised from `agentUi/`),
`surface` (canvas, texture, plane; redraw only on change), `place`, pointer input (today's
[PanelStack](../web/src/scene/panelStack.ts)) and a preview page showing every component.

The same window from both sides:

```text
# what an agent writes
root  = Window("Build", [state, log, stop])
state = Status("running", "cargo test")
log   = Text("212 of 215 passed")
stop  = Button("Stop", @ToAssistant("stop the tests"))
```

```ts
// what a feature writes
ui.show('build', Window('Build', [Status('running', 'cargo test'), Text(summary), Button('Stop', stop)]));
```

`EventButton("Reset", "reset")`, with optional data such as `{span: $span}`, works the room without the agent: it
emits that event, under a name of the agent's own, to the rule sets loaded on the player's page. Use it where a rule can
do the job; `@ToAssistant` is for what takes thought.

A rule script opens windows of its own with `world.window.show(id, code, { on })`, in the same language. They close with
the set, so a saved game has its windows wherever it is started, without an agent.

### 5.2 Rules of the library

- **The host owns the frame and the place.** An agent picks content and may hint at a place (in front, to a side,
  on an object). The player moves, resizes and closes. Permission questions and host controls cannot be written or
  imitated by an agent, as on the agent panel today.
- **Agents name content, they do not supply it.** `Screen` names a source the lobby has, under today's sharing and
  screenshot rules.
- **Text is drawn, never interpreted.** No script, no URL opening, no `Query` or `Mutation` tools at first. The one
  exception to plain text in HTML's direction is `Html`: it is cleaned and then loaded as an SVG picture, which the
  browser gives no script and no network; it is never put in the page's document.
  Our own limits on elements, depth, text and update rate, starting from [agent-ui.md §6](../protocol/agent-ui.md);
  OpenUI sets none.
- **The library has a version number.** Arguments are only ever appended, never reordered or removed. A set that may
  grow (such as status activities) is a string with a generic fallback, not an enum. A sharer sends a peer only what
  the peer's version knows.
- **Wrapped.** Features import our `ui/`, never `lang-core`, so the basis or the renderer can be replaced.

### 5.3 How an agent gets it

As the world tools work today: the bridge passes an operation to the player's page, and the page checks it.

1. `window_help` returns the instructions generated from the library **of the running page**, so they always match.
2. `window_show`, `window_patch`, `window_close` carry OpenUI Lang as text (`ui_*` was taken by the hosted agent's
   panel). The page parses it, draws it, and returns what it dropped and why, so the agent can correct itself.
3. A press on an `@ToAssistant` button becomes a request to the agent, under the limits of today's panel `prompt`
   action.

The bridge needs the new tools but no parser. A page from before answers `unknown_op` and says it may need a reload.

**The agent panel** keeps its JSON for now: its timers and actions run in the bridge, which validates in Rust, and
there is no Rust OpenUI parser. It moves to the common renderer first. Whether its format gives way to OpenUI Lang is
decided later (port the parser against the fixtures, or move the actions to the page).

### 5.4 Look, status and place

**Text size**, as font size per distance in dmm (millimetres per metre). Calculated from the code, not measured: talk
strip 17, puppet speech about 17, player names about 14, agent panel 20, conversation windows 23, captions 30.
[Android XR](https://developer.android.com/design/ui/xr/guides/visual-design) asks for at least 14 dp (about 12 dmm);
[a study on Quest and Go](https://arxiv.org/abs/2004.01545) found people chose 16–18 for longer text, 27–32 for a few
words, and contrast of 7:1 or more. The Index has fewer pixels, so start at: **never below 20, status and labels 24,
running text 24–28**, and settle it with a test card in a headset.

**Status** is one vocabulary with a drawn icon, a word and a tone: listening, transcribing, typing into something,
thinking, reading, searching, editing, running, fetching (the
[tool kinds of ACP](https://agentclientprotocol.com/protocol/tool-calls)), speaking, needs you, done, problem,
connecting, muted.

**Place.** About me (mic, words, connection): in view, low, following loosely, at the strip's tuned 33° below eye
level. About a thing: on or above it. Out of view and needing me: a short notice in view. A
[study of 24 players](https://www.medien.ifi.lmu.de/pubdb/publications/pub/rzayev2019notificationin/rzayev2019notificationin.pdf)
found notices fixed to the view the most noticed and most intrusive, and notices on a wall the most missed.

### 5.5 What the library is not

3D objects stay world entities ([world.md](../protocol/world.md)): they already are declared as data, with physics,
ownership and sync. A UI element can be attached to one.

### 5.6 Drawing

Canvas 2D: it is what the lobby does, shows any script through system fonts, and adds nothing.
[`@pmndrs/uikit`](https://github.com/pmndrs/uikit) (MIT) is the strongest three.js UI library, but its
[default font](https://pmndrs.github.io/uikit/docs/tutorials/custom-fonts) holds only Latin letters, digits and
punctuation. HTML-in-Canvas ([Chrome 157](https://www.gabs.app/blog/html-in-canvas-chrome-157); `HTMLTexture` in our
three.js) is above our Chrome 147 floor and unverified in WebXR. Both can be looked at again behind the same library,
for rich content.

## 6. Steps

Each is its own change with tests, checked in the IWER emulator
([testing notes](../agents/memory/testing-web-rendering.md)) and then in a headset.

1. **Prove it in VR.** A few components, one window written in OpenUI Lang, drawn in the room, moved, resized and
   closed; the text test card. If this fails, keep the library design and drop the language.
2. **Library and renderer.** `web/src/ui/` as in §5.1, the preview page, and a `ui-is-leaf` rule for
   dependency-cruiser.
3. **Move every element**, deleting the old drawing code each time: status and notices (players in VR finally see
   problems); bubbles and names; windows (conversations, agent panel); wrist menu; shelf and screen texts.
4. **Agents build UI**: the tools of §5.3 in the bridge and the page.
5. **Share with the friend**: done as video (the status table above). Sending the source text instead, so that the
   friend's page draws and presses it itself, stays open for later.
6. **Rich content** in windows: Markdown (`IDEA-23`), images, screens; probe HTML.

Later: the agent panel's format, and `frame/`.

## 7. Risks

- **Scale.** This touches most of the drawing code. Move one element at a time and keep each step usable.
- **A young dependency.** Pin the version and keep it behind `ui/`.
- **Positional arguments** make a careless change to a component break older peers. Test each library version
  against the one before.
- **Too much in view** spoils the calm room. Few windows open by themselves; notices are short.
- **Canvas upload cost** on the Frame's browser. Animate meshes, not canvases, and measure with `?gfx=frame`.
- **Private text** in bubbles and shared windows (`IDEA-26`).

## 8. Questions to settle

| # | Question | Suggested answer |
|---|---|---|
| 1 | OpenUI itself, or only its idea with our own format? | OpenUI itself (built this way) |
| 2 | Should agents make 3D objects through this library too? | Objects stay world entities. A second, small library (`Scene`) writes ready-made ones in the same language (built) |
| 3 | Is the flat web page in scope? | Not yet: room UI first; the page shares the colours |
| 4 | Agent panel: keep its JSON for now? | Yes |
| 5 | What is "typing status": your words typed into a computer, an agent writing, or your friend typing? | All three; the friend's last, as it needs a new message |
| 6 | Does the friend get an agent's full thoughts? (That they see bubbles is decided in `IDEA-26`.) | Activity and tool name by default, full text by the owner's choice |
