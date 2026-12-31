# Agent UI: the panel an agent writes for its player (v1)

Normative. Design and reasons: [docs/ACP-AGENT-UI.md](../docs/ACP-AGENT-UI.md). Test vectors:
[agent-ui-vectors.json](agent-ui-vectors.json), loaded by the bridge's tests and by `web/`'s.

The agent edits JSON files in its workspace. The bridge (`bridge/crates/agent-ui/`) checks them, composes one
**panel document** and sends it to the player's own client, which draws it (`web/src/agentUi/`). Nothing here is sent
to the friend. The document is data: no scripts, no HTML, no URLs, no expressions.

## 1. Workspace files

```text
<workspace>/
  AGENTS.md, recipes/      host-managed, rewritten at every start; the agent must not edit them
  ui/layout.json           optional
  ui/widgets/<id>.json     one widget each; <id> matches ^[a-z][a-z0-9_-]{0,31}$
  state.json               host-owned
  .session.json            host-owned: the agent's last session, to go on with it
  .snapshots/              host-owned
```

### Widget file

```json
{ "title": "kitchen timer", "defaults": { "timer.total": 300 }, "root": { "type": "column", "children": [] } }
```

- `root` (required): a node, see §3. `title` (optional, ≤ 60 characters).
- `defaults` (optional): state keys with scalar values, set only where the key has no value yet.
- Unknown properties anywhere are refused, naming the path (`widgets/timer.json: root.children[2].colour: unknown property`).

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

## 2. Panel document (bridge → client)

```json
{
  "version": 1,
  "revision": 12,
  "title": "my panel",
  "layout": { "gap": 16, "padding": 24, "rows": [["timer"]] },
  "widgets": [{ "id": "timer", "title": "kitchen timer", "root": { "type": "column", "children": [] } }]
}
```

`revision` grows by one whenever the document changes. State travels beside it (§5), not inside. With no valid
widget, the panel is `null` and the client shows its own placeholder.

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
  said otherwise. The bridge removes control characters, zero-width characters and bidirectional controls
  (U+0000–U+001F except `\n` in `text` nodes, U+007F–U+009F, U+200B–U+200F, U+202A–U+202E, U+2060–U+2069, U+FEFF)
  before sending. Clients draw them as plain text.
- **`bind`:** a state key, `^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){0,3}$`, at most 64 characters. State is a flat
  map from such keys to a number, a string or a boolean. A node may not have both `text` and `bind`.
- **`format`:** `text` (default; a number is shown with at most 3 decimals), `integer` (rounded), `decimal1`,
  `percent` (0.42 → `42%`), `duration` (seconds, rounded up: `5:00`, `1:02:03`). A missing value, or a
  non-number under a numeric format, is shown as `—`.
- `table`, `list`, `image`, `icon` and text input are reserved for later and refused in v1.

## 4. Actions

An action is an object with `kind`. The client never sends one: it sends a node id, and the bridge runs the action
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

The bridge keeps state in `state.json` and sends the whole of it with every change (at most 4 times a second for
timers). Scalars only; a string value is at most 500 characters.

## 6. Limits

| What | Limit |
|---|---|
| Widgets | 8 |
| Nodes in a widget | 64, at most 12 deep |
| Text in a widget, all nodes together | 2 000 characters |
| Actions in the panel | 16 |
| A widget or layout file | 64 KiB |
| The composed document as JSON | 64 KiB |
| State as JSON | 16 KiB, 256 keys |
| Timers | 8 |

A refusal says which file and path, what is wrong and what is allowed.

## 7. Bridge ⇄ page frames

Part of [protocol v2](bridge-v2.md). The bridge sends the `acp.*` frames about one hosted agent only when it hosts
an agent over ACP (`[[providers]]` in `config.toml`); a page must work without ever seeing one.

Bridge → page:

