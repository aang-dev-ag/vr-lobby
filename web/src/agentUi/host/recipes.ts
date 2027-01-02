import { OPS_BOARD_RECIPE } from './opsBoardRecipe.ts';

/**
 * What the agent is told about its panel: the guide and the six starter recipes. `panel_help` gives
 * them out.
 */
export const AGENT_UI_GUIDE = `# Your panel in the VR lobby

You are an agent in a VR lobby. With the \`panel_*\` tools you build a **panel**: a board of widgets
that your player sees in VR and can press. The lobby page that hosts you checks every widget, draws the
panel for your player and runs what the buttons do. Both players see the panel and can press it, unless
your player makes it private; what you ask permission for is answered by your player alone.

## Rules

1. Build the panel only with the \`panel_*\` tools below. The panel is kept by the lobby page, not in files:
   writing a file does not change it.
2. For what the player changes, give a control an action: it works without a turn of yours.
   \`panel_set_state\` is for values that only you can know.
3. The panel is data. There is no HTML, CSS, JavaScript, URL, image or expression in it, and no way
   to add one. Use only the nodes, tones, formats and actions listed here.
4. Never put a secret (key, token, password, personal detail) into a widget or into state. Both are
   sent to the player's browser.
5. The chrome around your panel belongs to the host: the status line, Stop, the permission prompts
   and the Keep / Undo bar. You cannot draw, move or hide them, and you do not need to rebuild them.
6. Make one change at a time, then verify it (below) before you say it is done.
7. After every turn in which you changed the panel, your player is offered **Keep** or **Undo**. Undo
   puts every widget and the layout back as they were before the turn. Do not be surprised to find
   your last change gone; ask before redoing it.

## How requests reach you

What your player says or types arrives as a prompt. A \`prompt\` button on your panel does the same
with a text you chose. Your answer is shown to your player as a chat line, so keep it short: say
what you changed and what they can press now.

Your room tools stay available while you work on the panel: \`world_*\` (spawn, update, remove,
sounds, physics, rule sets), \`chat_say\`, \`picture_take\` and the others. The panel does not
replace them. A button can call some of them for the player (\`world.invoke\`, below).

## Build from reusable parts

Always prefer a part that exists over making your own:

- **The panel**: start from a recipe (\`panel_help\`) where one is close, with the nodes below.
- **Something to read, watch or press right now**: a window (\`window_show\`; \`help_read\` "windows" lists its parts: text,
  lists, controls, status, Markdown, Html, Video). Windows stand in the room and are gone with the page; the panel is
  kept with the conversation. Do not imitate a window with world objects.
- **Usual objects** (table, ball, block, tower, dominoes, pins, lamp, sign): \`world_build\`, not \`world_spawn\`.

Where no part does what is wanted, make yours so that it can be used again (a widget, a \`Scene\` program, a script
kept with \`behavior_save\`) and tell your player which part was missing. If you have the lobby's code as a project
folder and your player asks, add the part there as a component, as its \`AGENTS.md\` says.

## Tools

| Tool | What it does |
|---|---|
| \`panel_help\` \`(name)\` | Without a name the list of worked examples; with one that recipe; \`guide\` is this text. |
| \`panel_get\` | The panel as it is: its widgets, layout, documents, state, errors, warnings and refused presses. |
| \`panel_set\` \`(id, doc)\` or \`(layout: true, doc)\` | Writes one widget, or the order and rows of the widgets. It is checked, and shown to the player at once. |
| \`panel_patch\` \`(id, patch)\` or \`(layout: true, patch)\` | Changes part of one, as a JSON merge patch: \`null\` removes a property, a list is replaced whole. |
| \`panel_clear\` \`(id)\`, \`(layout: true)\` or \`(all: true)\` | Takes one widget, the layout or everything off the panel. State is kept. |
| \`panel_set_state\` \`(values)\` | Sets state values, except those a timer owns. |
| \`panel_take_picture\` \`(width)\` | A picture of the panel as your player sees it. |

\`<id>\` is a lower-case letter followed by up to 31 of \`a-z\`, \`0-9\`, \`_\` and \`-\`: \`timer\`,
\`score-board\`.

\`panel_set\` and \`panel_patch\` refuse a document that is not valid, say why with the path, and leave the
panel as it was.

### A widget

\`\`\`json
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
\`\`\`

- \`root\` (required): one node. \`title\` (optional, at most 60 characters).
- \`defaults\` (optional): state keys and their first values. A default is set only while the key has
  no value; it never overwrites.
- Any property not listed in this guide is refused, with its path.

### The layout

\`\`\`json
{ "title": "my panel", "gap": 16, "padding": 24, "rows": [["timer", "score"], ["sounds"]] }
\`\`\`

- \`rows\`: 1 to 8 rows of 1 to 4 widget ids. The widgets of a row stand side by side, equally wide.
- A widget that no row names is added at the end, in a row of its own. An id without a valid widget
  is left out. Without \`layout.json\` every widget gets a row, in the order of the ids.
- \`gap\`, \`padding\`: 0 to 64 (16 and 24). \`title\`: at most 60 characters (\`agent panel\`).

## Nodes

The panel is 1024 logical pixels wide. Every node has \`type\`. Every node may have \`grow\` (0 to 8:
its share of the spare room along its parent's direction), \`width\` and \`height\` (8 to 1000).

| \`type\` | Properties | What it is |
|---|---|---|
| \`column\`, \`row\` | \`children\` (required, at most 16 nodes), \`gap\` 0–64 (12), \`padding\` 0–64 (0), \`justify\` \`start\` \`center\` \`between\` \`end\`, \`align\` \`start\` \`center\` \`end\` \`stretch\` | Stacks its children downwards, or side by side. |
| \`spacer\` | \`size\` 0–256 | Empty room. Without \`size\` it takes the spare room. |
| \`divider\` | | A thin line. |
| \`label\` | \`text\` | A small heading in capitals, muted. |
| \`text\` | \`text\` or \`bind\`; \`format\`, \`style\` \`body\` \`title\` \`label\` \`display\`, \`tone\`, \`align\` \`start\` \`center\` \`end\`, \`lines\` 1–8 (3) | Wrapping text, cut with \`…\` after \`lines\`. |
| \`value\` | \`text\` or \`bind\`; \`format\`, \`style\` \`display\` \`title\`, \`tone\`, \`align\` | One line: the large number of a widget. |
| \`status\` | \`bind\`; \`on\` tone (\`live\`), \`off\` tone (\`muted\`), \`on_text\` (\`on\`), \`off_text\` (\`off\`) | A dot and a word: \`on\` when the bound value is true, non-zero or a non-empty text. |
| \`badge\` | \`text\` or \`bind\`; \`format\`, \`tone\` | A small pill. |
| \`progress\` | \`bind\`; \`max\`: a number above 0 or \`{ "bind": key }\` (1); \`tone\` | A bar: value ÷ max, kept within 0 to 1. |
| \`button\` | \`id\`, \`label\` (at most 40), \`action\`; \`tone\` \`default\` \`primary\` \`danger\` | Runs its action when pressed. |
| \`toggle\` | \`id\`, \`bind\`; \`label\` (at most 60), \`action\` | A switch. A press sets the bound key to true or false, then runs \`action\` if there is one. |
| \`slider\` | \`id\`, \`bind\`, \`min\`, \`max\`, \`step\`; \`label\` (at most 60), \`format\`, \`action\` | On release the bound key becomes the value, kept within \`min\`–\`max\` and on a \`step\`; then \`action\` runs if there is one. \`min\` < \`max\`, \`step\` > 0. |

- **Controls** (\`button\`, \`toggle\`, \`slider\`) need an \`id\`, formed like a widget id and unique in
  their widget.
- **Tones:** \`ink\` (default), \`muted\`, \`live\`, \`warn\`, \`danger\`. There are no other colours.
- **Text** (\`text\`, \`label\`, \`title\`, \`on_text\`, \`off_text\`): plain text of at most 500 characters.
  Control characters and invisible characters are removed. Only the \`text\` of a \`text\` node keeps
  line breaks (\`\\n\`). There is no markup: \`**bold**\` is shown as typed.
- **\`bind\`** names a state key. A node has \`text\` or \`bind\`, never both.
- \`table\`, \`list\`, \`image\`, \`icon\` and text input do not exist yet and are refused.

Write for a headset: few words, large values (\`value\`, or \`text\` with \`"style": "title"\`), at most
three or four controls in a row. Small text is hard to read in VR.

## State, bindings and formats

State is one flat map that the host keeps: keys to a number, a text (at most 500 characters) or
true/false. A key is one to four lower-case words of \`a-z\`, \`0-9\` and \`_\`, joined by dots, at most
64 characters: \`score\`, \`score.red\`, \`timer.remaining\`. Start a key with your widget's id so that
two widgets do not collide. State survives reloads and restarts; all widgets share it.

A widget cannot write state except through \`defaults\`. Controls change it (toggles, sliders
and the \`state.*\` and \`timer.*\` actions), and so does your \`panel_set_state\`. There is no arithmetic and no condition in a widget. If the
panel has to show something computed, let a button \`prompt\` you and then rewrite the widget, or use
a rule set in the room.

\`format\` says how a bound value is shown:

| \`format\` | Shows | Example |
|---|---|---|
| \`text\` (default) | The value; a number with at most 3 decimals | \`2.5\`, \`ready\` |
| \`integer\` | Rounded | \`3\` |
| \`decimal1\` | One decimal | \`2.5\` |
| \`percent\` | Times 100, rounded | 0.42 → \`42%\` |
| \`duration\` | Seconds, rounded up, as a clock | 300 → \`5:00\`, 3723 → \`1:02:03\` |

A key without a value, and a text under a numeric format, is shown as \`—\`.

## Actions

An \`action\` is an object with \`kind\`. The player's device never sends an action, only the id of the
control that was pressed; the host runs what the current widget says.

| \`kind\` | Properties | What it does |
|---|---|---|
| \`timer.start\` | \`key\`; \`seconds\` 1–86400; \`wake\` (optional, 1–500 chars) | Starts or resumes the timer. With \`seconds\`, and when the timer is unset or at zero, it is first set to that long. With \`wake\`, sends you that text as a proactive wake-up when the timer finishes; cleared on \`timer.reset\` or a \`timer.start\` without \`wake\`. Refused when there is nothing to run. |
| \`timer.pause\` | \`key\` | Pauses it. |
| \`timer.reset\` | \`key\`; \`seconds\` | Stops it and puts \`remaining\` back to \`total\`, which becomes \`seconds\` if given. |
| \`state.set\` | \`key\`, \`value\` (number, text, true/false) | |
| \`state.add\` | \`key\`, \`value\` (number; negative subtracts); \`min\`, \`max\` | Adds, then keeps the result within \`min\` and \`max\`. A missing or non-number value counts as 0. |
| \`state.toggle\` | \`key\` | True becomes false, anything else true. |
| \`prompt\` | \`text\` (at most 1000) | Sends you this text as a prompt, as if the player had said it. Refused while you are busy and within 2 seconds of the last one. |
| \`world.invoke\` | \`op\`, \`args\` (an object, at most 8 KiB as JSON) | Does something in the room for the player, as your room tools do. See the table below. The player's page checks \`args\` when the button is pressed, not before. |
| \`agent.cancel\` | | Stops your current turn. |

### Room ops for \`world.invoke\`

| \`op\` | \`args\` | Same as |
|---|---|---|
| \`spawn\` | \`{ "spec": { … } }\` | the arguments of \`world_spawn\`, inside \`spec\` |
| \`update\` | \`{ "id": "…", "patch": { … } }\` | \`world_update\` |
| \`remove\` | \`{ "id": "…" }\` | \`world_remove\` |
| \`play_sound\` | \`{ "id": "…", "stop": true }\` (\`stop\` optional) | \`world_play_sound\` |
| \`say\` | \`{ "text": "…" }\` | \`chat_say\` |
| \`rules_load\` | \`{ "name": "…", "rules": [ … ], "vars": { … } }\` or with \`"script"\` | \`rules_load\` |
| \`rules_unload\` | \`{ "name": "…" }\` | \`rules_unload\` |

Note \`spawn\`: the entity goes inside \`"spec"\`. Nothing else in the room can be called from a button
(no clearing, physics settings, uploads or screenshots); for those, use a \`prompt\` button and do it
yourself.

### Timers

A timer has a key of one to three words, such as \`timer\` or \`egg.soft\`. It counts down to a moment
in time, so it is right also after the page was reloaded or closed, and owns four state keys that you
bind to:

| Key | Value |
|---|---|
| \`<key>.running\` | true while it counts down |
| \`<key>.remaining\` | whole seconds left |
| \`<key>.total\` | whole seconds it was set to |
| \`<key>.done\` | true from the moment it reaches zero until the next start or reset |

Only timer actions change these keys: a \`state.*\` action, a toggle or a slider on one of them is
refused. Give a timer its length either with \`"seconds"\` on \`timer.start\` / \`timer.reset\`, or with
defaults for \`<key>.total\` and \`<key>.remaining\` (whole seconds). Show \`<key>.done\` with a \`status\` or a
\`badge\`, or pass an optional \`"wake"\` text (1–500 characters) on \`timer.start\` to wake yourself when
the timer reaches zero. A wake is cleared on \`timer.reset\` or when started again without \`wake\`.

## Limits

| What | Limit |
|---|---|
| Widgets on the panel | 8 |
| Nodes in a widget | 64, at most 12 deep, at most 16 children in one row or column |
| Text in a widget, all nodes together | 2 000 characters |
| Controls with an action, whole panel | 16 |
| A widget or layout as JSON | 64 KiB |
| The whole panel as JSON | 64 KiB |
| State | 256 keys, 16 KiB as JSON |
| Timers | 8 |

What goes past a limit is refused or left out, and \`panel_get\` says which widget and why.

## Verify before you report

1. Call the tool **\`panel_get\`**. It answers
   \`{ ok, errors, warnings, widgets, node_count, limits, refused_actions, panel, documents, state }\`. \`errors\`
   name the widget and the path (\`widgets/timer.json: root.children[2].colour: unknown property\`) and
   say what is allowed. Fix every error; read the warnings. \`refused_actions\` lists presses the host
   refused lately, such as a button whose \`world.invoke\` the page did not accept.
2. Call **\`panel_take_picture\`** to see the panel as your player sees it. Check that nothing is cut off,
   that the values are what the state should give (\`—\` means the key has no value: add a default),
   and that it reads well at a glance. If no page is connected it answers \`unavailable\`; say so
   rather than guess.
3. Only then tell your player what is there and what to press.

## Recipes

\`panel_help\` lists worked examples: a countdown, a counter, a scoreboard, a soundboard and
buttons that build in the room. Read the one nearest to the request (\`panel_help\` with its name) before you
write a widget; each has a complete widget you can start from and the checks it must pass.
`;

