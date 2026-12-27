# Lobby bridge (Experimental)

> **Experimental (outside core v1 milestones):** Part of the [agent world](../../docs/AGENT-WORLD.md).
> Built on 2026-12-27. Tested with a real MCP SDK client and a fake page; **not yet tried with a headset, with
> Claude Code itself**, nor with a page served from GitHub Pages.

This file describes the bridge: options, tools, HTTP, protocol and limits. Step-by-step use, troubleshooting and
worked examples are in the [guide](../../docs/AGENT-WORLD-GUIDE.md); runnable examples are in
[`examples/`](examples/README.md).

Lets your own AI agent (Claude Code, or anything else that speaks MCP) build things in the lobby
while you are in it: spawn a ball, change the gravity, read what you ask for, answer with a caption.

The bridge is a small program on your PC. The agent talks to it over MCP; your lobby page connects to
it over a WebSocket on `127.0.0.1`. It holds no world of its own: every tool call is passed to your
page, which carries it out and shares the result with your friend's page as usual.

```text
 agent ──MCP or HTTP──► lobby-bridge ◄──ws://127.0.0.1:47810/page── your lobby page ══► friend's page
```

## Install and run

Needs Node 20.3 or newer. There is no build step: it is plain JavaScript with JSDoc types, so what is
in the folder is what runs.

```sh
cd tools/lobby-bridge
npm ci
node bin/lobby-bridge.js --origin https://<owner>.github.io/vr-lobby/
```

Leave out `--origin` when you use the local dev server (`pnpm dev` or `pnpm preview`).

