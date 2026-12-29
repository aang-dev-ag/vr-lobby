# Reusable components of the room

The rule is in [AGENTS.md](../AGENTS.md#guardrail-build-from-the-reusable-components): **use a component; where there
is none, build it as one and then use it.** This page says what there is and how one is added. Why it is built this
way: [COMMON-UI.md](COMMON-UI.md).

## What there is

### Windows: anything to read, watch or press

Our features build them with the functions of [elements.ts](../web/src/ui/elements.ts); agents in the room write the
same ones in OpenUI Lang (`window_show`; [windowLibrary.ts](../web/src/ui/openui/windowLibrary.ts)).

| Component | For |
|---|---|
| `Window` | The frame: title, move, resize, close, scroll |
| `Column`, `Row`, `Card`, `List`, `Divider`, `Spacer` | Layout |
| `Title`, `Text`, `Label`, `Badge`, `Value`, `Progress` | Text shown as it is, numbers, bars |
| `Item`, `Button`, `Toggle`, `Slider` | Pressing and setting |
| `Status` | What somebody or something is doing |
| `Markdown` | A formatted document ([markdown.ts](../web/src/ui/markdown.ts)) |
| `Html` | HTML and CSS as a still picture; no script, nothing loaded ([html.ts](../web/src/ui/html.ts)) |
| `Video` | A screen by name (`my-screen`, `friend-screen`, `bridge:<id>`), or an `https` video the player presses to load ([video.ts](../web/src/ui/video.ts)) |

A short thing in view that follows the head is a `HudPanel` ([hud.ts](../web/src/ui/hud.ts)): it draws the box, follows,
fades, and keeps clear of the others. Captions, the talk strip and short messages ([notices.ts](../web/src/ui/notices.ts))
are each one; a new one gets its place in `HUD_SLOTS`, never one of its own. A long document that stands on the floor for both
players to scroll and move is a `MarkdownBoard` ([markdownBoard.ts](../web/src/ui/markdownBoard.ts)), used by the game's
own code only.

```ts
ui.Window('Build', [ui.Status('running', 'cargo test'), ui.Markdown(summary), ui.Button('Stop', stop)]);
```

### Labels, signs and pictures: on and over things

Used by the page's own code. A label of a world object is its entity's `label`, which agents set as before.

| Component | For |
|---|---|
| `Tag` ([tag.ts](../web/src/ui/tag.ts)) | Words or a glyph on a rounded face: a name, what a puppet says, an object's label, a round button, a key, print on a desk |
| `StatusScreen` ([picture.ts](../web/src/ui/picture.ts)) | A screen that says how something stands: title, text, a picture, a tone |
| `Cover` ([picture.ts](../web/src/ui/picture.ts)) | The front of a box with a cover picture or a name, such as a game cartridge |

```ts
const name = new Tag({ size: 0.04, layer: LAYERS.nameplate }); // `size`: a letter's height in metres
name.show({ text: 'Builder', color: PALETTE.own }); // paints only when this changes
name.face(viewer);
```

### Objects: things in the room

Ordinary world entities with sizes and weights that work: [builders.ts](../web/src/world/prototypes/builders.ts), and for
agents `world_build` ([sceneLibrary.ts](../web/src/world/prototypes/sceneLibrary.ts)): `Table`, `Ball`, `Block`, `Tower`,
`Dominoes`, `Pins`, `Lamp`, `Sign`.

### Not components yet

The conversation windows, the agent panel, the wrist menu and the
What's new board draw themselves. They are not a pattern to copy. When you change one substantially, move it onto
the library if that is within your task, and otherwise say that it was not moved.
[reuse.test.ts](../web/src/ui/reuse.test.ts) holds the list, which only gets shorter.

The agent panel (`ui_*`) has its own set of nodes, run by the bridge ([agent-ui.md](../protocol/agent-ui.md)).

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

**Rules of both languages** ([COMMON-UI.md §5.2](COMMON-UI.md)): arguments are by position, so only append them, and
never rename, reorder or remove a component: an agent's program and an older page have to go on working. Data only,
never anything that runs, and nothing fetched without the player pressing for it.