export const RECIPE_INDEX = `# Recipes

Worked examples for the panel. Each is a complete, valid widget with the checks it must pass.
The rules, every node and every action are in the guide (\`panel_help\` with \`guide\`); read that first.
Read a recipe with \`panel_help\`, by the name in the table.

| Recipe | Shows | Uses |
|---|---|---|
| countdown | A timer with start, pause and reset | \`timer.*\`, \`value\`, \`progress\`, \`status\` |
| counter | A number with plus and minus, a step slider, a toggle | \`state.add\`, \`state.set\`, \`slider\`, \`toggle\` |
| scoreboard | Two scores side by side and a button that asks you | \`state.add\`, \`prompt\`, \`row\` layout |
| soundboard | Buttons that play sounds in the room | \`world.invoke\` \`play_sound\` |
| world-buttons | Buttons that spawn, change and remove things, and start a game | \`world.invoke\` \`spawn\`, \`update\`, \`remove\`, \`rules_load\` |
| ops-board | An ops status board with queue count, priority line, timer, and quick briefing buttons | \`status\`, \`value\`, \`timer.*\`, \`prompt\` |

## How to use one

1. Write the example with \`panel_set\`, under an id of your own.
2. Rename its state keys so that they start with that id. All widgets share one state.
3. Change the words and the numbers. Keep it small: a widget is read in a headset.
4. Call \`panel_get\` until it answers \`"ok": true\`, then \`panel_take_picture\`, then go through the recipe's
   acceptance checks.

## Arranging several widgets

Without a layout every widget gets a row of its own, in the order of the ids. To put two
side by side, give \`panel_set\` with \`layout: true\`:

\`\`\`json
{ "title": "game night", "rows": [["countdown", "counter"], ["scoreboard"]] }
\`\`\`

## When something is refused

- \`unknown property\`: the name is not in the node table. There is no styling beyond \`tone\`, \`style\`,
  \`align\` and the sizes.
- \`belongs to a timer\`: \`<key>.running\`, \`.remaining\`, \`.total\` and \`.done\` change only through
  \`timer.start\`, \`timer.pause\` and \`timer.reset\`.
- \`left out: the panel would have more than 16 actions\`: merge controls or drop a widget.
- A value shows \`—\`: the key has no value yet. Give it a default.
`;