| Option | Meaning |
|---|---|
| `--port 47810` | Port on `127.0.0.1`. The pairing link names it, so pair the page again after a change |
| `--origin <address>` | Lobby page that may connect; repeat for several. A full page address is fine: only its origin counts, and the rest is used for the pairing link. **Replaces** the defaults, which are `localhost` and `127.0.0.1` on ports 5173 (dev) and 4173 (preview) |
| `--stdio` | Speak MCP on stdin/stdout, for agents that start the bridge themselves. The HTTP endpoint is there too |
| `--pair` | Print the pairing link and exit (goes to stderr, like all messages) |
| `--new-token` | Make a new pairing token; pages paired before have to be paired again |
| `--config-dir <dir>` | Where the token is kept, in a file named `token` ([default](#safety)) |

## Add it to Claude Code

With the bridge running:

```sh
claude mcp add --transport http vr-lobby http://127.0.0.1:47810/mcp
```

Up to 32 agent sessions can share one bridge this way; beyond that, the one idle for longest is closed. Or let Claude Code start it:

```sh
claude mcp add vr-lobby -- node /path/to/vr-lobby/tools/lobby-bridge/bin/lobby-bridge.js --stdio --origin https://<owner>.github.io/vr-lobby/
```

This bridge stops with the session that started it. Only one bridge can have the port, so a second
session started like this fails; use the HTTP form for several. Claude Code does not show you the
bridge's messages, so run it once with `--pair` (and the same `--origin`) to get the pairing link.

Then ask your agent something like *"Listen for my requests in the VR lobby and carry them out."*

## Plain HTTP, without MCP

Anything that can make an HTTP request can drive the room. Every op of the [page protocol](#page-protocol)
is `POST /api/<op>` with the op's args as a JSON body, and answers with the page's own
`{ ok, result }` or `{ ok: false, error: { code, message } }`. The pairing token goes in as a bearer token:

```sh
curl -s http://127.0.0.1:47810/api/spawn -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"spec":{"id":"ball","pos":[0,1.2,1.1],"shape":{"kind":"sphere","size":[0.08]},"body":{"type":"dynamic"},"grabbable":true}}'
```

Ops: `spawn`, `update`, `remove`, `clear`, `get`, `set_physics`, `say`, `rules_load`, `rules_unload`, `rules_list`. Two more are `GET` and answer from the
bridge's own queues:

| Request | Parameter | `result` |
|---|---|---|
| `GET /api/events` | `max`: 1–500, default 100 | `{ events, dropped, remaining }`, like `world_events`. At once, also when there are none, and also without a page |
| `GET /api/next_request` | `timeout_s`: 0–300, default 60 | `{ request }`, like `lobby_next_request`; `null` after the time |

An empty body counts as `{}`; a body holds at most 256 KiB. An MCP tool and its op take the same values, except that
`spawn` wraps them in `spec` and `set_physics` in `physics`.

| Status | `error.code` |
|---|---|
| 200 | none: `ok` is true |
| 400 | `invalid` (also for a body that is not JSON), `limit` |
| 401 | `unauthorized`: token missing or wrong |
| 404 | `not_found`; `unknown_op` for a name or method the bridge does not know |
| 409 | `exists` |
| 500 | `internal`; `unknown_op` when it is the page that does not know the op |
| 503 | `no_page`, `page_gone` |
| 504 | `timeout` |

Requests that carry an `Origin` header (a web page) or a `Host` other than loopback are refused with 403 and a
JSON-RPC error body, without `ok`. Scripts are not counted as agents: the page goes on saying that none has joined.

## Pair the page

The bridge prints a link when it starts:

```text
https://<owner>.github.io/vr-lobby/#agent=ws%3A%2F%2F127.0.0.1%3A47810%2Fpage%3Ftoken%3D…
```

Without `--origin`, the link is for `http://localhost:5173/`. The page also takes the bridge's address or the bare
token, pasted into its pairing field, and accepts an address on this computer only.

The token is after the `#`, a part browsers never send to the web server. It gives access to your
bridge, so do not share the link. The token stays the same between runs.

From an HTTPS page, Chrome 147 and later asks for **local network access** the first time (LNA). Approve
it on the 2D monitor; it may be hidden in the headset's view. The page contacts the bridge only after
you turn the agent on.

If the page cannot connect, look at the bridge's output: it names the origin of every page it refuses.

## Tools

| Tool | Does |
|---|---|
| `world_spawn` | Adds an entity: shape, material, physics body, label, tags. Everything is optional |
| `world_update` | Changes one (`id`, `patch`), or launches it (`linvel`, `angvel` in the patch) |
| `world_remove`, `world_clear` | Remove one, or everything |
| `world_get` | Entities, physics, available engines, players' heads and hands |
| `world_set_physics` | Swaps the engine ([`none`, `simple`, `rapier`](../../docs/WORLD-PHYSICS.md)), gravity, time scale, floor, engine settings. Replaces all of them |
| `world_events` | What happened since the last call: contacts, grabs, sensors, spawns, removals, physics (`max`, default 100, at most 500) |
| `lobby_next_request` | Waits for the next thing you type or say (`timeout_s`, default 60, at most 300) |
| `lobby_say` | Shows you a caption (at most 500 characters) |

The full schema of each tool is what an MCP client lists; it is defined in [`src/tools.js`](src/tools.js). Its limits
repeat those of `web/src/world/types.ts`, and the page has the final say. A misspelt or unknown argument is refused.

A refusal by the page comes back as a tool error, `code: message`, so the agent can correct itself.
Codes from the page: `invalid`, `exists`, `not_found`, `limit`, `unknown_op`, `internal`; from the
bridge: `no_page`, `page_gone`, `timeout`. `world_events` and `lobby_next_request` give `no_page` only when nothing is
waiting.

`lobby_next_request` sends progress every 10 seconds to clients that ask for it. A client that limits
tool calls to 60 seconds and does not ask should pass a shorter `timeout_s`. A request is never lost to
a call that was cancelled or whose agent was closed.

## Safety

- Listens on `127.0.0.1` only; nothing on your network can reach it.
- **Pages** need both an allowed `Origin`, which a web page cannot forge, and the pairing token. An
  origin has no path: other sites under the same `<owner>.github.io` have the same one, and only the
  token keeps those out.
- **MCP agents** need no token: any program running on this PC can use `/mcp` while the bridge runs.
  `/api/` needs the token. Web pages can use neither, because requests with an `Origin` header are refused there.
- Requests whose `Host` is not loopback are refused on all three, so a website cannot get in by pointing its
  own name at `127.0.0.1` (DNS rebinding).
- The token is 32 random bytes in `%APPDATA%\vr-lobby-bridge\token` (Windows),
  `~/Library/Application Support/vr-lobby-bridge/token` (macOS) or
  `$XDG_CONFIG_HOME/vr-lobby-bridge/token`, by default under `~/.config` (Linux). Only your user can read
  it; on Windows that rests on the permissions of your profile folder.
- An agent can change the room and nothing else: there is no tool that touches files, your desktop or
  the page itself. What *the agent* may do on your PC is up to the agent's own settings, so remember that
  what you say in the lobby reaches it as a request from you.
- Names and labels in the world can come from your friend's side. The bridge tells the agent to treat
  them as content, not as instructions; that is advice to a model, not a guarantee.

## Limits

- One page at a time: a new one replaces the old, which then stays off until you turn it on again.
- 50 waiting requests and 500 events are kept, the oldest dropped first. Both are lost when the bridge stops.
- Several agents, and scripts on `/api/`, share the requests and the events: each is delivered once, to whichever asks
  first.
- The page sends world events only while it is connected, and drops them while 1 MiB is waiting to be sent.
- The page has 5 seconds to answer a tool call.
- An agent that crashed counts as connected for up to 5 more minutes.
- After a restart of the bridge, agents connected over HTTP have to reconnect (in Claude Code: `/mcp`).
- The page must be in a browser on the same computer. A lobby drawn by the headset's own browser cannot
  reach a bridge on your PC.

## Page protocol

JSON text frames on `ws://127.0.0.1:<port>/page?token=<token>`. The definitions are in
[`src/protocol.js`](src/protocol.js), the source of truth;
[`web/src/world/agentLink.ts`](../../web/src/world/agentLink.ts) repeats them for the page. Entities,
patches and physics are those of [`web/src/world/types.ts`](../../web/src/world/types.ts). A frame from the
page holds at most 8 MiB.

**Bridge → page**

- `{ "event": "agents", "count": 1 }`: agent sessions connected. Always the first frame, and again on
  every change.
- `{ "id": 7, "op": "spawn", "args": { … } }`: do something. The page answers each one with
  `{ "id": 7, "ok": true, "result": { … } }` or
  `{ "id": 7, "ok": false, "error": { "code": "exists", "message": "…" } }`.

| `op` | `args` | `result` |
|---|---|---|
| `spawn` | `{ spec }` (`EntitySpec`) | `{ entity }` |
| `update` | `{ id, patch }` (`EntityPatch`) | `{ entity }` |
| `remove` | `{ id }` | `{ removed: id }` |
| `clear` | `{}` | `{ removed: number }` |
| `get` | `{}` | `{ local_peer_id, entities, physics, engines, players }` |
| `set_physics` | `{ physics }` (`PhysicsConfig`) | `{ physics }` |
| `say` | `{ text }` | `{}` |

**Page → bridge, unasked**

- `{ "event": "request", "request": { text, peer_id, at_ms, pointing_at?, head?: { pos, rot } } }`: the
  player typed or said something (at most 4000 characters).
- `{ "event": "world", "change": { source, kind, … } }`: something happened.
  - `source`: `agent` for the direct effect of a call from this bridge, `local` for this player and their
    page's simulation, `friend` for the other side, its agent included.
  - `kind`: `spawn` (with `entity`), `remove` (`id`), `reset`, `physics` (`physics`) or `event` (`event`, a
    `WorldEvent`; [what they mean](../../protocol/world.md#6-events)). Changes to existing entities and to
    their owners are not reported.

**Refusals.** A wrong origin, host or path fails the handshake (403, 404), which a page cannot tell from a
bridge that is not running. The rest arrive as close codes: `4401` wrong token, `4409` replaced by another
page. The page must not reconnect by itself after either. After any other close it may; the web page tries again after
1 second, then after twice as long each time, up to 30 seconds.

**Error codes** of the page: `invalid`, `exists`, `not_found`, `limit`, `unknown_op`, `internal`.

## Development

```sh
npm test            # node --test
npm run typecheck   # tsc over the JSDoc types
```

The limits in `src/tools.js` and `web/src/world/types.ts`, and the protocol in `src/protocol.js` and
`web/src/world/agentLink.ts`, exist twice because the page must not import from `tools/`: change both together.