| Frame | Meaning |
|---|---|
| `{ "type": "acp.providers", "active": "id" \| null, "providers": [{ "id": "…", "name": "…", "transport": "stdio" \| "endpoint" \| "remote" }] }` | Only with an agent hosted. Sent before `acp.agent` on connect and whenever the active provider changes. |
| `{ "type": "acp.agent", "agent": HostedAgent }` | After connecting and at every change. |
| `{ "type": "acp.reply", "turn": n, "text": "…", "done": false }` | A piece of the agent's answer in turn `n`, to append. With `"thought": true` it is thinking aloud: show dimly, do not keep. |
| `{ "type": "acp.reply", "turn": n, "text": "…", "done": true, "stop": "end_turn" }` | The turn is over. `text` is the whole answer (≤ 8 000 characters), replacing the pieces. `stop`: ACP's stop reason, or `error`. |
| `{ "type": "acp.trace", "convo": key, "entries": [TraceEntry], "reset": true }` | What an open conversation thought and did, whether it is in front or not, for the player's own window of it. `TraceEntry = { seq, at_ms, kind: 'thought' \| 'tool' \| 'note' \| 'error', text, append? }`: an entry with a `seq` already there takes its place, or with `append` goes on from it. With `reset` (sent on connect) they are all there is; the bridge keeps the last 200 of each. A client from before drops the frame. |
| `{ "type": "ui.change", "change": Change \| null }` | The pending change of the workspace, or none. After connecting and at every change. |
| `{ "type": "ui.panel", "revision": n, "panel": PanelDoc \| null, "state": {…}, "errors": ["…"] }` | After connecting and when the document changes. |
| `{ "type": "ui.panel", "revision": n, "state": {…} }` | State alone changed: no `panel` property. |
| `{ "type": "sys.op", "id": n, "op": "ui_screenshot", "args": { "width": 256–1024 } }` | Answered like any op with `{ mime, data_b64, width, height }`: the panel as the player sees it, chrome included. `unavailable` if the client cannot. |

```text
HostedAgent = { name: string, status: 'starting' | 'idle' | 'working' | 'waiting-permission' | 'error' | 'stopped',
                provider_id?: string,         // id from `acp.providers`
                activity?: string,            // one line: what it is doing (a tool's title), ≤ 120 characters
                error?: { code: string, message: string },
                permission?: Permission,      // present while status is 'waiting-permission'
                mode?: string,                // the agent's own permission mode, as it calls it, ≤ 40 characters
                model?: ConfigSelector,       // selectable ACP models, when exposed by the agent
                effort?: ConfigSelector,      // selectable ACP effort/thought levels, when exposed by the agent
                auto_approve?: true,          // only while the player's switch is on
                confirm?: { id: string, kind: 'auto_approve', title?: string },   // the player is to confirm that it goes on; `title` is the question, where the host words it
                permissions?: ConfigSelector, // the agent's permission modes the player may choose from (page-hosted agents); options may carry `note`, what the mode does
                permission_note?: string,     // why the chosen mode is not the one in use, ≤ 240 characters
                paused?: true }               // the player stopped this conversation; queued prompts and wakes wait until resumed
ConfigSelector = { current: string, options: Array<{ value: string, name: string }> }
Permission  = { id: string, title: string, kind: string, detail: string[],   // ≤ 8 lines of ≤ 200 characters
                options: Array<{ id: string, name: string, kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' }> }
Change      = { label: string,                // "Added the timer widget"
                changes: Array<{ kind: 'added' | 'updated' | 'removed', what: 'widget' | 'layout' | 'other', id?: string }> }
```

Every string in these that comes from the agent is plain text, already stripped as in §3.

`detail` names what would run, with its arguments, the files, and every other field the agent sent. A long value loses its
middle, marked `…(n characters not shown)…`, never its end. The order is what runs first, with its arguments, then the files,
the directory it runs in, and the rest. What does not fit is named in the last line
(`not shown: env, timeout_ms (2 fields), 3 more files`); the first command is always shown. It has at least one line: when
the agent gave no details, that says so.

The agent looks at the panel with the MCP tools `ui_check` and `ui_screenshot`. Only the hosted agent's own MCP session has
them, no other program that connects to `/mcp`, and `/v2/world` has no such op.

Page → bridge:

| Frame | Meaning |
|---|---|
| `{ "type": "ui.input", "revision": n, "widget": id, "node": id, "value": … }` | A press (no `value`), a toggle (boolean) or a slider release (number). With a stale `revision` nothing is done and the bridge sends `ui.panel` again. An input that is refused for another reason (a value the control does not take, too many a second) is answered with `ui.panel` without `panel`: show the state in it, not the value the player tried. |
| `{ "type": "acp.cancel", "key"?: key, "pause"?: true }` | Stop the turn of the conversation in front, or of `key`. With `pause: true`, also pause that conversation so queued prompts, wakes, and friend persona messages wait until `acp.resume`. |
| `{ "type": "acp.resume", "key"?: key }` | Unpause the conversation in front, or `key`; restart it if stopped/errored (or take it back if released by Claude Desktop); then drain held queued requests or prompt it to continue where it left off. |
| `{ "type": "acp.permission_answer", "id": "…", "option_id": "…" }` | Without `option_id`: cancelled. |
| `{ "type": "ui.change_action", "action": "keep" \| "undo" }` | |
| `{ "type": "acp.auto_approve", "on": true \| false, "id": "…", "permission_id": "…" }` | The player's auto-approve switch, see below. `id` and `permission_id` only to confirm. Always answered with `acp.agent`. |
| `{ "type": "acp.restart", "key"?: key }` | Start the agent again (for the conversation in front, or `key`). Honoured only while its status is `error` or `stopped`. Every one is answered with at least one `acp.agent` frame, also when it is refused or fails at once with the status it had. |
| `{ "type": "acp.provider_select", "id": "…" }` | Switch the active configured ACP provider. Shares `ui/` and `state.json`, keeps separate `.session.<id>.json` and chat history (sends `acp.chat_history` for the new provider, then `acp.providers` and `acp.agent`). |
| `{ "type": "acp.config", "kind": "model" \| "effort", "value": "…" }` | Change the active session's ACP model or effort/thought level while idle. Answered with an updated `acp.agent` frame. |