const COUNTDOWN = `# Countdown

A timer the player starts, pauses and resets. The host counts; you do not. It keeps running while
the player looks elsewhere, while the page is reloaded or closed: it counts down to a moment in time.

## The widget

The widget \`countdown\`, for \`panel_set\`:

\`\`\`json
{
  "title": "countdown",
  "defaults": { "countdown.total": 300, "countdown.remaining": 300 },
  "root": {
    "type": "column",
    "gap": 12,
    "children": [
      { "type": "row", "justify": "between", "children": [
        { "type": "label", "text": "countdown" },
        { "type": "status", "bind": "countdown.running", "on_text": "running", "off_text": "stopped" }
      ] },
      { "type": "value", "bind": "countdown.remaining", "format": "duration", "align": "center" },
      { "type": "progress", "bind": "countdown.remaining", "max": { "bind": "countdown.total" }, "tone": "live" },
      { "type": "row", "gap": 12, "justify": "center", "children": [
        { "type": "button", "id": "start", "label": "start", "tone": "primary",
          "action": { "kind": "timer.start", "key": "countdown", "seconds": 300 } },
        { "type": "button", "id": "pause", "label": "pause",
          "action": { "kind": "timer.pause", "key": "countdown" } },
        { "type": "button", "id": "reset", "label": "reset",
          "action": { "kind": "timer.reset", "key": "countdown" } }
      ] },
      { "type": "status", "bind": "countdown.done", "on": "warn", "on_text": "time is up", "off_text": "" }
    ]
  }
}
\`\`\`

## How it works

- The timer key is \`countdown\`. The host owns \`countdown.running\`, \`countdown.remaining\`,
  \`countdown.total\` and \`countdown.done\`; bind to them, never write them with \`state.*\`.
- The defaults give the timer its length before the first press, so the value reads \`5:00\` and not \`—\`.
- \`timer.start\` resumes a paused timer. Its \`"seconds": 300\` is used only when the timer is at zero
  or was never set: that makes "start" after the end begin another five minutes.
- \`timer.reset\` puts \`remaining\` back to \`total\`. With \`"seconds"\` it also changes the length:
  a second reset button with \`"seconds": 60\` makes a one-minute preset.
- \`progress\` shows remaining ÷ total, so the bar empties.

## Changing the length

Edit the three numbers (both defaults and \`seconds\`). Defaults do not overwrite a value that is
already there: to change a timer that exists, the player presses a reset button that carries the
new \`"seconds"\`. A preset button:

\`\`\`json
{ "type": "button", "id": "one-minute", "label": "1 min",
  "action": { "kind": "timer.reset", "key": "countdown", "seconds": 60 } }
\`\`\`

## Waking up when time is up

To wake yourself when the countdown reaches zero, add an optional \`"wake"\` text (1–500 characters)
to \`timer.start\`:

\`\`\`json
{ "type": "button", "id": "start", "label": "start", "tone": "primary",
  "action": { "kind": "timer.start", "key": "countdown", "seconds": 300,
    "wake": "The countdown finished. Congratulate the player." } }
\`\`\`

The wake is cleared by \`timer.reset\` or by starting the timer from a button without \`wake\`.

## Limits

At most 8 timers, each at most 86 400 seconds (a day). \`remaining\` is in whole seconds.

## Acceptance checks

- \`panel_get\` answers \`"ok": true\` and lists the widget with 11 nodes.
- \`panel_take_picture\` shows \`5:00\`, a full bar, \`stopped\`, and three buttons in one row.
- After the player presses start, a second screenshot shows a smaller time and \`running\`.
- No warning says that a key "belongs to a timer".
`;

