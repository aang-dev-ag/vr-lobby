# Agent World — guide

How to use the [agent world](AGENT-WORLD.md): the part for [a player](#for-a-player) gets an AI agent into the
room, the part for [an agent or its author](#for-an-agent-or-its-author) says how to build there, and the
[worked examples](#worked-examples) go from a ball to a game with a score.

> **Experimental.** Built on 2026-12-27. Tested with unit tests, a real MCP SDK client and a fake page. **Not
> yet used on a headset, over a real connection between two machines, or with Claude Code itself.**
> The page side was checked once in headless Chromium with two tabs and the real bridge, driven through its
> plain HTTP API: pairing, spawning, both physics engines, throwing, typed requests and captions worked.

---

## For a player

You need the lobby open in a browser **on the PC where your agent runs**, Node 20.3 or newer, and an agent that
speaks MCP, such as Claude Code. Your friend needs nothing: they see and can grab what your agent builds.

### 1. Start the bridge

```sh
cd tools/lobby-bridge
npm ci
node bin/lobby-bridge.js --origin https://<owner>.github.io/vr-lobby/
```

Put your own lobby address after `--origin`. Leave the option out for a lobby from `pnpm dev` or
`pnpm preview`. Naming an origin **replaces** those defaults, so to use both, repeat the option for each. All
options: [bridge README](../tools/lobby-bridge/README.md#install-and-run).

The bridge prints its address, a pairing token and a pairing link. Keep its window open: it is where problems
are explained.

### 2. Pair the page and turn the agent on

1. Open the pairing link, or press **AI Agent** at the bottom of the page and paste the link or just the token
   into the pairing field. The browser remembers it. **Do not share the link**: it gives access to your bridge.
2. Press **Turn agent on**. The page contacts nothing on your PC before you do.
3. The first time, Chrome may ask whether the site may use your **local network**. Allow it. In VR the question
   may be hidden; look at the monitor.

The page stays on for your next visits until you turn it off.

### 3. Connect your agent

With the bridge running, for Claude Code:

```sh
claude mcp add --transport http vr-lobby http://127.0.0.1:47810/mcp
```

Or let Claude Code start the bridge itself, over stdio. Then skip step 1, and run the bridge once with `--pair`
and the same `--origin` to see the pairing link, because Claude Code hides what the bridge prints:

```sh
claude mcp add vr-lobby -- node /path/to/vr-lobby/tools/lobby-bridge/bin/lobby-bridge.js --stdio --origin https://<owner>.github.io/vr-lobby/
```

Use the first form if more than one session or agent is to join. Any other MCP client: give it the Streamable
HTTP address `http://127.0.0.1:47810/mcp` (no token), or the command above for stdio.

Then tell the agent: *"Listen for my requests in the VR lobby and carry them out."* It has to be told, since
nothing starts an agent by itself.

### 4. Ask for something

Type into the request box and press **Send** or Enter, for example *"put a red ball on a stand between us"*. If
the mouse rested on an object shortly before, or you hold or point at one in VR, the agent is told which, so
*"make this one bigger"* works. Its answer appears as a caption for a few seconds, on the page and in VR.
There is no speech input yet: requests are typed.

Grabbable objects can be picked up and thrown by either of you: point and squeeze, or reach out and take them;
with a mouse, drag. The line at the bottom of the drawer shows how many objects there are and which physics
engine runs. **Clear world** removes everything, for both of you.

### What the status line means

| It says | Meaning |
|---|---|
| Not paired | The page has no token yet: step 2 |
| Off | Paired; the page contacts nothing |
| Connecting | Waiting for the bridge, or for you to allow local network access |
| Connected, no agent | The bridge is fine; no MCP client has joined it. Requests wait there, up to 50. A script on [plain HTTP](#plain-http) is not counted |
| Connected with *n* agents | Ready. An agent that crashed is still counted for up to about 5 minutes |
| Wrong pairing token | The page has given up until you paste the current token |
| Bridge not reachable | No answer. The page keeps trying, at most 30 seconds apart |
| Off here: another lobby tab … | The bridge serves one page, and another took over. Turn the agent on to take it back |

### If it does not work

A browser does not tell a page *why* a local connection failed. "Not reachable" can be any of the first three
rows, and only **the bridge's window** tells them apart.

| The bridge's window | Cause | What to do |
|---|---|---|
| Is not there, or shows an error | Not running | Start it. "Port 47810 is taken" means that another one runs already: use that one |
| `Refused a page from "https://…"` | Wrong origin | Restart it with `--origin` and the address it names |
| Shows nothing new | The browser blocked the attempt, or the page is on another computer | Allow local network access in the site's settings (the icon left of the address). A lobby drawn by the headset's own browser cannot reach a bridge on your PC |
| `Refused a page with a wrong pairing token.` | Old token | Paste the token it printed at the start. `--new-token` makes the earlier one invalid |
| `Lobby page connected.` | The page is fine | Look at the agent: is the server listed under `/mcp` in Claude Code? After a restart of the bridge it has to reconnect there |

If the agent is connected and does not react, it is probably not listening: tell it to again. If objects appear
and hang in the air, the world line shows why: the engine may still be loading, or be `none`.

### Turning it off

Press **Turn agent off**, or stop the bridge with Ctrl-C. What was built stays in the room until somebody clears
it. To take the bridge away from the agent: `claude mcp remove vr-lobby`.

What an agent can reach, and what it cannot: [security model](AGENT-WORLD.md#8-security-model). In short, it can
only change the room through the bridge, but **what you type in the lobby reaches it as an instruction**, with the
permissions it has on your PC.

---

## For an agent, or its author

### Where things are

Metres, +Y up, floor at `y = 0`. Rotations are unit quaternions `[x, y, z, w]`; `[0, 0, 0, 1]` is none, and
`[0, 0.7071, 0, 0.7071]` is 90° about +Y. A position is the **centre** of the shape: a box 0.2 m high that stands on
the floor has `y = 0.1`.

**Ask with `world_get` where the players are**, as they can walk about. Where they start, facing −Z with their eyes
at 1.5 m:

| | Host | Guest | Shared screens |
|---|---|---|---|
| Side by side (the usual layout) | `x = -0.62, z = 1.95` | `x = 0.62, z = 1.95` | near `x = ±1.05, y = 1.5, z = -0.35` |
| Facing inwards | `x = -0.78, z = 1.72` | `x = 0.78, z = 1.72` | near `x = ±1.25, y = 1.54, z = -0.55` |

So:

- Within reach of both: `x` from -0.3 to 0.3, `z` from 1 to 1.3, `y` from 0.8 to 1.4.
- A target to throw at: `z` from -1 to -4, low or between the screens.
- **There is no furniture.** A dynamic body falls to the floor unless something of yours holds it up. The game
  table, which players can switch on at the same place (top at `y = 0.92`, around `z = 1.2`), is only a picture
  to the physics; things fall through it.

`world_get` returns `local_peer_id` (your player: 0 is the host, 1 the guest), `entities`, `physics`, `engines` and
`players`, with poses in the same room coordinates as entities:

```json
{
  "local": {
    "peer_id": 0,
    "name": "Host",
    "head": { "pos": [-0.62, 1.5, 1.95], "rot": [0, -0.07, 0, 0.998] },
    "hands": { "left": null, "right": { "pos": [-0.4, 1.1, 1.6], "rot": [0, 0, 0, 1] } }
  },
  "remote": null
}
```

A hand is `null` while it is not tracked, as always outside VR; `remote` is `null` until the friend is there.

### Tools

| MCP tool | HTTP op | Minimal arguments (MCP) |
|---|---|---|
| `world_spawn` | `spawn` | `{"shape":{"kind":"sphere","size":[0.08]}}` |
| `world_update` | `update` | `{"id":"ball","patch":{"linvel":[0,3,0]}}` |
| `world_remove` | `remove` | `{"id":"ball"}` |
| `world_clear` | `clear` | `{}`: removes **everything**, the friend's things too |
| `world_get` | `get` | `{}` |
| `world_set_physics` | `set_physics` | `{"engine":"simple","gravity":[0,-9.81,0]}` |
| `world_events` | `GET events` | `{}`, or `{"max":100}` |
| `lobby_next_request` | `GET next_request` | `{}`, or `{"timeout_s":50}` |
| `lobby_say` | `say` | `{"text":"Done."}`, at most 500 characters |

Over HTTP the arguments of two ops are wrapped: `spawn` takes `{"spec": …}` and `set_physics` takes
`{"physics": …}`. All fields and their ranges: [protocol/world.md](../protocol/world.md#entity).

Four things that surprise:

- **A component is replaced whole.** Updating `material` with only a `color` drops the `opacity` it had. Repeat
  what you want to keep. `null` removes a component; leaving it out changes nothing.
- **Physics are replaced whole too.** Leaving out `time_scale` sets it back to 1. `engine` and `gravity` are
  required every time.
- **Without a `body` an entity is decoration**: nothing collides with it. With `grabbable` it can still be picked
  up, and stays where it is let go of.
- `linvel` and `angvel` work in `world_update` only, not when spawning, and only on `dynamic` bodies.

Give entities ids of your own (`goal`, `block-a1`). You can then refer to them without looking them up, and a
second agent sees what they are.

### Plain HTTP

For scripts and platforms without MCP. The token is what the bridge printed. On Linux it is also in
`~/.config/vr-lobby-bridge/token`; for other systems see
[Safety](../tools/lobby-bridge/README.md#safety).

```sh
TOKEN=$(cat ~/.config/vr-lobby-bridge/token)
BRIDGE=http://127.0.0.1:47810/api
api() { curl -s "$BRIDGE/$1" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d "$2"; }
ask() { curl -s "$BRIDGE/$1" -H "Authorization: Bearer $TOKEN"; }
```

`api` makes a POST with a JSON body, `ask` a GET:

```sh
api get '{}'
api set_physics '{"physics":{"engine":"simple","gravity":[0,-9.81,0]}}'
api spawn '{"spec":{"id":"ball","pos":[0,1.2,1.1],"shape":{"kind":"sphere","size":[0.08]},"body":{"type":"dynamic"},"grabbable":true}}'
api update '{"id":"ball","patch":{"linvel":[0,3,0]}}'
api say '{"text":"Catch!"}'
api remove '{"id":"ball"}'
api clear '{}'
ask 'events?max=100'
ask 'next_request?timeout_s=60'
```

The answer is `{"ok":true,"result":…}` or `{"ok":false,"error":{"code":…,"message":…}}`.

### Listening for requests

Call `lobby_next_request` in a loop. It waits until the player asks for something and then returns:

```json
{ "request": { "text": "make this one blue", "peer_id": 0, "at_ms": 1798351200000, "pointing_at": "ball", "head": { "pos": [-0.62, 1.5, 1.95], "rot": [0, 0, 0, 1] } } }
```

or `{"request": null}` when nothing came within `timeout_s` (default 60, at most 300). That is not an error: call it
again. For each request: look (`world_get`) if you need to, act, say in a sentence what you did (`lobby_say`), listen
again.

- **Your client may give up first.** Many MCP clients end a tool call after a fixed time, often 60 seconds. The
  bridge sends progress every 10 seconds to a client that asks for it, which keeps some of them waiting. If calls
  fail with a timeout, pass a smaller `timeout_s`, such as 50. A request is not lost to a call that ended early.
- `pointing_at` and `head` can be missing. The entity can be gone by the time you act.
- If several agents are connected, each request goes to only one of them.

### Reading events

`world_events` returns what happened since the last call and forgets it:

```json
{
  "events": [
    { "source": "local", "kind": "event", "event": { "name": "release", "id": "ball", "peer_id": 0, "data": { "vx": 0.1, "vy": 2, "vz": -4 } } },
    { "source": "local", "kind": "event", "event": { "name": "enter", "id": "goal", "other": "ball" } }
  ],
  "dropped": 0,
  "remaining": 0
}
```

- `kind` is `event`, `spawn`, `remove`, `reset` or `physics`. **Updates are not reported**: they are mostly motion.
- `source` is `agent` (a call from the bridge, perhaps your own), `local` (your player or their page's
  simulation) or `friend`.
- For `enter` and `leave`, `id` is the sensor and `other` what went in or out. For `contact`, `id` is the moving body.
  The full table, with the exceptions, is in [protocol/world.md](../protocol/world.md#6-events).
- It does not wait. Call it about twice a second while a game runs. The bridge keeps 500 events, and a collapsing
  tower makes hundreds of `contact`s; `dropped` above 0 means that you missed some.
- Several agents share the events, and each event goes to only one of them. If two agents have to follow the same
  game, let one of them keep the rules.
- **With the engine `none` there are no `contact`, `enter` or `leave` events.** `grab` and `release` still come.

### Errors

A refusal is a tool error of the form `code: message`; over HTTP it has a status as well. The message says what to
change.

| Code | HTTP | Meaning | What to do |
|---|---|---|---|
| `invalid` | 400 | A field is missing, unknown or out of range, or the engine is not there | Correct what the message names |
| `limit` | 400 | The room has 256 entities, or the message is over 16 KiB | Remove something first |
| `exists` | 409 | The id is taken | Update that entity, or choose another id |
| `not_found` | 404 | No entity with that id; a player may have removed it | `world_get` |
| `no_page` | 503 | No lobby page is connected | Ask the player to turn the agent on, then try again |
| `page_gone` | 503 | The page closed or reloaded before it answered | `world_get`, then decide whether to repeat |
| `timeout` | 504 | No answer within 5 seconds: the page is busy or its tab is frozen | It may still be done: `world_get` before repeating |
| `unknown_op` | 404 | HTTP only: no such op, or a GET where a POST is needed | Check the name. From an old page (500): reload it |
| `unauthorized` | 401 | HTTP only: wrong or missing token | Send the current token |
| `internal` | 500 | The page failed | A fault in the lobby: report it |

Over MCP, input that the tool's schema already rules out is refused by the bridge with the schema's own message
instead of a code. Over HTTP, a request with an `Origin` header gets 403 with a body of another form.

### Limits, and what is not possible yet

The room holds 256 entities, together with the friend's. Positions are within 30 m of the origin; a dynamic body that
leaves that space or falls below −5 m is put back near the middle. The rest is in
[protocol/world.md](../protocol/world.md#entity) and, for queues and timeouts, in the
[bridge README](../tools/lobby-bridge/README.md#limits).

You cannot yet:

- load models, textures or sounds: build from the six primitives, colours and labels;
- run code in the room: rules run in your own loop, over `world_events`, which is fast enough for scores and turns
  and not for reflexes;
- hear speech, or speak: requests are typed, answers are captions;
- see the room: there are no screenshots; use `world_get`;
- join bodies with hinges or ropes, or move players.

---

## Worked examples

Each example is a file in [`tools/lobby-bridge/examples/`](../tools/lobby-bridge/examples/README.md), quoted here in
full. A step is an HTTP op and its arguments; over MCP, `spec` and `physics` are the arguments themselves. To try one,
with the bridge running and the page connected:

```sh
cd tools/lobby-bridge
node examples/run-example.js examples/01-ball.json
```

The examples use different ids and can be run one after another in the same room. Running one twice ends with
`exists`; clear the world first.

### 1. A ball to throw

```json
{
  "title": "A ball to throw",
  "steps": [
    { "op": "set_physics", "args": { "physics": { "engine": "simple", "gravity": [0, -9.81, 0] } } },
    { "op": "spawn", "args": { "spec": { "id": "stand", "pos": [0, 0.45, 1.1], "shape": { "kind": "box", "size": [0.3, 0.9, 0.3] }, "material": { "color": "#59636e" }, "body": { "type": "fixed" } } } },
    { "op": "spawn", "args": { "spec": { "id": "ball", "pos": [0, 0.98, 1.1], "shape": { "kind": "sphere", "size": [0.08] }, "material": { "color": "#ff4444" }, "body": { "type": "dynamic", "mass": 0.3, "restitution": 0.8 }, "grabbable": true, "tags": ["ball"] } } }
  ]
}
```

The ball needs something to lie on, so there is a stand of type `fixed`: nothing moves it, everything collides with
it. The ball's centre is at the top of the stand (0.9) plus its radius (0.08). `restitution` is how much it bounces.
Grab it, throw it, and `world_events` has a `grab` and a `release`.

To launch it yourself:

```json
{ "op": "update", "args": { "id": "ball", "patch": { "pos": [0, 1.3, 0.8], "linvel": [0, 2.5, -4], "angvel": [0, 0, 0] } } }
```

### 2. A goal that keeps score

```json
{
  "title": "A goal with a score board",
  "steps": [
    { "op": "spawn", "args": { "spec": { "id": "post-left", "pos": [-0.65, 0.5, -1.5], "shape": { "kind": "box", "size": [0.1, 1, 0.1] }, "body": { "type": "fixed" } } } },
    { "op": "spawn", "args": { "spec": { "id": "post-right", "pos": [0.65, 0.5, -1.5], "shape": { "kind": "box", "size": [0.1, 1, 0.1] }, "body": { "type": "fixed" } } } },
    { "op": "spawn", "args": { "spec": { "id": "goal", "pos": [0, 0.5, -1.5], "shape": { "kind": "box", "size": [1.2, 1, 0.3] }, "material": { "color": "#44cc88", "opacity": 0.25 }, "body": { "type": "fixed", "sensor": true } } } },
    { "op": "spawn", "args": { "spec": { "id": "score", "pos": [0, 1.2, -1.5], "label": { "text": "0", "size": 0.2 } } } }
  ]
}
```

The goal is a **sensor**: it stops nothing and reports what enters and leaves. It is of type `fixed` so that it stays
in place, and see-through so that players can aim at it. The posts are ordinary bodies. `score` has a label and no
shape: floating text.

Now throw the ball from example 1. The goal reports `{"name":"enter","id":"goal","other":"ball"}`. Keeping score is a
loop over the events, here [`keep-score.js`](../tools/lobby-bridge/examples/keep-score.js):

```js
for (;;) {
  const { events } = await api('events?max=500');
  const before = score;
  for (const change of events) {
    if (change.kind !== 'event') continue; // a spawn, a removal, …
    const { name, id, other } = change.event;
    if (name === 'grab') held.add(id);
    else if (name === 'release') held.delete(id);
    else if (name === 'enter' && id === 'goal' && !held.has(other)) score++;
  }
  if (score !== before) await api('update', { id: 'score', patch: { label: { text: String(score), size: 0.2 } } });
  await wait(0.5);
}
```

- A ball that a player carries through the goal enters it as well; `held` keeps that from counting.
- The `label` is replaced whole, so `size` is repeated.
- Run it with `node examples/keep-score.js`. It takes the events out of the shared queue, so no other agent sees
  them while it runs.
- If the players take turns, `peer_id` in the `release` before the `enter` says who threw.

### 3. A tower of blocks

```json
{
  "title": "A tower of blocks",
  "steps": [
    { "op": "set_physics", "args": { "physics": { "engine": "rapier", "gravity": [0, -9.81, 0] } } },
    { "op": "spawn", "args": { "spec": { "id": "table", "pos": [-1.4, 0.35, 0.6], "shape": { "kind": "box", "size": [0.6, 0.7, 0.6] }, "material": { "color": "#59636e" }, "body": { "type": "fixed" } } } },
    { "op": "spawn", "args": { "spec": { "id": "block-a1", "pos": [-1.4, 0.75, 0.5], "shape": { "kind": "box", "size": [0.3, 0.1, 0.1] }, "material": { "color": "#e0a458" }, "body": { "type": "dynamic", "mass": 0.2, "restitution": 0 }, "grabbable": true, "tags": ["block"] } } },
    { "op": "spawn", "args": { "spec": { "id": "block-a2", "pos": [-1.4, 0.75, 0.7], "shape": { "kind": "box", "size": [0.3, 0.1, 0.1] }, "material": { "color": "#e0a458" }, "body": { "type": "dynamic", "mass": 0.2, "restitution": 0 }, "grabbable": true, "tags": ["block"] } } },
    { "op": "spawn", "args": { "spec": { "id": "block-b1", "pos": [-1.5, 0.85, 0.6], "shape": { "kind": "box", "size": [0.1, 0.1, 0.3] }, "material": { "color": "#6fa8dc" }, "body": { "type": "dynamic", "mass": 0.2, "restitution": 0 }, "grabbable": true, "tags": ["block"] } } },
    { "op": "spawn", "args": { "spec": { "id": "block-b2", "pos": [-1.3, 0.85, 0.6], "shape": { "kind": "box", "size": [0.1, 0.1, 0.3] }, "material": { "color": "#6fa8dc" }, "body": { "type": "dynamic", "mass": 0.2, "restitution": 0 }, "grabbable": true, "tags": ["block"] } } },
    { "op": "spawn", "args": { "spec": { "id": "block-c1", "pos": [-1.4, 0.95, 0.5], "shape": { "kind": "box", "size": [0.3, 0.1, 0.1] }, "material": { "color": "#e0a458" }, "body": { "type": "dynamic", "mass": 0.2, "restitution": 0 }, "grabbable": true, "tags": ["block"] } } },
    { "op": "spawn", "args": { "spec": { "id": "block-c2", "pos": [-1.4, 0.95, 0.7], "shape": { "kind": "box", "size": [0.3, 0.1, 0.1] }, "material": { "color": "#e0a458" }, "body": { "type": "dynamic", "mass": 0.2, "restitution": 0 }, "grabbable": true, "tags": ["block"] } } }
  ]
}
```

`rapier` is a full rigid-body engine, which stacks need. It is downloaded the first time a room uses it; until it is
there, the old engine keeps running. The blocks are placed so that they just touch: blocks that overlap at the start
push each other apart. `restitution` 0 keeps them from bouncing, and the tag `block` lets you find them all in
`world_get`.

Throw the ball from example 1 at it: it keeps working, because the swap of the engine leaves everything in place.

### 4. Zero gravity, slow motion and back

```json
{
  "title": "Zero gravity, slow motion and back",
  "steps": [
    { "op": "spawn", "args": { "spec": { "id": "drifter", "pos": [0.3, 1.3, 0.6], "shape": { "kind": "torus", "size": [0.12, 0.04] }, "material": { "color": "#b48ce0" }, "body": { "type": "dynamic" }, "grabbable": true } } },
    { "op": "set_physics", "args": { "physics": { "engine": "simple", "gravity": [0, 0, 0] } } },
    { "op": "update", "args": { "id": "drifter", "patch": { "linvel": [-0.1, 0.05, 0], "angvel": [0.5, 1, 0] } } },
    { "op": "set_physics", "args": { "physics": { "engine": "simple", "gravity": [0, -9.81, 0], "time_scale": 0.2 } }, "wait_s": 6 },
    { "op": "set_physics", "args": { "physics": { "engine": "simple", "gravity": [0, -9.81, 0] } }, "wait_s": 5 }
  ]
}
```

`wait_s` makes the runner wait before a step, so that there is time to look. A ring starts to fall and gravity is
switched off; a push makes it drift and turn. Six seconds later gravity returns at a fifth of normal speed, and
after five more, time runs normally.

- These are changes to the whole room: every loose body floats, not only the ring. For a single one, set
  `gravity_scale` to 0 in its `body`.
- `time_scale` 0 freezes the simulation. Players can still pick things up.
- To keep the engine of example 3, write `"engine": "rapier"` in these steps.

### 5. A board game

```json
{
  "title": "A noughts-and-crosses board",
  "steps": [
    { "op": "set_physics", "args": { "physics": { "engine": "none", "gravity": [0, -9.81, 0] } } },
    { "op": "spawn", "args": { "spec": { "id": "board", "pos": [0, 0.91, 1.1], "shape": { "kind": "box", "size": [0.48, 0.02, 0.48] }, "material": { "color": "#2f3b4a" } } } },
    { "op": "spawn", "args": { "spec": { "id": "line-1", "pos": [-0.08, 0.922, 1.1], "shape": { "kind": "box", "size": [0.008, 0.005, 0.46] } } } },
    { "op": "spawn", "args": { "spec": { "id": "line-2", "pos": [0.08, 0.922, 1.1], "shape": { "kind": "box", "size": [0.008, 0.005, 0.46] } } } },
    { "op": "spawn", "args": { "spec": { "id": "line-3", "pos": [0, 0.922, 1.02], "shape": { "kind": "box", "size": [0.46, 0.005, 0.008] } } } },
    { "op": "spawn", "args": { "spec": { "id": "line-4", "pos": [0, 0.922, 1.18], "shape": { "kind": "box", "size": [0.46, 0.005, 0.008] } } } },
    { "op": "spawn", "args": { "spec": { "id": "nought-1", "pos": [-0.32, 0.93, 1.02], "shape": { "kind": "torus", "size": [0.04, 0.01] }, "material": { "color": "#6fa8dc" }, "grabbable": true, "tags": ["piece", "nought"] } } },
    { "op": "spawn", "args": { "spec": { "id": "nought-2", "pos": [-0.32, 0.93, 1.18], "shape": { "kind": "torus", "size": [0.04, 0.01] }, "material": { "color": "#6fa8dc" }, "grabbable": true, "tags": ["piece", "nought"] } } },
    { "op": "spawn", "args": { "spec": { "id": "cross-1", "pos": [0.32, 0.94, 1.02], "shape": { "kind": "box", "size": [0.07, 0.04, 0.07] }, "material": { "color": "#e06666" }, "grabbable": true, "tags": ["piece", "cross"] } } },
    { "op": "spawn", "args": { "spec": { "id": "cross-2", "pos": [0.32, 0.94, 1.18], "shape": { "kind": "box", "size": [0.07, 0.04, 0.07] }, "material": { "color": "#e06666" }, "grabbable": true, "tags": ["piece", "cross"] } } }
  ]
}
```

With `none` nothing falls, rolls or gets knocked over: a piece stays where it is put, even in the air. The pieces
need no `body`, only `grabbable`. The two of each kind here are a start; spawn more as the game goes on.

There are no collisions to detect a move with, so follow the players' hands: wait for a `release`, read the piece's
`pos` with `world_get`, and put it on the nearest square:

```json
{ "op": "update", "args": { "id": "nought-1", "patch": { "pos": [0, 0.93, 1.1], "rot": [0, 0, 0, 1] } } }
```

The nine squares are at `x` -0.16, 0 and 0.16 and `z` 0.94, 1.1 and 1.26. If a move is not allowed, put the piece back
and say why with `lobby_say`.

### 6. A house, a crate and a chime from files

```json
{
  "title": "A house, a crate and a chime from files",
  "steps": [
    { "op": "asset_put", "args": { "file": "assets/house.glb" } },
    { "op": "asset_put", "args": { "file": "assets/planks.png" } },
    { "op": "asset_put", "args": { "file": "assets/chime.wav" } },
    { "op": "spawn", "args": { "spec": { "id": "plinth", "pos": [0.9, 0.4, 0.4], "shape": { "kind": "box", "size": [0.5, 0.8, 0.5] }, "material": { "color": "#59636e" }, "body": { "type": "fixed" } } } },
    { "op": "spawn", "args": { "spec": { "id": "house", "pos": [0.9, 0.98, 0.4], "shape": { "kind": "box", "size": [0.24, 0.32, 0.24] }, "model": { "asset": "7774a6eb49c5ab90152885d15233fb55f134b2f23d98ec59e0eea2a0ef8c110d", "scale": 0.2, "offset": [0, -0.16, 0] }, "body": { "type": "dynamic", "mass": 0.5, "restitution": 0 }, "grabbable": true } } },
    { "op": "spawn", "args": { "spec": { "id": "crate", "pos": [-0.9, 0.2, 0.4], "shape": { "kind": "box", "size": [0.4, 0.4, 0.4] }, "material": { "texture": "63a3e0bc8135c2eda5f3367a0f2e8b67fec11d76e9f4b3859897f423579df7c5", "roughness": 0.9 }, "sound": { "asset": "3069359a5d9ad806a998c57a6fc1e08a0d1d8250a10f50f6767172262220a30a", "volume": 0.6 }, "body": { "type": "dynamic", "mass": 2 }, "grabbable": true } } },
    { "op": "play_sound", "args": { "id": "crate" }, "wait_s": 2 }
  ]
}
```

An `asset_put` step uploads a file and gets back its hash, which the next steps use. Over MCP that is
`world_upload_asset` with the file's absolute `path`; over HTTP, `POST /api/asset` with the file as the body. The hash
is that of the file's contents, so it can be written down here.

The house is 1.6 m high with its origin at its feet: `scale` makes it 0.32 m, and `offset` puts its feet at the bottom
of the box that it collides with.

### 7. A goal that keeps score by itself

```json
{
  "title": "A goal that keeps score by itself",
  "steps": [
    { "op": "set_physics", "args": { "physics": { "engine": "simple", "gravity": [0, -9.81, 0] } } },
    { "op": "spawn", "args": { "spec": { "id": "hoop-stand", "pos": [0.45, 0.45, 1], "shape": { "kind": "box", "size": [0.3, 0.9, 0.3] }, "material": { "color": "#59636e" }, "body": { "type": "fixed" } } } },
    { "op": "spawn", "args": { "spec": { "id": "hoop-ball", "pos": [0.45, 0.98, 1], "shape": { "kind": "sphere", "size": [0.08] }, "material": { "color": "#ffb020" }, "body": { "type": "dynamic", "mass": 0.3, "restitution": 0.8 }, "grabbable": true, "tags": ["hoop-ball"] } } },
    { "op": "spawn", "args": { "spec": { "id": "hoop", "pos": [1.6, 0.6, -1.4], "shape": { "kind": "box", "size": [1.2, 1.2, 0.3] }, "material": { "color": "#44cc88", "opacity": 0.25 }, "body": { "type": "fixed", "sensor": true } } } },
    { "op": "spawn", "args": { "spec": { "id": "hoop-score", "pos": [1.6, 1.4, -1.4], "label": { "text": "0", "size": 0.2 } } } },
    { "op": "rules_load", "args": {
      "name": "hoop-game",
      "vars": { "score": 0, "held": false },
      "rules": [
        { "when": { "event": "grab", "id": "hoop-ball" }, "do": [ { "set": { "held": true } } ] },
        { "when": { "event": "release", "id": "hoop-ball" }, "do": [ { "set": { "held": false } } ] },
        { "when": { "event": "enter", "id": "hoop", "other_tag": "hoop-ball" },
          "if": [ { "var": "held", "op": "==", "value": false } ],
          "do": [
            { "add": { "score": 1 } },
            { "update": { "id": "hoop-score", "patch": { "label": { "text": "{score}", "size": 0.2 } } } },
            { "reset": "{other}" },
            { "emit": { "name": "goal", "id": "{other}" } }
          ] },
        { "when": { "event": "goal" },
          "if": [ { "var": "score", "op": ">=", "value": 5 } ],
          "do": [
            { "say": "Five goals! Starting again from zero." },
            { "set": { "score": 0 } },
            { "update": { "id": "hoop-score", "patch": { "label": { "text": "0", "size": 0.2 } } } }
          ] }
      ]
    } }
  ]
}
```

The game of example 2 without a loop: the **rules** run in the player's page and react within a frame. The board changes
and the ball is back on its stand before the players have seen it land. `held` keeps a ball that is carried through from
counting. `{score}` stands for the variable, `{other}` for what went into the goal. `rules_list` shows the variables
and what went wrong; `rules_unload` ends the game.

### 8. Planets that move by a script

```json
{
  "title": "Planets that move by a script",
  "steps": [
    { "op": "set_physics", "args": { "physics": { "engine": "none", "gravity": [0, 0, 0] } } },
    { "op": "spawn", "args": { "spec": { "id": "orbit-sun", "pos": [0, 1.2, 0.8], "shape": { "kind": "sphere", "size": [0.08] }, "material": { "color": "#ffcc33", "emissive": "#aa7700" }, "label": { "text": "Take a planet", "size": 0.05 } } } },
    { "op": "spawn", "args": { "spec": { "id": "orbit-one", "pos": [0.2, 1.2, 0.8], "shape": { "kind": "sphere", "size": [0.02] }, "material": { "color": "#c0a080" }, "body": { "type": "kinematic" }, "grabbable": true, "tags": ["planet"] } } },
    { "op": "spawn", "args": { "spec": { "id": "orbit-two", "pos": [0.32, 1.2, 0.8], "shape": { "kind": "sphere", "size": [0.03] }, "material": { "color": "#6fa8dc" }, "body": { "type": "kinematic" }, "grabbable": true, "tags": ["planet"] } } },
    { "op": "spawn", "args": { "spec": { "id": "orbit-three", "pos": [0.48, 1.2, 0.8], "shape": { "kind": "sphere", "size": [0.04] }, "material": { "color": "#e06666" }, "body": { "type": "kinematic" }, "grabbable": true, "tags": ["planet"] } } },
    { "op": "rules_load", "args": { "name": "orbit", "vars": { "grabs": 0 }, "script": "const SUN = world.get('orbit-sun').pos;\nconst held = new Set();\n\nworld.on('tick', ({ dt }) => {\n  for (const { id, pos } of world.entities('planet')) {\n    if (held.has(id)) continue;\n    const x = pos[0] - SUN[0];\n    const z = pos[2] - SUN[2];\n    const radius = Math.max(0.15, Math.hypot(x, z));\n    // The further out, the slower, as with real planets.\n    const angle = Math.atan2(z, x) + dt * 0.25 / radius ** 1.5;\n    // One that was put down somewhere else drifts back to the height of the sun.\n    const y = pos[1] + (SUN[1] - pos[1]) * Math.min(1, dt);\n    world.setPose(id, [SUN[0] + radius * Math.cos(angle), y, SUN[2] + radius * Math.sin(angle)]);\n  }\n});\n\nworld.on('grab', async ({ id }) => {\n  if (!world.get(id)?.tags?.includes('planet')) return;\n  held.add(id);\n  world.vars.grabs++;\n  await world.update('orbit-sun', { label: { text: `${world.vars.grabs} grabbed`, size: 0.05 } });\n});\n\nworld.on('release', ({ id }) => held.delete(id));\n" } }
  ]
}
```

With the engine `none` nothing moves by itself, so all motion here is the script's: it moves the `kinematic` planets on
every `tick` with `world.setPose`. This is how to make physics of your own. The script reads as follows:

```js
const SUN = world.get('orbit-sun').pos;
const held = new Set();

world.on('tick', ({ dt }) => {
  for (const { id, pos } of world.entities('planet')) {
    if (held.has(id)) continue;
    const x = pos[0] - SUN[0];
    const z = pos[2] - SUN[2];
    const radius = Math.max(0.15, Math.hypot(x, z));
    // The further out, the slower, as with real planets.
    const angle = Math.atan2(z, x) + dt * 0.25 / radius ** 1.5;
    // One that was put down somewhere else drifts back to the height of the sun.
    const y = pos[1] + (SUN[1] - pos[1]) * Math.min(1, dt);
    world.setPose(id, [SUN[0] + radius * Math.cos(angle), y, SUN[2] + radius * Math.sin(angle)]);
  }
});

world.on('grab', async ({ id }) => {
  if (!world.get(id)?.tags?.includes('planet')) return;
  held.add(id);
  world.vars.grabs++;
  await world.update('orbit-sun', { label: { text: `${world.vars.grabs} grabbed`, size: 0.05 } });
});

world.on('release', ({ id }) => held.delete(id));
```

Take a planet out of its orbit and put it down elsewhere: it goes on from there.
