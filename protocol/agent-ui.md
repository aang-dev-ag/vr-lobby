# Agent UI: the panel an agent writes for its player (v1)

Design and reasons: [docs/ACP-AGENT-UI.md](../docs/ACP-AGENT-UI.md). The two kinds of file are each one schema in
[`web/src/agentUi/panelSchema.ts`](../web/src/agentUi/panelSchema.ts), which their types, their check, the defaults and
[agent-ui.schema.json](agent-ui.schema.json) (generated, `pnpm protocol:schema`) come from. Examples of what passes, what
does not and what is composed: [agent-ui-vectors.json](agent-ui-vectors.json), loaded by the tests beside it and in
`web/src/minimalBridge/agentUi/`.

The agent writes JSON documents with the `panel_*` MCP tools. The host, which is part of the player's own page
(`web/src/minimalBridge/agentUi/`), checks them, composes one **panel document** and gives it to the view, which
draws it (`web/src/agentUi/`). The Minimal Bridge has no part in the panel. Nothing here is sent to the friend. The document is data: no scripts, no HTML, no URLs, no expressions.

## 1. Documents

A panel is made of documents, which the host keeps in the page's storage, one panel for each conversation:

```text
layout.json           optional
widgets/<id>.json     one widget each; <id> matches ^[a-z][a-z0-9_-]{0,31}$
```

The agent reads and writes them with `panel_get` (which has the state in it), `panel_set`, `panel_patch` and `panel_clear`, sets the state with
`panel_set_state`, and looks at the result with `panel_take_picture`. `panel_help` gives it the guide and worked examples.
A document that is refused changes nothing. They are called files below.

### Widget file

```json
{ "title": "kitchen timer", "defaults": { "timer.total": 300 }, "root": { "type": "column", "children": [] } }
```

- `root` (required): a node, see §3. `title` (optional, ≤ 60 characters).
- `defaults` (optional): state keys with scalar values, set only where the key has no value yet.
- Unknown properties anywhere are refused, naming the path (`widgets/timer.json: root.children[2]: unknown field "colour"; allowed: …`).

### Layout file

```json
{ "title": "my panel", "gap": 16, "padding": 24, "rows": [["timer", "score"], ["sounds"]] }
```

- `rows`: 1–8 rows of 1–4 widget ids, drawn side by side with equal widths. An id that names no valid widget is
  left out (a warning). A valid widget that no row names is added at the end, one per row, in id order.
- `gap`, `padding`: 0–64, defaults 16 and 24. `title` ≤ 60 characters, default `"agent panel"`.
- Missing or invalid layout: the default, every valid widget in id order, one per row. An invalid widget file is
  left out and reported; the others stay. While a file is invalid and was valid before, its last valid version
  keeps being shown.

## 2. Panel document (host → view)

```json
{
  "revision": 12,
  "title": "my panel",
  "layout": { "gap": 16, "padding": 24, "rows": [["timer"]] },
  "widgets": [{ "id": "timer", "title": "kitchen timer", "root": { "type": "divider" } }]
}
```

The nodes are complete: what a file left out has its default in it. `revision` grows whenever the document changes. State travels beside it (§5), not inside. With no valid
widget, the panel is `null` and the view shows its own placeholder.

## 3. Nodes