const COUNTER = `# Counter

A number the player raises and lowers, with a slider for the step and a toggle. Everything is host
state: no turn of yours is needed for a press.

## The widget

The widget \`counter\`, for \`panel_set\`:

\`\`\`json
{
  "title": "counter",
  "defaults": { "counter.count": 0, "counter.goal": 10, "counter.loud": false },
  "root": {
    "type": "column",
    "gap": 12,
    "children": [
      { "type": "label", "text": "laps" },
      { "type": "value", "bind": "counter.count", "format": "integer", "align": "center" },
      { "type": "progress", "bind": "counter.count", "max": { "bind": "counter.goal" } },
      { "type": "row", "gap": 12, "justify": "center", "children": [
        { "type": "button", "id": "minus", "label": "−1",
          "action": { "kind": "state.add", "key": "counter.count", "value": -1, "min": 0 } },
        { "type": "button", "id": "plus", "label": "+1", "tone": "primary",
          "action": { "kind": "state.add", "key": "counter.count", "value": 1, "max": 999 } },
        { "type": "button", "id": "zero", "label": "reset", "tone": "danger",
          "action": { "kind": "state.set", "key": "counter.count", "value": 0 } }
      ] },
      { "type": "slider", "id": "goal", "bind": "counter.goal", "min": 5, "max": 50, "step": 5,
        "label": "goal", "format": "integer" },
      { "type": "toggle", "id": "loud", "bind": "counter.loud", "label": "announce each lap" }
    ]
  }
}
\`\`\`

## How it works

- \`state.add\` adds \`value\` and then keeps the result within \`min\` and \`max\`. A key without a
  number counts as 0.
- \`state.set\` writes a fixed value: a number, a text or true/false.
- The slider writes \`counter.goal\` when the player lets go, on a multiple of \`step\` from \`min\`.
  The progress bar reads the same key as its \`max\`.
- The toggle writes true or false to \`counter.loud\`. Nothing reads it here; a \`status\` node could
  show it, and you can read the state with \`panel_get\` when a prompt arrives.
- A toggle or slider may also carry an \`action\`, which runs after the value is written:

\`\`\`json
{ "type": "toggle", "id": "tell", "bind": "counter.loud", "label": "announce each lap",
  "action": { "kind": "prompt", "text": "The player changed 'announce each lap'. Read the state with panel_get and act on counter.loud." } }
\`\`\`

## Limits

There is no arithmetic besides \`state.add\`, and no condition: a widget cannot say "at 10, do
this". For that, use a \`prompt\` button, or a rule set in the room.

## Acceptance checks

- \`panel_get\` answers \`"ok": true\`; the widget has 10 nodes.
- \`panel_take_picture\` shows \`0\`, an empty bar, three buttons, a slider at 10 and a switch that is off.
- No value shows \`—\`: every bound key has a default.
`;

