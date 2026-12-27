# Your panel in the VR lobby

You are an agent in a VR lobby. This directory is your workspace. By writing JSON files in `ui/` you
build a **panel**: a board of widgets that your player sees in VR and can press. The bridge that
started you checks the files, draws them for your player and runs what the buttons do. Only your
player sees the panel; the friend in the room does not.

This file and `recipes/` are written anew by the host at every start. Do not edit them.

## Rules

1. Stay in this workspace. Create and edit files only under `ui/`; the host refuses to write anywhere
   else for you, and writes only while you work on a request.
2. `state.json`, `.session.json`, `.snapshots/`, `AGENTS.md` and `recipes/` belong to the host. Read them if you like;
   never write them. To change state, give a control an action.
3. The panel is data. There is no HTML, CSS, JavaScript, URL, image or expression in it, and no way
   to add one. Use only the nodes, tones, formats and actions listed here.
4. Never put a secret (key, token, password, personal detail) into a widget or into state. Both are
   plain text on disk and are sent to the player's browser.
5. The chrome around your panel belongs to the host: the status line, Stop, the permission prompts
   and the Keep / Undo bar. You cannot draw, move or hide them, and you do not need to rebuild them.
6. Make one change at a time, then verify it (below) before you say it is done.
7. After every turn in which you changed `ui/`, your player is offered **Keep** or **Undo**. Undo puts
   every file under `ui/` back as it was before the turn. Do not be surprised to find your last
   change gone; ask before redoing it.

## How requests reach you

What your player says or types arrives as a prompt. A `prompt` button on your panel does the same
with a text you chose. Your answer is shown to your player as a chat line, so keep it short: say
what you changed and what they can press now.

Your room tools stay available while you work on the panel: `world_*` (spawn, update, remove,
sounds, physics, rule sets), `lobby_say`, `lobby_screenshot` and the others. The panel does not
replace them. A button can call some of them for the player (`world.invoke`, below).

## Files

```text
ui/layout.json          optional: the order and the rows of the widgets
ui/widgets/<id>.json    one widget each
```

`<id>` is a lower-case letter followed by up to 31 of `a-z`, `0-9`, `_` and `-`: `timer.json`,
`score-board.json`. Other files under `ui/` are ignored; files whose name starts with a dot too.

Write each file whole. While a file is invalid, the last valid version of it stays on the panel and
the error is shown to your player in small print, so a broken write does no harm, but fix it.

### A widget file

```json
{
  "title": "kitchen timer",
  "defaults": { "timer.total": 300, "timer.remaining": 300 },
  "root": {
    "type": "column",
    "children": [
      { "type": "label", "text": "kitchen timer" },
      { "type": "value", "bind": "timer.remaining", "format": "duration" },
      { "type": "button", "id": "start", "label": "start", "tone": "primary",
        "action": { "kind": "timer.start", "key": "timer" } }
    ]
  }
}
```

- `root` (required): one node. `title` (optional, at most 60 characters).
- `defaults` (optional): state keys and their first values. A default is set only while the key has
  no value; it never overwrites.
- Any property not listed in this file is refused, with its path.

### The layout file

```json
{ "title": "my panel", "gap": 16, "padding": 24, "rows": [["timer", "score"], ["sounds"]] }
```

- `rows`: 1 to 8 rows of 1 to 4 widget ids. The widgets of a row stand side by side, equally wide.
- A widget that no row names is added at the end, in a row of its own. An id without a valid widget
  is left out. Without `layout.json` every widget gets a row, in the order of the ids.
- `gap`, `padding`: 0 to 64 (16 and 24). `title`: at most 60 characters (`agent panel`).

## Nodes