Every node has `type`. Any node may have `grow` (0–8: share of the spare room along its parent's direction),
`width` and `height` (8–1000 logical pixels). A control must have `id` (`^[a-z][a-z0-9_-]{0,31}$`, unique in its
widget). The panel is 1024 logical pixels wide.

| `type` | Properties | Notes |
|---|---|---|
| `column`, `row` | `children` (≤ 16 nodes), `gap` 0–64 (12), `padding` 0–64 (0), `justify` `start`\|`center`\|`between`\|`end` (`start`), `align` `start`\|`center`\|`end`\|`stretch` (column: `stretch`, row: `center`) | |
| `spacer` | `size` 0–256 | Without `size` it takes the spare room. |
| `divider` | | A thin line across. |
| `label` | `text` | Small capitals, muted. |
| `text` | `text` or `bind`, `format`, `style` `body`\|`title`\|`label`\|`display` (`body`), `tone`, `align` `start`\|`center`\|`end`, `lines` 1–8 (3) | Wraps; cut with `…` after `lines`. |
| `value` | `text` or `bind`, `format`, `style` `display`\|`title` (`display`), `tone`, `align` | One line, the large number of a widget. |
| `status` | `bind`, `on` tone (`live`), `off` tone (`muted`), `on_text` (`"on"`), `off_text` (`"off"`) | A dot and a word, by whether the bound value is truthy. If only one of the two words is empty, nothing is drawn on that side. |
| `badge` | `text` or `bind`, `format`, `tone` | |
| `progress` | `bind`, `max` number or `{ "bind": key }` (1), `tone` | Value ÷ max, clamped to 0–1. |
| `button` | `id`, `label` (≤ 40), `tone` `default`\|`primary`\|`danger`, `action` | |
| `toggle` | `id`, `bind`, `label` (≤ 60), `action` (optional) | On a press the host sets the bound key to the new boolean, then runs `action`. |
| `slider` | `id`, `bind`, `min`, `max` (`min` < `max`), `step` (> 0), `label` (≤ 60), `format`, `action` (optional) | On release the host sets the bound key to the value, clamped and stepped, then runs `action`. |

- **Tones:** `ink`, `muted`, `live`, `warn`, `danger`. Default `ink`.
- **Text** properties (`text`, `label`, `title`, `on_text`, `off_text`): strings of at most 500 characters unless
  said otherwise. The host removes control characters, zero-width characters and bidirectional controls
  (U+0000–U+001F except `\n` in `text` nodes, U+007F–U+009F, U+200B–U+200F, U+202A–U+202E, U+2060–U+2069, U+FEFF)
  when it checks the file. The view draws them as plain text.
- **`bind`:** a state key, `^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){0,3}$`, at most 64 characters. State is a flat
  map from such keys to a number, a string or a boolean. A node may not have both `text` and `bind`.
- **`format`:** `text` (default; a number is shown with at most 3 decimals), `integer` (rounded), `decimal1`,
  `percent` (0.42 → `42%`), `duration` (seconds, rounded up: `5:00`, `1:02:03`). A missing value, or a
  non-number under a numeric format, is shown as `—`.

## 4. Actions

An action is an object with `kind`. The view never sends one: it sends a node id, and the host runs the action
that node declares in the current document.

| `kind` | Properties | Effect |
|---|---|---|
| `timer.start` | `key`, `seconds` 1–86400 (optional), `wake` 1–500 chars (optional) | Starts or resumes timer `key`. With `seconds`, and when the timer is unset or at zero, it first sets `total` and `remaining` to it. With `wake`, queues a proactive wake-up when the timer finishes; cleared on `timer.reset` or a `timer.start` without `wake`. Refused when there is nothing to run. |
| `timer.pause` | `key` | |
| `timer.reset` | `key`, `seconds` (optional) | Stops it; `remaining` = `total` (which becomes `seconds` if given). |
| `state.set` | `key`, `value` scalar | |
| `state.add` | `key`, `value` number, `min`, `max` (optional) | A missing or non-number value counts as 0. |
| `state.toggle` | `key` | |
| `prompt` | `text` (≤ 1000) | Starts a turn of the agent with this text. Refused while it is busy, and within 2 s of the last one. |
| `world.invoke` | `op`: `play_sound`, `spawn`, `update`, `remove`, `say`, `rules_load` or `rules_unload`; `args` object (≤ 8 KiB as JSON) | Sent to the player's page as that page op; the page validates it. |
| `agent.cancel` | | Stops the agent's turn. |

A timer `key` (same pattern as a state key, ≤ 3 segments) owns the state keys `<key>.running` (boolean),
`<key>.remaining` and `<key>.total` (whole seconds) and `<key>.done` (true from reaching zero until the next start
or reset). `state.*` actions, toggles and sliders may not write a key a timer owns. Timers run in the host and
go on while no client is connected and across a restart or reload. An optional `wake` text is stored alongside
the deadline so expiry after a reload still fires once, and is cleared on `timer.reset` or a `timer.start` without `wake`.

## 5. State

The host keeps state beside the documents and gives the view the whole of it with every change (at most 4 times a second for
timers). Scalars only; a string value is at most 500 characters.

## 6. Limits

| What | Limit |
|---|---|
| Widgets | 8 |
| Nodes in a widget | 64, at most 12 deep |
| Text in a widget, all nodes together | 2 000 characters |
| Actions in the panel | 16 |
| A widget or layout file | 64 KiB |
| State as JSON | 16 KiB, 256 keys |
| Timers | 8 |

A refusal says which file and path, what is wrong and what is allowed.

## 7. Host and view in the page

There are no bridge frames for the panel any more. Until 2026-12-30 a bridge hosted the agent and sent `acp.*` and
`ui.*` frames to the page. Now both ends are in the player's own page, and the bridge
([minimal-bridge-v1.md](minimal-bridge-v1.md)) only starts the agent's program and forwards its lines and the
inbound `/mcp` calls.

- **Host:** `web/src/minimalBridge/agentUi/` checks and composes the documents, keeps state and timers and runs
  actions. `web/src/minimalBridge/acp/` runs the agent over ACP: its turns, permission questions, conversations and
  permission modes.
- **View:** `web/src/agentUi/` draws the panel and the host chrome.
- **Between them:** the `AgentLink` interface in `web/src/world/agentLink.ts`. The shapes below are its types
  (`web/src/agentUi/panelSchema.ts`, `web/src/agentUi/types.ts`, `web/src/world/linkFrames.ts`), not a wire format: they
  carry no version, and the view does not check again what the host checked.

Host → view (callbacks of `AgentLinkOptions`):

| Callback | Meaning |
|---|---|
| `onUi({ revision, panel?, state, errors? })` | The panel of the conversation in front. Without `panel`: state alone changed. With `panel: null`: there is none. |
| `onHostedAgent(HostedAgent \| null)` | How the hosted agent is, at every change. |
| `onAgentChange(Change \| null)` | The pending change of the panel, or none. |
| `onAgentReply`, `onTrace`, `onSessions`, `onProviders` | What the agent is saying, what a conversation thought and did, its conversations, and the configured agents. |
| `takeUiScreenshot(width)` | The panel as the player sees it, chrome included, for the tool `panel_take_picture`. |

```text
HostedAgent = { name: string, status: 'starting' | 'idle' | 'working' | 'waiting-permission' | 'error' | 'stopped',
                provider_id?: string,
                activity?: string,            // one line: what it is doing (a tool's title)
                error?: { code: string, message: string },
                permission?: Permission,      // present while status is 'waiting-permission'
                mode?: string,                // the agent's own permission mode, as it calls it
                model?: ConfigSelector,       // selectable ACP models, when exposed by the agent
                effort?: ConfigSelector,      // selectable ACP effort/thought levels, when exposed by the agent
                confirm?: { id: string, kind: 'permission_mode', title?: string },   // the player is to confirm that it goes on; `title` is the question, where the host words it
                permissions?: ConfigSelector, // the agent's permission modes the player may choose from; options may carry `note`, what the mode does
                permission_note?: string,     // why the chosen mode is not the one in use, ≤ 240 characters
                paused?: true }               // the player stopped this conversation; queued prompts and wakes wait until resumed
ConfigSelector = { current: string, options: Array<{ value: string, name: string }> }
Permission  = { id: string, title: string, kind: string, detail: string[],
                options: Array<{ id: string, name: string, kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' }> }
Change      = { label: string,                // "Added the timer widget"
                changes: Array<{ kind: 'added' | 'updated' | 'removed', what: 'widget' | 'layout' | 'other', id?: string }> }
```

Every string in these that comes from the agent is plain text, already stripped as in §3.

View → host (methods of `AgentLink`):

| Method | Meaning |
|---|---|
| `sendUiInput({ revision, widget, node, value? })` | A press (no `value`), a toggle (boolean) or a slider release (number). The view never sends an action (§4). |
| `resolveChange('keep' \| 'undo')` | Keeps or undoes the pending change. |
| `answerPermission(id, optionId?)` | Without `optionId`: cancelled. |
| `setPermissionMode(wish)` | The player's choice of permission mode, see below. Only the host chrome calls it: no action of a panel and no tool reaches it. |
| `cancelAgent()`, `stopConvo(key?)`, `resumeConvo(key?)`, `restartAgent()` | Stop the running turn, pause or resume a conversation, start the agent again. |
| `openSession(id \| null)`, `frontConvo(key)`, `archiveSession(id, archived)` | Open a conversation or a new one, put an open one in front, put one away or bring it back. |
| `selectProvider(id)`, `setAgentConfig('model' \| 'effort', value)` | Switch the agent, or its model or effort. |

The panel, its state and the change shown are always those of the conversation in front.

The agent works on its panel with the `panel_*` MCP tools (§1), which only the hosted agent's own MCP session has, no
other program that connects to `/mcp`.

**Permissions.** `permissions` are the agent's own permission modes, and the view offers them as a choice in its host
chrome, where a panel can neither cover nor imitate it. The host answers no permission request in the player's place.

- Choosing one is `setPermissionMode({ on: true, mode: "<value>" })`. A mode that asks about everything, or only plans, is
  taken at once. Any other raises a `confirm` whose `title` says what that mode does; the view asks it with the same
  guard against early presses as for a permission. Yes is `on: true` with the `id` of the `confirm`; any other `id`
  does nothing. `on: false` is Cancel while a `confirm` is up, and otherwise puts every agent back to asking.
- A `permission` that waits meanwhile stays to be answered by hand, unless the yes has its id as `permission_id`: then
  that one question is allowed once. The view offers that as a button of its own and shows the question with it.
- The host keeps the session in the chosen mode, and in an asking mode where none was chosen. Where the agent does not
  offer the chosen mode, refuses it or leaves it, the session is put back to asking and `permission_note` says so.
- A `confirm` goes away after a minute and with the agent.
