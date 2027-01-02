# Reusable components of the room

The rule is in [AGENTS.md](../AGENTS.md#guardrail-build-from-the-reusable-components): **use a component; where there
is none, build it as one and then use it.** This page says what there is, how one is added, and [why it is built this
way](#why-it-is-built-this-way).

## What there is

### Windows: anything to read, watch or press

Our features build them with the functions of [elements.ts](../web/src/ui/elements.ts); agents in the room write the
same ones in OpenUI Lang (`window_show`; [windowLibrary.ts](../web/src/ui/openui/windowLibrary.ts)).

| Component | For |
|---|---|
| `Window` | The frame: title, resize, close, scroll, the mark that it is shared |
| `Column`, `Row`, `Card`, `List`, `Divider`, `Spacer` | Layout |
| `Title`, `Text`, `Label`, `Badge`, `Value`, `Progress` | Text shown as it is, numbers, bars |
| `Item`, `Button`, `Toggle`, `Slider` | Pressing and setting |
| `Tile` | One choice of several that is known by how it looks: colours, a picture once there is one, and its name ([elements.ts](../web/src/ui/elements.ts)). The game's own code only |
| `Field` | Text the player types or dictates, with drag-to-select and inline `Clear`/`Done` controls ([field.ts](../web/src/ui/field.ts)); the page puts a real text field behind it ([persona/field.ts](../web/src/persona/field.ts)). The game's own code only |
| `Status` | What somebody or something is doing |
| `Flex` | A row or column that says where things stand: gaps, padding, alignment, spare room by `sizing.grow`, sizes of its own ([flex.ts](../web/src/ui/flex.ts)). A row with `wrap` goes on in further lines with what does not fit, as words do: give its children the `sizing.width` they need at the least, and `grow` to fill their line. The lobby's own code only |
| `Markdown` | A formatted document with clickable links ([markdown.ts](../web/src/ui/markdown.ts)) |
| `Html` | HTML and CSS as a still picture; no script, nothing loaded ([html.ts](../web/src/ui/html.ts)). Pulled by its corner, a window with it in gives the document the new width and height to lay itself out in, letters staying as they are ([htmlRoom.ts](../web/src/ui/htmlRoom.ts)) |
| `Video` | A screen by name (`my-screen`, `friend-screen`, `bridge:<id>`), or an `https` video the player presses to load ([video.ts](../web/src/ui/video.ts)) |
| `Transcript` | A conversation or a log, with optional Markdown rows and clickable links ([transcript.ts](../web/src/ui/transcript.ts)). The lobby's own code only |

A short thing in view that follows the head is a `HudPanel` ([hud.ts](../web/src/ui/hud.ts)): it draws the box, follows,
fades, and keeps clear of the others. Captions, the talk strip and short messages ([notices.ts](../web/src/ui/notices.ts))
are each one; a new one gets its place in `HUD_SLOTS`, never one of its own.

**Follow the head only for what is meant for that player wherever they are:** answers to their requests, approvals,
errors. What is about a thing in the room goes through `NearMessages`
([nearMessages.ts](../web/src/ui/nearMessages.ts)), by `roomUi.near(text, { things })`: it stands above the thing and
only a player near it sees it (2.5 m, until 3 m; or for a few seconds after they held it or pressed its button).

Something long that stands on the floor for both players to walk up to, scroll and move is a `StandingBoard`
([standingBoard.ts](../web/src/ui/standingBoard.ts)): give `show` the elements and any buttons of its own; it adds the
page number and Up, Down and Top. All boards are one size (`BOARD_M`). The What's new board and the features summary are
each one. For the lobby's own code.

A question only the player may answer is a window of a second `UiWindows` set with the `approval` frame
([personas](PERSONAS.md#3-approval)):
no agent's window op reaches it or can look like it. `web/src/persona/controller.ts` holds that set, and `web/src/persona/view/approval.ts` draws the question.


```ts
ui.Window('Build', [ui.Status('running', 'cargo test'), ui.Markdown(summary), ui.Button('Stop', stop)]);
```

### Labels, signs and pictures: on and over things

Used by the page's own code. A label of a world object is its entity's `label`, which agents set as before.

| Component | For |
|---|---|
| `Tag` ([tag.ts](../web/src/ui/tag.ts)) | Words or a glyph on a rounded face: a name, what a puppet says, an object's label, a round button, a key (the pause button beside a puppet's name is one, with the glyphs `pause` and `play`), print on a desk, a screen's hint strip and resize corner |
| `StatusScreen` ([picture.ts](../web/src/ui/picture.ts)) | A screen that says how something stands: title, text, a picture, a tone (including a shared screen waiting for video) |
| `Cover` ([picture.ts](../web/src/ui/picture.ts)) | The front of a box with a cover picture or a name, such as a game cartridge |

```ts
const name = new Tag({ size: 0.04, layer: LAYERS.nameplate }); // `size`: a letter's height in metres
name.show({ text: 'Builder', color: PALETTE.own }); // paints only when this changes
name.face(viewer);
```

### Dense panels: what draws itself on a `FlatPanel`

For a panel that cannot be a window, such as the wrist menu (and its copies pulled into the room). It decides where
each thing is and paints it with these; the lettering is `DENSE_TYPE` of [theme.ts](../web/src/ui/theme.ts). The lobby's
own code only.

| Painter | For |
|---|---|
| `paintButton` (`status`, `arrow`, `dim`), `paintTab` (`icon`, `edge`), `paintPanel` ([paint.ts](../web/src/ui/paint.ts)) | A thing to do, tabs and one-of-several choices, the background |
| `paintSwitchRow`, `paintStatusPill`, `paintTile`, `paintPicture` (all of a picture, fitted), `paintTitleStrip`, `paintLine` ([controls.ts](../web/src/ui/controls.ts)) | A card with a switch, a line with a coloured dot, a tile with a picture, a title to take hold of, headings and notes |
| `paintSliderRow`, and for an editor `paintHandle`, `paintOutline`, `paintDropMark` ([controls.ts](../web/src/ui/controls.ts)) | A card with a slider, what a thing is taken hold of by, the line round the chosen one, where a held one would go |
| `paintIcon` ([icons.ts](../web/src/ui/icons.ts)) | The signs on tabs |
| `paintValueRows`, `paintGraphs`, `paintFindings`, `paintEmpty` ([readout.ts](../web/src/ui/readout.ts)) | Numbers, lines over time, what is wrong |

A surface
given `hoverCanvasSize` has the GPU light what is pointed at (`light`), so that pointing never paints it again.
Everything is pressed on release over what was pressed; what is taken hold of (a gizmo, a panel being pulled off)
starts as the trigger goes down.

### Moving a thing, and its settings: the gizmo

A thing that can be moved uses **the gizmo** ([arranger.ts](../web/src/place/arranger.ts)) and declares its options
there; never draw a handle or bar of its own. There is one interface for it, `Movable`
([movable.ts](../web/src/ui/movable.ts)): where the thing is, how it is moved, who sees it (`sharing`) and what it
can be told (`options()`). A panel also gives `face()`: the grip anywhere on it then moves it as on the gizmo,
except where the grip has its own use (a screen whose mouse it right-clicks). The gizmo shows above a thing that is pointed at and says what can be done:

- **Grip** moves the thing. **Trigger** opens its menu ([optionsMenu.ts](../web/src/ui/optionsMenu.ts)): sharing
  first, then the thing's own `ThingOption`s (button, toggle, slider, note, and `menu` for a page of its own under
  this one).
- A bare hand and the mouse have one press for both: let go at once it opens the menu, dragged it moves.
- A thing with something to say wears a sign in place of the knob (`sign()`), and its gizmo can stand with nothing
  pointing at it. An agent's does both ([agentGizmo.ts](../web/src/agents/body/agentGizmo.ts)): it shows that the agent can
  be talked to or asks something, and a fingertip put into it opens its menu.

- **Whatever can make sound has a mute button and a volume slider in that menu** (`soundLevels.options(key)` of
  [audio/soundLevels.ts](../web/src/audio/soundLevels.ts), by the gizmo's key; `soundOptions` of
  [soundOptions.ts](../web/src/ui/soundOptions.ts) where the level lives elsewhere). It is only what this player hears,
  and `soundLevels.gain(key)` is what its sound is multiplied by. Today: world entities with a `sound`, screens of
  both players that are heard here, agents' puppets of both players, and windows with a video from an address. A new
  thing that sounds does the same. A thing that cannot be moved (`fixed`) has a gizmo for this alone.
- World entities that belong together have **one gizmo per set** ([sets.ts](../web/src/world/sets.ts): a tag
  `g-<name>`; else, for a prototype, per thing), and their parts and pieces have none. It moves them all as they lie
  ([movables.ts](../web/src/place/movables.ts), `groupMovable`). A set with no scenery, such as a lone ball, has none:
  hands and physics move it, unless it makes sound. Never give the single entities of a set a gizmo. Whatever makes several things that are one
  (an example, a game, a feature, an agent) tags them so.
- A window of the lobby's: `windowMovable(window, …)`, and hand it to the gizmo in `own` of
  [room.ts](../web/src/place/room.ts) (`main.ts` collects them).
- `sharing: 'both'` for what both see by nature: its place is recorded and told to the other player, and the menu shows
  it as shared and locked. `'seen'` is shown the same, for what tells the other player its place itself (a puppet).
  Otherwise it is its player's own: its place is told to nobody, and only the player's own
  press in the menu calls `set`.
- What is shared says so without the menu: a window in its title bar, a screen above it.
- **Shared means the friend can use it** ([panelGuest.ts](../web/src/screen/panelGuest.ts)): they press whatever the
  window has (all but the grip), scroll, and type or talk into a `Field`, all on the owner's page. Mark with
  `ownerOnly(element)` only what works on the owner's computer or shows keys and tokens
  ([guest.ts](../web/src/ui/guest.ts)). A desktop screen and a page pulled off the wrist menu stay view only; the
  agent's panel pulled off its place is pressed like a window. What a press sends to an agent says whose it was
  (`actingPlayer()`); where that happens later, carry it along.
- A wrist panel that is pulled off is carried on by its gizmo (`pull`, `carry`).

#### What the lobby's own windows can have besides

Fields of the content (`UiContent` in [elements.ts](../web/src/ui/elements.ts)), which agents do not write:

| Field | For |
|---|---|
| `subtitle` | A second line in the bar |
| `header` | Elements that stay between the chips and the content: a status line, or a field that is always at hand (the config menu's search). They can be pressed |
| `noClose`, `dialogTone` | The close button keeps its room and is not there; the colour round the question |
| `tag`, `hint` | Words at the right of the bar; `hint` shows while the background is pointed at |
| `bar`, `chips` | Small buttons in the bar, or in a row under it (`{ id, label, on, tone, hint, press, style, edged, gone, right, newRow, overDialog }`); one without `press` shows as not to be pressed |
| `footer` | Elements that stay under the scrolled content |
| `dialog` | A question over the content; until it goes, only it and the bar answer |
| `edge` | `selected`, or `other` for another player's |

Options of a `UiWindow` ([window.ts](../web/src/ui/window.ts)):

| Option | For |
|---|---|
| `onClose` | Has a close button; without it there is none |
| `sharing` | The caller says whether it is shared (the window then has no picture to mirror); without it `share(on)` does |
| `resizable` | `'scale'` (all gets larger), `'reflow'` (more room for the content, its letters the size they are; chips that no longer fit side by side take a further row), or `false`. Content for a window that reflows is built of rows that `wrap`, so that it finds its places at every width by itself. A window with `Html` in it always reflows |
| `widthPx`, `viewPx`, `fixedHeight`, `limits`, `metresPerPx` | Its size |
| `canvas`, `pressable` | The canvas to paint on, for a page that shows it flat; asked as a press begins, false for a question that has only just come up |
| `stickToEnd`, `dragScroll` | A transcript; content that is also scrolled by pulling it |
| `onSelect`, `onScroll`, `onResize`, `onLink` | It was pressed where no control is, scrolled, pulled to another size, or a link was pressed |

Where it stands: `placeAt`, `openIn` (in front of the player, where nothing else is), `setPose`, `follow` (above a
thing, following its horizontal facing by default; pass `billboard: true` to turn toward the viewer every frame), `standAt` (on two posts on the floor). `'tilt'` in place of `true` also leans it down to the viewer, for one that hangs over the eyes. One that is shared and turns does so to the friend too (`turns`, [share.ts](../web/src/ui/share.ts)). `setBillboard` toggles billboarding on an open window.

#### The parts under a window

For what draws its own content. All colours and fonts come from [theme.ts](../web/src/ui/theme.ts), the draw order from
[layers.ts](../web/src/ui/layers.ts).

| Module | Holds |
|---|---|
| [flatPanel.ts](../web/src/ui/flatPanel.ts) | The one pointer behaviour: hit testing in canvas pixels, hover, press, fire on release over the same thing, grips for what is held, carrying. `pointAt` takes a mouse on the page |
| [paint.ts](../web/src/ui/paint.ts) | The one set of control painters: button, chip, tab, switch, slider, progress, scrollbar, close, grip, panel background |
| [frame.ts](../web/src/ui/frame.ts) | Where a window's bar, buttons, content, footer and grip are, and how the bar looks |
| [stand.ts](../web/src/ui/stand.ts) | The posts and back of what stands on the floor |
| [scenePanel.ts](../web/src/ui/scenePanel.ts) | What the scene asks of anything pressed with a ray |

#### A window of a feature's own

The conversation windows are the example: [chatWindowImpl.ts](../web/src/agents/chat/chatWindowImpl.ts) puts a `Transcript`
in a `UiWindow` with `chips`, `edge`, `subtitle` and `sharing`, and [chatWindow.ts](../web/src/agents/chat/chatWindow.ts)
holds which are open. **The window library is too large for the page's first download**: what is there from the start
imports only types from it and fetches the rest with `import()`, as `chatWindow.ts` and
[roomUi.ts](../web/src/world/roomUi.ts) do. `pnpm check:bundle` measures the entry file only and would not notice a
chunk that the entry pulls in with it.

#### Moving a hand-drawn panel onto these

1. Make it a `UiWindow` and turn what it draws into elements. Keep the class's outside (its methods and callbacks)
   and put a window inside it, so that the callers and tests stay.
2. Call `setContent` only when something it shows changed: every call paints and uploads again. A press on content is
   dropped by it; a press on a `bar` or `chips` button survives, found by its `id`.
3. Call `update(head)` once a frame. It is a `ScenePanel` already; several go behind one
   [PanelStack](../web/src/scene/panelStack.ts).
4. Where an element cannot do what was drawn by hand, add an argument to the element, or a new element, in `ui/`.
   Arguments of the agents' language are only appended.
   A control whose press has to survive a change of the content gets a `key`, the same while it is the same control;
   put into the key whatever must make an earlier press void (a revision, the question that is up).
5. Where it cannot be a window (a menu on the wrist), extend `FlatPanel` and paint with `paint.ts`.
6. Delete the old drawing ([reuse.test.ts](../web/src/ui/reuse.test.ts) fails on new hand drawing), and compare it
   before and after in the [emulator](../agents/memory/testing-web-rendering.md).

Moved this way, to read as examples: the conversation windows ([chatWindowImpl.ts](../web/src/agents/chat/chatWindowImpl.ts)),
the agent's panel ([panelContent.ts](../web/src/agentUi/panelContent.ts)), the standing boards
([standingBoard.ts](../web/src/ui/standingBoard.ts)) and the wrist menu ([wristMenu.ts](../web/src/xr/wristMenu.ts)).

### Objects: things in the room

Ordinary world entities with sizes and weights that work: [builders.ts](../web/src/world/prototypes/builders.ts), and for
agents `world_build` ([sceneLibrary.ts](../web/src/world/prototypes/sceneLibrary.ts)): `Table`, `Ball`, `Block`, `Tower`,
`Dominoes`, `Pins`, `Lamp`, `Sign`, `Photo` (a picture in a frame), `Portal` (a ring the players step through into another room,
[ROOMS.md](ROOMS.md)), and `AudioZone` (a translucent region with a floor marker that changes what a player standing inside
hears — gain including full mute and an audio profile such as `muffled`, `reverb`, `cathedral`, `underwater`, `echo`,
`radio`, `bright`, or shorthands `quiet`/`mute` — with optional `muteMic` for outgoing mic isolation and gizmo controls for volume, profile, mic muting and local bypass).

### Not components yet

Every UI element in the room is now built from `src/ui/` — shared screens ([virtualScreen.ts](../web/src/screen/virtualScreen.ts))
use `StatusScreen` for their waiting state and `Tag` for their hint strip, shared mark, and resize corner.
[reuse.test.ts](../web/src/ui/reuse.test.ts) enforces that only world backdrops and scene capture draw canvases outside `ui/`.

The agent panel (`panel_*`) has its own set of nodes, run by the page ([agent-ui.md](../protocol/agent-ui.md)). The page shows
them with the elements above ([panelContent.ts](../web/src/agentUi/panelContent.ts)), in a window like any other.

## Adding a component

First check that no component does it with another argument. An argument added to one that exists is better than a
second component that is nearly the same.

**A window component**

1. The element and its builder in [elements.ts](../web/src/ui/elements.ts).
2. Where it goes and what answers to the pointer: a case in [layout.ts](../web/src/ui/layout.ts). One of any size gets
   a module of its own that takes a `Pass` ([ops.ts](../web/src/ui/ops.ts)); it may add to [draw.ts](../web/src/ui/draw.ts)
   a new kind of thing to draw.
3. For agents: a `define` in [windowLibrary.ts](../web/src/ui/openui/windowLibrary.ts) and a case in
   [toContent.ts](../web/src/ui/openui/toContent.ts), which checks and bounds every value: it is an agent's.
4. A test, a row above, and a look at it in the [emulator](../agents/memory/testing-web-rendering.md) or a headset.

**An object**: a function in `builders.ts` that returns entity specs, `at` being the point it stands on; a `define` and a
case in `sceneLibrary.ts`; a test.

## Rules of the library

- **The host owns the frame and the place.** An agent picks content and may hint at a place (in front, to a side, on an
  object). The player moves, resizes and closes. Permission questions and host controls cannot be written or imitated by
  an agent.
- **Arguments are by position, so only append them**, and never rename, reorder or remove a component: an agent's
  program and a page one version back have to go on working. A set that may grow (such as what a `Status` is doing) is a
  string with a generic fallback, not an enum: an older page drops the whole element over an enum value it does not know.
- **Data only, never anything that runs**, and nothing fetched without the player pressing for it. Text is drawn, not
  interpreted. `Html` is cleaned and then loaded as an SVG picture, which the browser gives no script and no network; it
  is never put into the page's document.
- **Our own limits** on elements, depth, text and update rate; OpenUI sets none. A program can grow without bound when
  it is evaluated, so the page sizes it first ([program.ts](../web/src/ui/openui/program.ts)).
- **Wrapped.** Features import `ui/`, never `lang-core`, so that the language or the renderer can be replaced.
- **Agents name screens, they do not supply them**, under the same sharing and screenshot rules as everywhere.
- 3D objects stay world entities ([world.md](../protocol/world.md)), which have physics, owners and sync. A UI element
  can be attached to one.

## Look and place

**Text size** is a letter's height per distance, in dmm (millimetres per metre): **never below 20, status and labels 24,
running text 24 to 28.** [Android XR](https://developer.android.com/design/ui/xr/guides/visual-design) asks for about 12
at the least; [a study on Quest and Go](https://arxiv.org/abs/2004.01545) found people chose 16 to 18 for longer text and
27 to 32 for a few words, with contrast of 7:1 or more. The Index has fewer pixels, hence the higher floor. Not yet
settled with a test card in a headset.

**Status** is one vocabulary with a drawn icon, a word and a tone: listening, transcribing, typing, thinking, reading,
searching, editing, running, fetching, speaking, needs you, done, problem, connecting, muted.

**Place.** About the player (mic, words, connection): in view, low, following loosely, 33° below eye level. About a
thing: on or above it. Out of view and needing the player: a short notice in view. A
[study of 24 players](https://www.medien.ifi.lmu.de/pubdb/publications/pub/rzayev2019notificationin/rzayev2019notificationin.pdf)
found notices fixed to the view the most noticed and most intrusive, and notices on a wall the most missed. Few windows
open by themselves.

## How agents and rule sets use it

- `help_read` ("windows") returns instructions generated from the library of the running page, so they always match.
  `window_show`, `window_patch` and `window_close` carry the program as text; the page draws it and returns what it
  dropped and why, so that the agent can correct itself.
- A press on an `@ToAssistant` button becomes a request to the agent. `EventButton("Reset", "reset")`, with optional data
  such as `{span: $span}`, works without the agent: it emits that event, under a name of the agent's own, to the rule sets
  loaded on the player's page. Use it where a rule can do the job; `@ToAssistant` is for what takes thought.
- A rule script opens windows of its own with `world.window.show(id, code, { on })`, in the same language. They close
  with the set, so a saved game has its windows wherever it is started, without an agent.
- A shared window goes to the friend as video, one more screen over the channel screens use, and the friend presses it on
  that picture ([share.ts](../web/src/ui/share.ts), [mirror.ts](../web/src/ui/mirror.ts)).

## Why it is built this way

Decided 2026-12-29 (`IDEA-22`), after every element had been drawing itself: ten files held 84 colour literals, and a
player in VR missed most status messages.

- **[OpenUI](https://github.com/thesysdev/openui) as the language**: a library with schemas, the agent's instructions
  generated from it, a compact text that can be patched, and a core without React or DOM. Tried in Node: a cut-off
  program still gives a valid tree, and an older library drops or ignores what it does not know and says so.
  [A2UI](https://github.com/a2ui-project/a2ui) was more protocol than one page needs and wordier for agents; growing our
  own JSON meant designing streaming and patching ourselves. OpenUI is young, so its version is pinned.
- **Our own Canvas 2D renderer**: it shows any script through system fonts and adds nothing.
  [`@pmndrs/uikit`](https://github.com/pmndrs/uikit) has only Latin letters in its default font, and HTML-in-Canvas needs
  a newer Chrome than our floor. Both can be looked at again behind the same library.
- **The agent's panel keeps its JSON** ([agent-ui.md](../protocol/agent-ui.md)), drawn with the same elements.
- The language and the windows are fetched only when first needed.

Not built: menus and lists as elements, images in windows, a preview page with every component. Not seen in a headset
when it was written: text sizes, and how notices feel.