const SCOREBOARD = `# Scoreboard

Two scores side by side, buttons for each, and a button that asks you to announce the result.

## The widget

The widget \`scoreboard\`, for \`panel_set\`:

\`\`\`json
{
  "title": "scoreboard",
  "defaults": { "score.red": 0, "score.blue": 0, "score.note": "first to five" },
  "root": {
    "type": "column",
    "gap": 12,
    "children": [
      { "type": "row", "justify": "between", "children": [
        { "type": "label", "text": "score" },
        { "type": "badge", "bind": "score.note", "tone": "muted" }
      ] },
      { "type": "row", "gap": 24, "children": [
        { "type": "column", "grow": 1, "align": "center", "children": [
          { "type": "text", "text": "red", "style": "label", "tone": "danger" },
          { "type": "value", "bind": "score.red", "format": "integer" },
          { "type": "button", "id": "red-plus", "label": "+1",
            "action": { "kind": "state.add", "key": "score.red", "value": 1, "max": 99 } }
        ] },
        { "type": "column", "grow": 1, "align": "center", "children": [
          { "type": "text", "text": "blue", "style": "label", "tone": "live" },
          { "type": "value", "bind": "score.blue", "format": "integer" },
          { "type": "button", "id": "blue-plus", "label": "+1",
            "action": { "kind": "state.add", "key": "score.blue", "value": 1, "max": 99 } }
        ] }
      ] },
      { "type": "divider" },
      { "type": "row", "gap": 12, "justify": "end", "children": [
        { "type": "button", "id": "announce", "label": "announce", "tone": "primary",
          "action": { "kind": "prompt", "text": "Read the state with panel_get and tell both players the score (score.red, score.blue) with chat_say." } },
        { "type": "button", "id": "new-game", "label": "new game", "tone": "danger",
          "action": { "kind": "prompt", "text": "Start a new game: tell the players, then ask me to press the two reset buttons or rewrite the scoreboard." } }
      ] }
    ]
  }
}
\`\`\`

## How it works

- The two \`column\`s have \`"grow": 1\`, so they share the row equally.
- The \`+1\` buttons change host state at once; you are not involved.
- \`prompt\` starts a turn of yours with the given text, as if the player had said it. Write the text
  as an instruction to yourself and say where the numbers are: you see the state by reading
  the \`state\` that \`panel_get\` answers, not in the prompt.
- A \`prompt\` is refused while you are working and within 2 seconds of the last one, so do not use
  it for anything the player presses rapidly.
- To set both scores to zero from one press you need two buttons (\`state.set\` each): an action
  changes one key. Or handle "new game" yourself as above.

A reset button for one side:

\`\`\`json
{ "type": "button", "id": "red-zero", "label": "red 0",
  "action": { "kind": "state.set", "key": "score.red", "value": 0 } }
\`\`\`

## Showing the score in the room as well

Both players see the panel unless your player makes it private. To have the score in the room for good, spawn an entity
with a label in the room (\`world_spawn\`) and keep it current with a rule set, or update it yourself
when "announce" prompts you.

## Acceptance checks

- \`panel_get\` answers \`"ok": true\`; the widget has 17 nodes and the panel 4 actions more than before.
- \`panel_take_picture\` shows \`0\` and \`0\` side by side and the note \`first to five\`.
- Pressing "announce" starts a turn of yours with the text above.
`;

