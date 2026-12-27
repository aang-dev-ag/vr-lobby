# Lobby bridge (Experimental)

> **Experimental (outside core v1 milestones):** Part of the [agent world](../../docs/AGENT-WORLD.md).
> Tested with a simulated page and a real MCP client; **not yet tried with a headset**, nor with a
> page served from GitHub Pages.

Lets your own AI agent (Claude Code, or anything else that speaks MCP) build things in the lobby
while you are in it: spawn a ball, change the gravity, read what you ask for, answer with a caption.

The bridge is a small program on your PC. The agent talks to it over MCP; your lobby page connects to
it over a WebSocket on `127.0.0.1`. It holds no world of its own: every tool call is passed to your
page, which carries it out and shares the result with your friend's page as usual.

```text
 agent ──MCP──► lobby-bridge ◄──ws://127.0.0.1:47810/page── your lobby page ══► friend's page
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
| `--port 47810` | Port on `127.0.0.1` |
| `--origin <address>` | Lobby page that may connect; repeat for several. A full page address is fine: only its origin counts, and the rest is used for the pairing link. **Replaces** the defaults, which are `localhost` and `127.0.0.1` on ports 5173 (dev) and 4173 (preview) |
| `--stdio` | Speak MCP on stdin/stdout, for agents that start the bridge themselves. The HTTP endpoint is there too |
| `--pair` | Print the pairing link and exit (goes to stderr, like all messages) |
| `--new-token` | Make a new pairing token; pages paired before have to be paired again |
| `--config-dir <dir>` | Where the token is kept |

## Add it to Claude Code

With the bridge running:

```sh
claude mcp add --transport http vr-lobby http://127.0.0.1:47810/mcp
```

Any number of agents can share one bridge this way. Or let Claude Code start it:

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
  -d '{"spec":{"id":"ball","pos":[0,1.2,0],"shape":{"kind":"sphere","size":[0.08]},"body":{"type":"dynamic"},"grabbable":true}}'
```

Ops: `spawn`, `update`, `remove`, `clear`, `get`, `set_physics`, `say`. Two more are `GET`:
`/api/events?max=100` returns and drains recent world events, and `/api/next_request?timeout_s=60` waits
for the next thing the player asked. Requests that carry an `Origin` header (a web page) are refused.

## Pair the page

The bridge prints a link when it starts:

```text
https://<owner>.github.io/vr-lobby/#agent=ws%3A%2F%2F127.0.0.1%3A47810%2Fpage%3Ftoken%3D…
```

The token is after the `#`, a part browsers never send to the web server. It gives access to your
bridge, so do not share the link. The token stays the same between runs.

From an HTTPS page, Chrome 147 and later asks for **local network access** the first time (LNA). Approve
it on the 2D monitor; it may be hidden in the headset's view. The page contacts the bridge only after
you turn the agent on.

If the page cannot connect, look at the bridge's output: it names the origin of every page it refuses.

## Tools

| Tool | Does |
|---|---|
| `world_spawn` | Adds an entity: shape, material, physics body, label, tags |
| `world_update` | Changes one, or launches it (`linvel`, `angvel`) |
| `world_remove`, `world_clear` | Remove one, or everything |
| `world_get` | Entities, physics, available engines, players' heads and hands |
| `world_set_physics` | Swaps the engine (`none`, `simple`, `rapier`), gravity, time scale |
| `world_events` | What happened since the last call: contacts, grabs, sensors, spawns, removals |
| `lobby_next_request` | Waits for the next thing you type or say (`timeout_s`, default 60, at most 300) |
| `lobby_say` | Shows you a caption (at most 500 characters) |

A refusal by the page comes back as a tool error, `code: message`, so the agent can correct itself.
Codes from the page: `invalid`, `exists`, `not_found`, `limit`, `unknown_op`, `internal`; from the
bridge: `no_page`, `page_gone`, `timeout`.

`lobby_next_request` sends progress every 10 seconds to clients that ask for it. A client that limits
tool calls to 60 seconds and does not ask should pass a shorter `timeout_s`. A request is never lost to
a call that was cancelled or whose agent was closed.

## Safety

- Listens on `127.0.0.1` only; nothing on your network can reach it.
- **Pages** need both an allowed `Origin`, which a web page cannot forge, and the pairing token. An
  origin has no path: other sites under the same `<owner>.github.io` have the same one, and only the
  token keeps those out.
- **Agents** need no token: any program running on this PC can use `/mcp` while the bridge runs.
  Web pages cannot, because requests with an `Origin` header are refused there.
- Requests whose `Host` is not loopback are refused on both, so a website cannot get in by pointing its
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
- Several agents share the requests and events: each goes to one of them.
- The page has 5 seconds to answer a tool call.
- An agent that crashed counts as connected for up to 5 more minutes.
- After a restart of the bridge, agents connected over HTTP have to reconnect (in Claude Code: `/mcp`).
- The page must be in a browser on the same computer. A lobby drawn by the headset's own browser cannot
  reach a bridge on your PC.

## Page protocol

JSON text frames on `ws://127.0.0.1:<port>/page?token=<token>`. The definitions are in
[`src/protocol.js`](src/protocol.js), the source of truth;
[`web/src/world/agentLink.ts`](../../web/src/world/agentLink.ts) repeats them for the page. Entities,
patches and physics are those of [`web/src/world/types.ts`](../../web/src/world/types.ts).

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
- `{ "event": "world", "change": { source, kind, … } }`: something happened. `source` is `agent`, `local`
  or `friend`. `kind` is `spawn` (with `entity`), `remove` (`id`), `reset`, `physics` (`physics`) or
  `event` (`event`, a `WorldEvent`). Changes to existing entities are not reported.

**Refusals.** A wrong origin, host or path fails the handshake (403, 404), which a page cannot tell from a
bridge that is not running. The rest arrive as close codes: `4401` wrong token, `4409` replaced by another
page. The page must not reconnect by itself after either.

## Development

```sh
npm test            # node --test
npm run typecheck   # tsc over the JSDoc types
```