While an agent is hosted it is in the `acp.agents` list with id `acp`; an `acp.request` without `to`, or to
`acp`, becomes a turn of it rather than waiting for `lobby_next_request`. Its answers are chat messages from that
agent. While it is busy or starting a new request waits: its chat line has neither `taken_by` nor `undelivered`, and
comes again (same `id`) with `taken_by` when its own turn starts. Those that wait become turns one by one, oldest first,
each as soon as the turn before it is over; `acp.cancel` without `pause` ends the running turn only. With `pause: true` it cancels the active turn, hushes speech, and holds queued prompts, rule-script wakes, and friend persona messages until `acp.resume` (a direct player message to a paused, idle conversation with nothing queued unpauses and runs immediately). `acp.resume` unpauses the conversation, restarts its process if stopped or errored (or parked with queued/interrupted work), and either drains the held queue or prompts it to continue where it left off if work was interrupted or the stopped conversation had history. A bridge advertises `convo_control` in `sys.welcome` when it supports `key`/`pause` on `acp.cancel`, `key` on `acp.restart`, `acp.resume`, and `paused`. At most 20 wait: one more is
`undelivered` at once, and so are all of them when the agent cannot be started again. A `prompt` action is refused
while the agent is busy and never waits. One that was
accepted is a chat line of the player with `"panel": true`; a refused one is only in `ui_check`'s `refused_actions`.

The `acp.reply` with `done` of a turn is sent before its `acp.convo_reply`.

An agent whose process is gone (status `error` or `stopped`) comes back only by something the player does: `acp.restart`, or
an `acp.request` for it, which starts it again and becomes the first prompt. The chat line of that request has
neither `taken_by` nor `undelivered` until the agent is ready, and then comes again (same `id`) with one of them; if the
start failed, `acp.agent` says why. When two starts in a row have failed within a minute, a request no longer starts it and
is `undelivered` at once, until an `acp.restart`. While it starts, other requests wait behind that one. A `prompt` action does not
start it. The panel, its state and a pending change stay as they are; turn numbers and permission ids go on counting.

**Conversations.** If the agent can list its sessions (`sessionCapabilities.list`) and load one, the bridge sends `{ "type": "acp.sessions", "sessions": [{ "id", "title", "changed_ms" }], "current": id | null, "can": true }` after the frames above, once the agent is up, and after every turn: its conversations in the workspace, newest first, at most 9, and the one that is open (`null`: a new one with nothing in it yet). Titles are the agent's words: text, never markup. `can: false` with an empty list is sent once when an agent that had some stops being able to. A row of an open conversation also has `state`: `working`, `asking` (a permission question waits), `starting`, `ready` or `error`. `{ "type": "acp.session_open", "session"?: id }` puts that one in front, or without `session` a new one: a conversation that is not open yet gets an agent process of its own (at most 4 at once), and the one that was in front goes on with its turn. `acp.agent`, `acp.reply`, `acp.permission_answer`, `acp.cancel`, `acp.restart`, `acp.auto_approve` and requests are about the one in front; after a change of front the bridge sends `acp.agent` with its status and `acp.reply` (`done`) with its last answer, which may be empty. A new one that is not in front and has no answer yet is a row titled "New conversation". `acp.sessions` also has `open`: `[{ "key", "id" | null, "title", "state", "paused"?: true }]`, the conversations that have a process, in the order they were opened, and `front`, the `key` of the one the player talks to. A `key` (`c1`, `c2`, …) names a conversation for as long as it is open: every line of `acp.convo_message` and `acp.chat_history` that is of one carries it as `convo`, and `{ "type": "acp.session_open", "key": key }` puts that one in front. Only an `id` of the last `acp.sessions` is opened; any other is answered with `acp.sessions` again. `{ "type": "acp.session_browse" }` asks for the list. Spoken, as the whole of a request with `source: "voice"`: "new conversation", "list conversations" and "conversation <1-9>" (also "session", "chat") do the same and are not requests; the bridge answers with the op `room_caption` from `{ "id": "lobby", "name": "Lobby" }`.