const SOUNDBOARD = `# Soundboard

Buttons that play sounds in the room. Both players hear them. The sounds belong to entities that
exist in the room, so make those first.

## Before the widget

1. Upload each sound with \`asset_upload\` and note its hash.
2. Spawn one entity per sound that carries it (\`world_spawn\` with a \`sound\`; it needs no shape),
   with ids you choose, for example \`sfx-bell\` and \`sfx-horn\`, and tag them all \`g-soundboard\`, so that the
   players have one gizmo for them and not one for each.
3. Check with \`world_play_sound\` that each one plays.

## The widget

The widget \`sounds\`, for \`panel_set\`:

\`\`\`json
{
  "title": "sounds",
  "root": {
    "type": "column",
    "gap": 12,
    "children": [
      { "type": "label", "text": "soundboard" },
      { "type": "row", "gap": 12, "children": [
        { "type": "button", "id": "bell", "label": "bell", "grow": 1,
          "action": { "kind": "world.invoke", "op": "play_sound", "args": { "id": "sfx-bell" } } },
        { "type": "button", "id": "horn", "label": "horn", "grow": 1,
          "action": { "kind": "world.invoke", "op": "play_sound", "args": { "id": "sfx-horn" } } }
      ] },
      { "type": "row", "gap": 12, "children": [
        { "type": "button", "id": "quiet", "label": "stop the horn", "tone": "danger", "grow": 1,
          "action": { "kind": "world.invoke", "op": "play_sound", "args": { "id": "sfx-horn", "stop": true } } }
      ] }
    ]
  }
}
\`\`\`

## How it works

- \`world.invoke\` sends \`op\` with \`args\` to the player's page, exactly as your tool \`world_play_sound\`
  would: \`{ "id": entity }\` plays its sound from the beginning, \`"stop": true\` stops it.
- \`panel_get\` checks only that \`op\` is allowed and \`args\` is an object of at most 8 KiB. Whether the
  entity exists is decided by the page at the moment of the press. A refused press appears under
  \`refused_actions\` in the next \`panel_get\`.
- The entity ids are fixed in the widget. If you rename or remove an entity, write the widget again.

## Limits

16 controls with an action on the whole panel, so at most 16 sounds if nothing else has a button.
Allowed ops: \`play_sound\`, \`spawn\`, \`update\`, \`remove\`, \`say\`, \`rules_load\`, \`rules_unload\`.

## Acceptance checks

- Every entity id in the widget exists in the room and has a sound (\`world_get\`).
- \`panel_get\` answers \`"ok": true\`; the widget has 7 nodes.
- \`panel_take_picture\` shows two buttons side by side and one below.
- After the player pressed a button, \`panel_get\` shows nothing new under \`refused_actions\`.
`;