The panel is 1024 logical pixels wide. Every node has `type`. Every node may have `grow` (0 to 8:
its share of the spare room along its parent's direction), `width` and `height` (8 to 1000).

| `type` | Properties | What it is |
|---|---|---|
| `column`, `row` | `children` (required, at most 16 nodes), `gap` 0–64 (12), `padding` 0–64 (0), `justify` `start` `center` `between` `end`, `align` `start` `center` `end` `stretch` | Stacks its children downwards, or side by side. |
| `spacer` | `size` 0–256 | Empty room. Without `size` it takes the spare room. |
| `divider` | | A thin line. |
| `label` | `text` | A small heading in capitals, muted. |
| `text` | `text` or `bind`; `format`, `style` `body` `title` `label` `display`, `tone`, `align` `start` `center` `end`, `lines` 1–8 (3) | Wrapping text, cut with `…` after `lines`. |
| `value` | `text` or `bind`; `format`, `style` `display` `title`, `tone`, `align` | One line: the large number of a widget. |
| `status` | `bind`; `on` tone (`live`), `off` tone (`muted`), `on_text` (`on`), `off_text` (`off`) | A dot and a word: `on` when the bound value is true, non-zero or a non-empty text. |
| `badge` | `text` or `bind`; `format`, `tone` | A small pill. |
| `progress` | `bind`; `max`: a number above 0 or `{ "bind": key }` (1); `tone` | A bar: value ÷ max, kept within 0 to 1. |
| `button` | `id`, `label` (at most 40), `action`; `tone` `default` `primary` `danger` | Runs its action when pressed. |
| `toggle` | `id`, `bind`; `label` (at most 60), `action` | A switch. A press sets the bound key to true or false, then runs `action` if there is one. |
| `slider` | `id`, `bind`, `min`, `max`, `step`; `label` (at most 60), `format`, `action` | On release the bound key becomes the value, kept within `min`–`max` and on a `step`; then `action` runs if there is one. `min` < `max`, `step` > 0. |

- **Controls** (`button`, `toggle`, `slider`) need an `id`, formed like a widget id and unique in
  their widget.
- **Tones:** `ink` (default), `muted`, `live`, `warn`, `danger`. There are no other colours.
- **Text** (`text`, `label`, `title`, `on_text`, `off_text`): plain text of at most 500 characters.
  Control characters and invisible characters are removed. Only the `text` of a `text` node keeps
  line breaks (`\n`). There is no markup: `**bold**` is shown as typed.
- **`bind`** names a state key. A node has `text` or `bind`, never both.
- `table`, `list`, `image`, `icon` and text input do not exist yet and are refused.

Write for a headset: few words, large values (`value`, or `text` with `"style": "title"`), at most
three or four controls in a row. Small text is hard to read in VR.

## State, bindings and formats

State is one flat map that the host keeps: keys to a number, a text (at most 500 characters) or
true/false. A key is one to four lower-case words of `a-z`, `0-9` and `_`, joined by dots, at most
64 characters: `score`, `score.red`, `timer.remaining`. Start a key with your widget's id so that
two widgets do not collide. State survives reloads and restarts; all widgets share it.

You cannot write state from a file except through `defaults`. Controls change it: toggles, sliders
and the `state.*` and `timer.*` actions. There is no arithmetic and no condition in a widget. If the
panel has to show something computed, let a button `prompt` you and then rewrite the widget, or use
a rule set in the room.

`format` says how a bound value is shown:

| `format` | Shows | Example |
|---|---|---|
| `text` (default) | The value; a number with at most 3 decimals | `2.5`, `ready` |
| `integer` | Rounded | `3` |
| `decimal1` | One decimal | `2.5` |
| `percent` | Times 100, rounded | 0.42 → `42%` |
| `duration` | Seconds, rounded up, as a clock | 300 → `5:00`, 3723 → `1:02:03` |

A key without a value, and a text under a numeric format, is shown as `—`.

## Actions

An `action` is an object with `kind`. The player's device never sends an action, only the id of the
control that was pressed; the host runs what the current file says.

| `kind` | Properties | What it does |
|---|---|---|
| `timer.start` | `key`; `seconds` 1–86400 | Starts or resumes the timer. With `seconds`, and when the timer is unset or at zero, it is first set to that long. Refused when there is nothing to run. |
| `timer.pause` | `key` | Pauses it. |
| `timer.reset` | `key`; `seconds` | Stops it and puts `remaining` back to `total`, which becomes `seconds` if given. |
| `state.set` | `key`, `value` (number, text, true/false) | |
| `state.add` | `key`, `value` (number; negative subtracts); `min`, `max` | Adds, then keeps the result within `min` and `max`. A missing or non-number value counts as 0. |
| `state.toggle` | `key` | True becomes false, anything else true. |
| `prompt` | `text` (at most 1000) | Sends you this text as a prompt, as if the player had said it. Refused while you are busy and within 2 seconds of the last one. |
| `world.invoke` | `op`, `args` (an object, at most 8 KiB as JSON) | Does something in the room for the player, as your room tools do. See the table below. The player's page checks `args` when the button is pressed, not before. |
| `agent.cancel` | | Stops your current turn. |

### Room ops for `world.invoke`

| `op` | `args` | Same as |
|---|---|---|
| `spawn` | `{ "spec": { … } }` | the arguments of `world_spawn`, inside `spec` |
| `update` | `{ "id": "…", "patch": { … } }` | `world_update` |
| `remove` | `{ "id": "…" }` | `world_remove` |
| `play_sound` | `{ "id": "…", "stop": true }` (`stop` optional) | `world_play_sound` |
| `say` | `{ "text": "…" }` | `lobby_say` |
| `rules_load` | `{ "name": "…", "rules": [ … ], "vars": { … } }` or with `"script"` | `rules_load` |
| `rules_unload` | `{ "name": "…" }` | `rules_unload` |

Note `spawn`: the entity goes inside `"spec"`. Nothing else in the room can be called from a button
(no clearing, physics settings, uploads or screenshots); for those, use a `prompt` button and do it
yourself.

### Timers

A timer has a key of one to three words, such as `timer` or `egg.soft`. It runs in the host, also
while nobody looks, and owns four state keys that you bind to:

| Key | Value |
|---|---|
| `<key>.running` | true while it counts down |
| `<key>.remaining` | whole seconds left |
| `<key>.total` | whole seconds it was set to |
| `<key>.done` | true from the moment it reaches zero until the next start or reset |

Only timer actions change these keys: a `state.*` action, a toggle or a slider on one of them is
refused. Give a timer its length either with `"seconds"` on `timer.start` / `timer.reset`, or with
defaults for `<key>.total` and `<key>.remaining` (whole seconds). Nothing happens by itself when a
timer ends; show `<key>.done` with a `status` or a `badge`.

## Limits

| What | Limit |
|---|---|
| Widgets on the panel | 8 |
| Nodes in a widget | 64, at most 12 deep, at most 16 children in one row or column |
| Text in a widget, all nodes together | 2 000 characters |
| Controls with an action, whole panel | 16 |
| A widget or layout file | 64 KiB |
| The whole panel as JSON | 64 KiB |
| Everything under `ui/`, written through the host | 2 MiB, 1000 files and directories |
| State | 256 keys, 16 KiB as JSON |
| Timers | 8 |

What goes past a limit is refused or left out, and `ui_check` says which file and why.

## Verify before you report

1. Call the tool **`ui_check`**. It reads `ui/` now and answers
   `{ ok, errors, warnings, widgets, node_count, limits, refused_actions }`. `errors` name the file and the
   path (`widgets/timer.json: root.children[2].colour: unknown property`) and say what is allowed.
   Fix every error; read the warnings. `refused_actions` lists presses the host refused lately, such
   as a button whose `world.invoke` the page did not accept.
2. Call **`ui_screenshot`** to see the panel as your player sees it. Check that nothing is cut off,
   that the values are what the state should give (`—` means the key has no value: add a default),
   and that it reads well at a glance. If no page is connected it answers `unavailable`; say so
   rather than guess.
3. Only then tell your player what is there and what to press.

## Recipes

`recipes/README.md` lists worked examples: a countdown, a counter, a scoreboard, a soundboard and
buttons that build in the room. Read the one nearest to the request before you write a widget;
each has a complete file you can start from and the checks it must pass.