On the panel, the title of the open conversation takes the place of the agent's name and is a button; it opens a list of at most 6 with *New conversation* and *Close*, drawn as the questions are and under them when one is up. Its buttons act only while the agent is `idle`.

After a change of front the bridge also sends `ui.change` and a full `ui.panel` of that conversation's panel: one started as a new conversation has a workspace folder, and so a panel, of its own (`conversations/<name>/` below the workspace), and `ui.panel`, `ui.input`, `ui.change` and `ui.change_action` are always about the panel of the one in front. The answer of a turn is sent as `acp.convo_reply` with `convo` (its conversation's key), not as an op: the page shows a notice in place of the words, which are in the chat. A caption of the agent's own (`lobby_say`, a panel's action) is the op `room_caption`, with `convo`. Lines of the chat with `past: true` were said before the conversation was opened and are told from the agent's record while it loads (at most 200).

The page sends `{ type: 'acp.session_archive', session, archived }` to put a listed conversation away (`archived` true, the default) or bring it back. `acp.sessions` then leaves it out of `sessions` and lists it in `archived` (same rows, at most 9), and it cannot be opened until it is back. One that is open is closed for it, unless it is at work, in which case nothing changes; if it was in front, a new one takes its place.

The page sends `{ type: 'acp.session_desktop', key? }` to hand an open conversation to the Claude desktop app (`key` as in `open`; without it, the one in front). A row of `open` with `can_desktop: true` can be handed over: it is a conversation of Claude Code that is on this computer. From then on the row's `state` is `desktop`, the conversation has no agent process, its `acp.agent` status is `stopped`, and a request to it is marked `undelivered` while the app has a process for it; `acp.restart` starts it only once the app has none. When the app lets it go, the agent is started again, and what was said in the app follows as lines with `past: true`.

**Auto-approve.** While it is on, the bridge answers every permission request it would ask the player about with the agent's
`allow_once` option, never `allow_always`; without such an option it asks as usual. `activity` is then `approved: <title>`.

- Only the host's own controls send `acp.auto_approve`: no action of a panel, no op and no tool reaches it. A client draws
  the switch, the confirmation and a lasting sign that it is on in its host chrome, where a panel can neither cover nor imitate them.
- `on: true` without `id` switches nothing on: `acp.agent` gets a `confirm`. The client asks "The agent will run commands and change
  files without asking you. Turn on?", with the same guard against early presses as for a permission. Yes is `on: true` with the `id` of
  the `confirm`; any other `id` does nothing. `on: false` is Cancel, and switches off at once.
- A `permission` that waits meanwhile stays to be answered by hand, unless the yes has its id as `permission_id`: then it is
  allowed once. The client offers that as a button of its own and shows that question with it.
- A `confirm` goes away after a minute, when the page disconnects, and with the agent. Its `id` is never used twice in a run of the bridge.
- A spoken request (`source: "voice"`) whose whole text is one of the commands (`bridge/crates/vr-lobby-bridge/src/host_commands.rs`) is not passed to an agent, whatever its `to`. Off
  is at once; on raises the `confirm`, which a client brings before the player like a permission. The chat line is the player's, `spoken`,
  with `"host": "<what came of it>"` and neither `taken_by` nor `undelivered`. A typed request is never a command.
- A page-hosted agent (Minimal Bridge) has no such switch. Its `acp.agent` carries `permissions`, the agent's own
  permission modes, and the client offers them as a choice in its host chrome; `auto_approve` is never set. Choosing one
  is `on: true` with `mode: "<value>"`: a mode that asks about everything, or only plans, is taken at once, any other
  raises a `confirm` whose `title` says what that mode does. The host answers no permission request in the player's
  place: it keeps the session in the chosen mode (asking, where none was chosen, or the agent does not offer, refuses or
  leaves it, which `permission_note` then says). `on: false` puts every agent back to asking.
- The switch is the player's and is kept by the bridge (`[node] auto_approve`): a bridge or agent that starts again
  takes it up. It goes by every open conversation. After 30 s without a page it is off until one is back.

**Modes.** The bridge keeps the agent in a permission mode in which it asks. When it cannot, `status` is `error` with the code `mode`, and requests are
`undelivered`.

The agent's `name` can change once while it starts, when it introduces itself, in `acp.agent` and in `acp.agents`.

On connecting, `acp.providers`, `acp.agent`, `ui.change`, `ui.panel` and `acp.sessions` come in this order, after `acp.agents` and `acp.chat_history`.

A permission's `id` and the ids of its options have at most 64 characters. A client may take a question as answered
after one press, until the `id` changes: when an answer to the open question cannot be used (an unknown or malformed
`option_id`), the bridge asks the same question again under a new `id`. An answer to any other question, and a
`ui.change_action` that cannot be carried out, is answered with the current `acp.agent` or `ui.change`.