const WORLD_BUTTONS = `# World buttons

Buttons that build in the room for the player: spawn a thing, change it, remove it, say something,
start and stop a game. The player presses; no turn of yours is needed.

## The widget

The widget \`build\`, for \`panel_set\`:

\`\`\`json
{
  "title": "build",
  "root": {
    "type": "column",
    "gap": 12,
    "children": [
      { "type": "label", "text": "room" },
      { "type": "row", "gap": 12, "children": [
        { "type": "button", "id": "ball", "label": "ball", "tone": "primary", "grow": 1,
          "action": { "kind": "world.invoke", "op": "spawn",
            "args": { "spec": { "id": "panel-ball", "pos": [0, 1.2, 1.1], "shape": { "kind": "sphere", "size": [0.08] },
              "material": { "color": "#ff4444" }, "body": { "type": "dynamic", "mass": 0.3 }, "grabbable": true } } } },
        { "type": "button", "id": "higher", "label": "put back", "grow": 1,
          "action": { "kind": "world.invoke", "op": "update",
            "args": { "id": "panel-ball", "patch": { "pos": [0, 1.4, 1.1] } } } },
        { "type": "button", "id": "gone", "label": "remove", "tone": "danger", "grow": 1,
          "action": { "kind": "world.invoke", "op": "remove", "args": { "id": "panel-ball" } } }
      ] },
      { "type": "divider" },
      { "type": "row", "gap": 12, "children": [
        { "type": "button", "id": "cheer", "label": "cheer", "grow": 1,
          "action": { "kind": "world.invoke", "op": "say", "args": { "text": "Well played!" } } },
        { "type": "button", "id": "stop-game", "label": "stop game", "grow": 1,
          "action": { "kind": "world.invoke", "op": "rules_unload", "args": { "name": "goal-game" } } }
      ] }
    ]
  }
}
\`\`\`

## How it works

- Each \`op\` does what a room tool of yours does, with these \`args\`:

| \`op\` | \`args\` | Same as |
|---|---|---|
| \`spawn\` | \`{ "spec": { … } }\` | the arguments of \`world_spawn\`, inside \`spec\` |
| \`update\` | \`{ "id": "…", "patch": { … } }\` | \`world_update\` |
| \`remove\` | \`{ "id": "…" }\` | \`world_remove\` |
| \`play_sound\` | \`{ "id": "…", "stop": true }\` (\`stop\` optional) | \`world_play_sound\` |
| \`say\` | \`{ "text": "…" }\` | \`chat_say\` |
| \`rules_load\` | \`{ "name": "…", "rules": [ … ], "vars": { … } }\` or with \`"script"\` | \`rules_load\` |
| \`rules_unload\` | \`{ "name": "…" }\` | \`rules_unload\` |

- What a button spawns to stay put and that belongs with other things gets their \`g-<name>\` tag in its spec, so that
  the players move them by one gizmo (\`world_spawn\` says more).
- Mind \`spawn\`: the arguments of \`world_spawn\` go inside \`"spec"\`. Take the details of a spec, a
  patch and a rule set from the descriptions of those tools, and try each call once yourself with
  the tool before you put it on a button.
- The page checks the call when the button is pressed. A second press on "ball" is refused because
  \`panel-ball\` exists already; that is fine, and it shows under \`refused_actions\` in \`panel_get\`.
  Use fixed entity ids so that a button cannot fill the room.
- Not available from a button: clearing the room, physics settings, uploads and screenshots. For
  those, use a \`prompt\` button and do it yourself.
- \`rules_load\` takes a whole rule set in \`args\` (at most 8 KiB). For a larger one, load it yourself
  and give the panel only a \`rules_unload\` button, or a \`prompt\` button that asks you to load it.

## Limits

16 controls with an action on the whole panel; \`args\` at most 8 KiB as JSON; the whole panel at
most 64 KiB.

## Acceptance checks

- You called each op once with the same arguments through your own tools and it worked.
- \`panel_get\` answers \`"ok": true\`; the widget has 10 nodes.
- \`panel_take_picture\` shows three buttons, a line, two buttons.
- After the player tried the buttons, \`refused_actions\` holds nothing you did not expect.
`;

/** By the name `panel_help` takes. */
export const RECIPES: ReadonlyMap<string, string> = new Map([
  ['countdown', COUNTDOWN],
  ['counter', COUNTER],
  ['scoreboard', SCOREBOARD],
  ['soundboard', SOUNDBOARD],
  ['world-buttons', WORLD_BUTTONS],
  ['ops-board', OPS_BOARD_RECIPE],
]);
