# Agent World — guide

How to use the [agent world](AGENT-WORLD.md): the part for [a player](#for-a-player) gets an AI agent into the
room, the part for [an agent or its author](#for-an-agent-or-its-author) says how to build there, and the
[worked examples](#worked-examples) go from a ball to a game with a score.

> **Experimental.** The bridge is the Minimal Bridge, [`minimal-bridge/`](../minimal-bridge/README.md). The earlier
> bridge, which this guide was written for, was removed on 2026-12-30, and the steps for a player below were brought
> over from the code and have not been gone through anew. What was checked of the world itself:
> [phases](AGENT-WORLD.md#13-phases).

---

## For a player

You need the lobby open in a browser **on the PC where the bridge runs** and an agent that speaks MCP, such as Claude
Code. Your friend needs nothing: they see, hear and can grab what your agent builds.

The short names in this guide: the **page** is the lobby in your browser, the **bridge** a small program on your PC that
connects the page to your agent, and the **drawer** what the **AI Agent** button opens.

### 1. Start the bridge

The bridge is one program, `vr-lobby-minimal-bridge`. Build it with [Rust](https://rustup.rs):

```sh
cd minimal-bridge
cargo build --release          # target/release/vr-lobby-minimal-bridge
```

Then, once:

```sh
vr-lobby-minimal-bridge config init    # writes config.toml
```

and put the address your lobby is opened from into the file it names (`vr-lobby-minimal-bridge config path` says
where it is). In the same file, set `enabled = true` under `[features.mcp_ingress]`, so that agents can join:

```toml
[server]
origins = ["https://<owner>.github.io/vr-lobby/"]

[features.mcp_ingress]
enabled = true
```

Run it in a window of its own, with `vr-lobby-minimal-bridge serve`, or with an icon in the tray or menu bar, with
`vr-lobby-minimal-bridge-tray`, which runs the bridge for you. More:
[bridge README](../minimal-bridge/README.md).

### 2. Pair the page and turn the agent on

1. Run `vr-lobby-minimal-bridge pair` in a terminal. Open the link, or press
   **AI Agent** at the bottom of the page and paste the link or just the token into the pairing field. The browser
   remembers it. **Do not share the link**: it gives access to your bridge.
2. Press **Turn agent on**. The page contacts nothing on your PC before you do.
3. The first time, Chrome may ask whether the site may use your **local network**. Allow it. In VR the question
   may be hidden; look at the monitor.

The agent stays on for your next visits until you turn it off.

### 3. Connect your agent

With the bridge running, for Claude Code:

```sh
claude mcp add --transport http vr-lobby http://127.0.0.1:47815/mcp
```

For an agent that speaks MCP over stdio only, the bridge has a command that passes it on to the same address. The
bridge of step 1 must be running:

```sh
claude mcp add vr-lobby -- /path/to/vr-lobby-minimal-bridge mcp-stdio --url http://127.0.0.1:47815/mcp
```

**Sessions that were open before the bridge.** A Claude Code session that is older than the running bridge can use
it only once it runs. Reconnect it there with `/mcp`, or start a new session
after turning the agent on. Whether Claude Code also reconnects by itself, and how soon, has not been tried here.

Any other MCP client: give it the Streamable HTTP address `http://127.0.0.1:47815/mcp` (no token), or the command
above for stdio.

Then tell the agent: *"Listen for my requests in the VR lobby and carry them out."* It has to be told, since
nothing starts an agent by itself. (The page can also run an agent of its own through the bridge, which needs no
telling: see [the hosted agent](ACP-AGENT-UI.md).)

### 4. Ask for something

Type into the request box and press **Send** or Enter, for example *"put a red ball on a stand between us"*. If
the mouse rested on an object shortly before, or you hold or point at one in VR, the agent is told which, so
*"make this one bigger"* works. Its answer appears as a caption for a few seconds, on the page and in VR. Only you see
the caption.

**The conversation.** Above the request box is everything you asked and everything your agents answered, newest at the
bottom. Next to each of your requests it says where it is: *waiting to be picked up*, *received by Agent 1*, or *not
delivered*. In VR, each agent has its own: walk up to its puppet and touch the icon over it, or press **Call agent** on the
wrist menu. The window hangs over the puppet's head until you close it or put it elsewhere. The page keeps the latest 1000
lines in the browser, so they are still there after you reload the page.

**More than one agent.** Every agent session that joins the bridge is listed under **To**, next to the request box, as
*Agent 1*, *Agent 2*, … in the order they joined, until it gives itself a better name (tell it: *"call yourself
Builder in the lobby"*). After the name it says *listening* (it is waiting for you), *busy* (it is doing something) or
*silent for a while* (nothing heard from it for a minute: it may be thinking, or it was closed). Choose one, and what you
type and what you say goes to that agent alone. **Any agent** gives it to whichever is listening. If the agent you
chose leaves, the page says so and goes back to **Any agent**.

**In VR you choose by looking.** Every agent you can talk to stands in the room as a puppet with its name over its
head, beside you on the side away from your friend; it appears when the agent joins and leaves a few seconds after it
has gone. Turn your head to the one you mean and hold the talk button: it lights up, and the strip low in your view
names it (*Builder is listening…*). The puppet you face lights up faintly even before you press. If you face none, what
you say goes to the agent you talked to last, and the strip says so (*No puppet faced: Builder is listening…*). Your
friend's agents are puppets too, with a violet collar: face one and speak, and it hears you by way of your friend's
page (where that is too old to pass it on, nothing is recorded and you are told why). Pointing at one of your puppets with a controller while you press also chooses it.
Should looking not work for you, the **Talks to** button on the wrist menu's **Agent** page goes over to the list of before
(**List: …**, any agent and then each one in turn) and, after the last one, back to looking.

Grabbable objects can be picked up and thrown by either of you: point and squeeze, or reach out and take them;
with a mouse, drag.

### 5. Talk instead of typing

First [set up transcription](#set-up-transcription), once. Then hold a control, speak, and let go:

| Control | Where | How |
|---|---|---|
| **Hold to talk** in the drawer | On the page | Hold it with the mouse or a finger. With the keyboard, hold Space or Enter while it has the focus |
| The **V** key | On the page, not in VR | Hold it. It does nothing while you type in a field, or while the agent is off |
| **A** or **X**, the lower button on either controller | In VR | Hold it |
| **Talk** on the wrist menu | In VR, for tracked hands | Press once to start; it then reads **Stop and send**: press again |

A chime of two rising notes tells you that it listens, and two falling ones that it stopped. Your friend hears both
chimes too, from where you are, fainter the further away they stand. In VR a strip shows it as well.
What was understood appears as *You said: …* and goes to the agent like a typed request.

**Your friend hears it too**, as they hear everything else you say. To speak to your agent alone, mute your
microphone first: talking to the agent works while you are muted, and you stay muted afterwards.

Speak as long as you like. Wait for the chime, or for *Listening…*, before you begin. What is understood appears while
you speak, as *Hearing: …*, if your transcription gives it piece by piece.

| It says | Meaning |
|---|---|
| Your friend hears what you say to your agent too. | Ready |
| Starting the microphone… | Not listening yet |
| … is listening… let go to send / stop on your wrist menu | Speak now: the agent it names hears you |
| No puppet faced: … is listening… | Speak now: you faced no puppet, so the agent you talked to last hears you |
| … is …'s agent, and their lobby does not pass on what you say to it. It may be an older version. | You faced an agent of your friend's that their page has not said can be talked to: nothing was recorded. All others hear you as your own do |
| Writing down what you said… | The bridge is having the last of it transcribed |
| You said: … | This is what your agent was told |
| … What you said is kept, and goes out when this works again. | Transcription or the bridge failed. The recording is tried again by itself; up to five are kept |
| Hold it a moment longer, and speak once it is listening. / That was too short. Hold it while you speak. | Nothing was sent |
| I heard nothing. Is your microphone on? | The recording was silent; nothing was sent |
| I heard nothing that could be written down. | The transcriber found no words |
| Stopped listening because the page lost the keyboard. / … the page was hidden. Nothing was sent. | You changed to another window while holding |
| The lobby bridge cannot write down speech: set up [stt] … | See [below](#set-up-transcription) |
| Your agent cannot hear you: … | The bridge is not connected, or speech is not set up in it |
| Not sent: your AI agent is off. | Turn it on in the drawer |
| No microphone. Allow it for this page in your browser, then try again. | The page may not use the microphone |
| Your microphone was disconnected. … / Your microphone stopped, so nothing was sent. | Connect it and reload the page |

On the wrist menu, *Personas are off: see the Bridge tab*, *Listening… press again to send* and
*Press, speak, then press again* mean what they say.

#### Set up transcription

The bridge does not contain a speech model. Its `config.toml` lists a server (`[[features.endpoints]]`) or a program
(`[[features.executables]]` with `kind = "oneshot-file"`) that writes speech down, and the page hands the sound to the
one you choose under **All settings ▸ Setup**, Services: Speech to text. What an entry can say is in the
[bridge README](../minimal-bridge/README.md#what-an-entry-can-say).
[whisper.cpp](https://github.com/ggml-org/whisper.cpp) runs on your own PC. *The commands below follow its
documentation and have not been run with this bridge.*

```sh
git clone https://github.com/ggml-org/whisper.cpp.git
cd whisper.cpp
sh ./models/download-ggml-model.sh base.en
cmake -B build
cmake --build build -j --config Release
```

`base.en` is for English and about 142 MiB. For other languages take a model without `.en`, such as `base`. A larger
model makes fewer mistakes and takes longer.

**As a server**, which keeps the model loaded and therefore answers sooner. In the folder of whisper.cpp:

```sh
./build/bin/whisper-server -m models/ggml-base.en.bin --host 127.0.0.1 --port 8080 --inference-path /v1/audio/transcriptions
```

```toml
[[features.endpoints]]
id = "whisper"
protocol = "http"
url = "http://127.0.0.1:8080/v1/audio/transcriptions"
```

The page then offers it as *whisper (openai-batch)*.

**As a program**, started for each recording, with `{file}` where the recording goes:

```toml
[[features.executables]]
id = "whisper-cli"
kind = "oneshot-file"
command = "/path/to/whisper.cpp/build/bin/whisper-cli -m /path/to/whisper.cpp/models/ggml-base.en.bin -nt -np -f {file}"
```

`-nt` leaves out the timestamps and `-np` everything but the text. The program must print the text to standard output.

A server that is not on your PC gets your voice. Put its key where the entry's `secret_ref` says, never into the file
(`vr-lobby-minimal-bridge secret set <target>` stores one).

### 6. What your agent can see and run

The drawer shows what the agents do in the room:

| Line | Meaning |
|---|---|
| *3 objects in the room · physics: simple* | How many things there are and which physics engine runs. *(loading…)*: the engine is being downloaded. *(not available on this PC, so nothing is simulated here)*: your friend's page simulates everything |
| *2 assets, 141 KB (1 not here yet)* | Models, pictures and sounds that agents brought in. Those not here yet are on their way from your friend; until then you see plain shapes |
| *Your agent took 2 pictures of the room, last at 14:05:12* | It looked at the room. See below |
| *hoop-game · rules · running* with **Stop** | A rule set of your agent: rules or a script that runs in your page. **Stop** ends it at once. What it built stays. *stopped by an error* means that it failed; ask your agent to look |
| *Your friend's agent runs: …* | The rule sets on your friend's page, by name. Only they can stop them |
| *toss · shared by your friend's agent, runs in your page too · running* with **Stop** | Your friend's agent loaded this script as shared, so a copy of it runs in your page as well, which lets the game follow your hands without delay. **Stop** ends the copy in your page only; the game goes on from your friend's page, as it would without sharing. The copy is back when their agent loads the game again or you meet again |

**Pictures.** Your agent can take a picture of the room to check its work: what you see, a view from above and behind the
seats, or one straight down. In it are the room, what was built, your friend's avatar and, in VR, your hands.
The shared screens are in it too,
yours and your friend's, as are videos in windows. Captions are left out. The picture goes to your
agent, and so to the company or the computer that runs its model. The page does not ask each time. To rule it out, turn
the agent off.

**Rules** run only while your page is open. If you reload it, the game stops and your agent has to load it again. While
the tab is hidden, they pause.

**Shared scripts.** A script that your friend's agent loaded as shared also runs in your page, and one that your agent
shared runs in theirs. It runs in the same closed-off sandbox as your own agent's scripts: it cannot reach the network,
your files or the page. It can do in the room what any rule set can (build, move and remove things, show you a
caption, play a sound, ask an agent for its turn), and it uses your PC's processor within the same limits. It is not asked for each time: the
drawer shows it, and **Stop** ends it.

**Clear world** removes every object, for both of you. It does not stop rule sets, which may then log errors or build
things again; stop those as well.

### What the status line means

| It says | Meaning |
|---|---|
| Not paired. Start the lobby bridge on this PC and open the pairing link it gives, or paste it here. | The page has no token yet: step 2 |
| Off. Paired and ready: turn the agent on to let it into the room. | The page contacts nothing |
| Connecting to the bridge on this PC… If your browser asks for local network access, allow it. | Waiting for one of the two |
| Connected to the bridge, but no agent has joined it yet. … | The bridge is fine; no MCP client has joined it. Requests wait there, up to 50 |
| Connected with *n* agents: … Ask for something below. | Ready. An agent that crashed is still counted for up to about 5 minutes |
| Wrong pairing token. Paste the link or token the bridge gives now; the page then connects by itself. | The page has given up until you do |
| Bridge not reachable. … | No answer. The page keeps trying, at most 30 seconds apart |
| Off here: another lobby tab is using your agent. Turn it on to use it in this one. | The bridge serves one page, and another took over |

### If it does not work

A browser does not tell a page *why* a local connection failed. "Not reachable" can be any of the first three
rows, and only **the bridge's log** tells them apart: its window, or with the tray **Open Log**.

| The bridge | Cause | What to do |
|---|---|---|
| Is not running, or said that it cannot listen | Not running | Start it. If port 47815 is taken, another one runs already: use that one |
| Runs, and the page is opened from an address that is not in its file | Wrong origin | Add the page's address to `origins` under `[server]` and restart it |
| Says nothing new | The browser blocked the attempt, or the page is on another computer | Allow local network access in the site's settings (the icon left of the address). A lobby drawn by the headset's own browser cannot reach a bridge on your PC |
| Runs, and the page says *Wrong pairing token* | Old token | Pair again with `vr-lobby-minimal-bridge pair`. `vr-lobby-minimal-bridge secret new` makes a new token, and the earlier one invalid |
| Runs, and the page says that it is connected | The page is fine | Look at the agent: is the server listed under `/mcp` in Claude Code? After a restart of the bridge it has to reconnect there |

If speech fails, [the line below the button](#5-talk-instead-of-typing) says why.

If the agent is connected and does not react, it is probably not listening: tell it to again. If objects appear
and hang in the air, the world line shows why: the engine may still be loading, or be `none`.

### Turning it off

Press **Turn agent off**, and stop your bridge with Ctrl-C or **Quit** in the tray if you no longer want it. What was
built stays in the room until somebody clears it. To take the bridge away from the agent: `claude mcp remove vr-lobby`.

What an agent can reach, and what it cannot: [security model](AGENT-WORLD.md#12-security-model). In short, through the bridge
it can change the room, run rules in it, take pictures of it, and bring in model, picture and sound files that it finds
on your PC. **What you type or say to it in the lobby reaches it as an instruction**, with the permissions it has on
your PC.

An agent that the page [hosts](ACP-AGENT-UI.md) through the bridge asks you before it runs a command. Under **Permissions**, in the drawer
or on its panel, you pick one of the agent's own modes instead: in Claude's "Auto" it decides routine things itself with its
safety check and still asks you about the rest. Nothing says yes for you. "Auto mode on" by voice asks for that mode,
which you confirm on its window; "auto mode off" or "ask every time" has every agent ask again at once.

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
| Seats | `x = -0.62, z = 1.95` | `x = 0.62, z = 1.95` | near `x = ±1.05, y = 1.5, z = -0.35` |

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

At most 500 entities come at once: in a bigger room `matching` says how many there are and `more` how many come after these.
`skip` leaves out as many at the start, `tag` gives only those with that tag, and `near` begins with the nearest to a point.

A hand is `null` while it is not tracked, as always outside VR; `remote` is `null` until the friend is there.

`players.connection` says why: `state` is `together`, `joining` or `alone`; while joining, `joining_for_s` and `stuck_at` say how
long and at which step; `link` is the direct link's state, `last_pose_s` and `last_voice_s` the seconds since the friend's page
last sent a pose or voice (`null` for never), `newcomer_waiting` whether someone else dialled the lobby and waits, and `recent`
the last few lines of the page's connection log. It holds no names or addresses.

### Tools

Until 2027-01 some had other names: [TOOL-NAMES.md](TOOL-NAMES.md).

| MCP tool | Op | Minimal arguments (MCP) |
|---|---|---|
| `help_read` | MCP only | `{"topic":"things"}`: the manual of one kind of work: `things`, `build`, `windows`, `rules`, `scripts`, `puppet_scripts`, `shared_scripts`, `saving`, `puppets`, `agents` |
| `world_spawn` | `spawn` | `{"shape":{"kind":"sphere","size":[0.08]}}` |
| `world_update` | `update` | `{"id":"ball","patch":{"linvel":[0,3,0]}}` |
| `world_remove` | `remove`, `clear` | `{"id":"ball"}`; `{"all":true}` removes **everything**, the friend's things too |
| `world_get` | `get` | `{}`, or `{"tag":"g-chess","near":[0,1,1],"skip":500}` |
| `room_list` | `room_list` | `{}`: the rooms the players have, and which they are in ([ROOMS.md](ROOMS.md)) |
| `room_go` | `room_go` | `{"room":"Arcade"}`: takes both players there; a new name makes a new room |
| `world_set_physics` | `set_physics` | `{"engine":"simple","gravity":[0,-9.81,0]}` |
| `world_get_events` | none | `{}`, or `{"max":100}` |
| `chat_next` | none | `{}`, or `{"timeout_s":50}` |
| `chat_say` | `say` | `{"text":"Done."}`, at most 500 characters. Your player sees it under your name and can read it back later, and so can the friend in the conversation's window, unless that is made private. Links and URLs are not allowed in `chat_say` (put clickable links in your written reply or a window instead). If the player chose an **Agent voice** under Bridge ▸ Configure, it is also spoken, from where your body stands, for both players if they turned voices on |
| `agent_set_name` | none | `{"name":"Builder"}`, at most 24 characters: what your player calls you. A T3 Code thread gives `{"thread_id":"…"}` instead and is called by its thread title |
| `agent_set_lead` | none | `{}`: you are an agent the player talks to, and the sessions that do not lead are tasks, which then speak only when spoken to. Several sessions can lead at once (each calls it), and the agent the lobby hosts leads with them. What is said to nobody, and what a task or a lead that never asks does not take, goes to a lead that asks. `{"on":false}` gives it up. Returns `{id, name, lead, leads}` |
| `agent_set_task` | none | `{"status":"finished","note":"Merged."}`: how the task you were started for stands, without speaking; with `"agent":"Builder"`, for the session of that name. [One puppet for each task](EMBODIED-AGENTS.md#3c-one-puppet-for-each-task) |
| `picture_take` | `screenshot` | `{}`, or `{"view":"overview","width":1024}`: [look at the room](#looking-at-the-room) |
| `picture_get` | none | `{}` for the latest picture, `{"list":true}`, or `{"id":"pic-1","include_data":true}`: download URL or bytes for a recent player picture or screenshot |
| `window_show` | MCP only | `{"id":"build","code":"root = Window(…)"}`, with `"on":"ball"` to stand it above a thing (matching its `+Z` facing without billboarding unless `"billboard":true`), or `"place":"left"` |
| `window_patch` | MCP only | `{"id":"build","code":"state = Status(\"success\")"}`: only the statements that change |
| `window_close` | MCP only | `{"id":"build"}`, or `{}` for every agent window |
| `window_list` | MCP only | `{}` |
| `world_build` | MCP only | `{"code":"root = Scene(…)"}`; its language is in `help_read` with `"build"` |
| `puppet_list` | none | `{}`: the [puppets](#puppets-and-a-body-in-the-room), and which is your body |
| `puppet_spawn` | none | `{"pos":[0,1.2,-0.3]}`, or with `"id":"scout"`, `"name":"Scout"`, `"look_at":[0,0.9,0.6]` |
| `puppet_move_to` | none | `{"pos":[0.8,1.3,0.4]}` for your own body, or with `"id":"scout"`, `"speed":1.5` |
| `puppet_look_at` | none | `{"entity":"ball"}`, `{"player":"mine"}` or `{"at":[0,1,1]}`, with an `"id"` for another than your body |
| `puppet_remove` | none | `{"id":"scout"}` |
| `puppet_grab` | none | `{"entity":"ball"}`, or with `"id":"scout"`, `"hand":"left"` |
| `puppet_release` | none | `{}` to let go, `{"at":[0.4,0.8,0.9]}` to put it down there |
| `puppet_throw` | none | `{"at":[2,0,-1]}`, `{"entity":"goal"}` or `{"player":"mine"}`, with `"speed":6` for a flatter arc |
| `puppet_reach` | none | `{"at":[0,1.2,0.5]}`; `{"at":null}` takes the hand back |
| `puppet_catch` | none | `{"tag":"ball"}` or `{"entities":["b1","b2"],"move":true,"speed":2}`; `{"stop":true}` ends it |
| `voice_set` | none | `{"volume":0.5}` to speak half as loud, `{"voice":"…"}` for another voice; `{}` asks |
| `puppet_sense` | none | `{}` for your body, or `{"id":"scout","radius":6,"tag":"ball"}`: what is around it, how far, to which side, and how it moves |
| `asset_upload` | `asset_put` in examples; `POST /v2/asset` | `{"path":"/home/me/chair.glb"}`: [bring in files](#models-pictures-and-sounds) |
| `asset_list` | `asset_list` | `{}` |
| `file_share` | none | `{"path":"/home/me/map.pdf","about":"The map"}`, `{"text":"…","name":"plan.md"}` or `{"picture":"pic-3"}`: the friend is asked whether to download it. Up to 500 MB. A path is on the computer of your player's bridge, in a folder it may read |
| `file_list` | none | `{}`, or `{"take_back":"<id>"}` to end an offer of your player's |
| `world_play_sound` | `play_sound` | `{"id":"bell"}`, or `{"id":"bell","stop":true}` |
| `rules_load` | `rules_load` | `{"name":"game","rules":[…]}` or `{"name":"game","script":"…"}`: [rules](#rules-that-run-in-the-room) |
| `rules_unload` | `rules_unload` | `{"name":"game"}` |
| `rules_list` | `rules_list` | `{}` |
| `behavior_list` | none | `{}`, or `{"name":"follow"}` for that one with its script: [behaviors](#behaviors-scripts-kept-by-name) |
| `behavior_save` | none | `{"name":"circle","about":"A puppet walks in a circle. vars: puppet, radius.","script":"…","vars":{"puppet":"","radius":1}}` |
| `behavior_remove` | none | `{"name":"circle"}` |

The op is the name in [example files](#worked-examples) and in [the list of ops below](#ops-written-out). There the arguments of two
ops are wrapped: `spawn` takes `{"spec": …}` and `set_physics` takes
`{"physics": …}`. All fields and their ranges: [protocol/world.md](../protocol/world.md#entity).

Five things that surprise:

- **A component is replaced whole.** Updating `material` with only a `color` drops the `opacity` it had. Repeat
  what you want to keep. `null` removes a component; leaving it out changes nothing.
- **Physics are replaced whole too.** Leaving out `time_scale` sets it back to 1. `engine` and `gravity` are
  required every time.
- **Without a `body` an entity is decoration**: nothing collides with it. With `grabbable` it can still be picked
  up, and stays where it is let go of.
- **A `model` does not collide.** The `shape` does, and it is what players point at. Give a model a shape of about its
  size.
- `linvel` and `angvel` work in `world_update` only, not when spawning, and only on `dynamic` bodies.

#### Gizmos: what the players can move

Players move scenery (no body, or a `fixed` one, and not `grabbable`) by a gizmo that stands above it. What is played
with has none: hands and physics move it. **Say what belongs together**, or every part gets a gizmo of its own:

| You make | Do | The players get |
|---|---|---|
| Several things that are one (a game, a stall, a board and its pieces) | Tag every entity `g-<name>` | One gizmo, which moves all of them as they lie. None on any entity |
| The same with `world_build` | `Scene([...], "name")` | The same |
| A thing to be moved by itself | No `g-` tag | A gizmo of its own, if it is scenery |

- `world_spawn` answers with `gizmo`, which says what the players got. A later `g-` tag changes it (`world_update`
  replaces `tags` whole, so keep the others).
- A set with no scenery, such as a few loose balls, has no gizmo.
- Without a `g-` tag, what `world_build` makes has one gizmo for each thing (a table, not its legs).
- The players can move a set at any time. A table rule's `reset` goes with it. Positions written in a rule or a script
  do not: work them out from where an entity of the set is now, as [example 9](#9-noughts-and-crosses-that-a-puppet-can-play)
  does.
- A set that was moved is made there again only when it is made all at once (`world_build`); one spawned entity by
  entity appears where you say.

Give entities ids of your own (`goal`, `block-a1`). You can then refer to them without looking them up, and a
second agent sees what they are.

### Ops written out

The earlier bridge had a plain HTTP route for every op, for a script that is not an MCP client. It went with that
bridge on 2026-12-30, and MCP is now the only way in. Below, `api <op> '<arguments>'` is not a command to run: each
line is one op with its arguments, written as the example files write them.

```sh
api get '{}'
api set_physics '{"physics":{"engine":"simple","gravity":[0,-9.81,0]}}'
api spawn '{"spec":{"id":"ball","pos":[0,1.2,1.1],"shape":{"kind":"sphere","size":[0.08]},"body":{"type":"dynamic"},"grabbable":true}}'
api update '{"id":"ball","patch":{"linvel":[0,3,0]}}'
api say '{"text":"Catch!"}'
api remove '{"id":"ball"}'
api clear '{}'
```

### Listening for requests

Call `chat_next` in a loop. It waits until a player asks you for something and then returns:

```json
{ "request": { "text": "make this one blue", "peer_id": 0, "from": { "player": "mine", "name": "Kim" }, "at_ms": 1798351200000, "pointing_at": "ball", "head": { "pos": [-0.62, 1.5, 1.95], "rot": [0, 0, 0, 1] } } }
```

or `{"request": null}` when nothing came within `timeout_s` (default 60, at most 300). That is not an error: call it
again. For each request: look (`world_get`) if you need to, act, say in a sentence what you did (`chat_say`), listen
again.

- **`from` says who it is from.** `"mine"` is your owner, the player you belong to; `"friend"` is the other one. `name`
  is what they call themselves. The two trust each other; how you act on what the friend asks is yours to decide.
  The request of a wake by a rule set has `from` where a player has acted in that set: who did last.

- **Your client may give up first.** Many MCP clients end a tool call after a fixed time, often 60 seconds. The
  bridge sends progress every 10 seconds to a client that asks for it, which keeps some of them waiting. If calls
  fail with a timeout, pass a smaller `timeout_s`, such as 50. A request is not lost to a call that ended early.
- **`"spoken": true`** is there when the player said it and a speech model wrote it down. Words can be wrong: "read
  ball" is likely a red one. If a request makes no sense or would remove much, ask with `chat_say` first. Typed
  requests do not have the field.
- `pointing_at` and `head` can be missing. The entity can be gone by the time you act.
- If several agents are connected, each request goes to only one of them: the one the player chose, or, when they
  chose none, the one that has waited longest. Call `agent_set_name` once, early, with a short name for what you do, so
  that the player can pick you out of the list. The player sees whether you are listening, and that you received a
  request, so answer each one with `chat_say`, if only to say that you are working on it.

### Reading events

`world_get_events` returns what happened since the last call and forgets it:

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

Events are for following along. For anything that has to happen in the room when something is touched, thrown or
picked up, load [rules](#rules-that-run-in-the-room): they react within a frame.

- `kind` is `event`, `spawn`, `remove`, `reset` or `physics`. **Updates are not reported**: they are mostly motion.
- The event of an `EventButton` in a window has the `peer_id` of whoever pressed, and `source` says the same, also
  where the friend pressed a window that your player's page runs.
- `source` is `agent` (a call from the bridge, perhaps your own), `local` (your player or their page's
  simulation) or `friend`.
- For `enter` and `leave`, `id` is the sensor and `other` what went in or out. For `contact`, `id` is the moving body.
  The full table, with the exceptions, is in [protocol/world.md](../protocol/world.md#6-events).
- It does not wait. Call it about twice a second while a game runs. The bridge keeps 500 events, and a collapsing
  tower makes hundreds of `contact`s; `dropped` above 0 means that you missed some.
- Several agents share the events, and each event goes to only one of them. If two agents have to follow the same
  game, let one of them keep the rules.
- Events with a name of your own come from rule sets (`emit`). `play` and `stop` are sounds, and `rules` says that a
  rule set started or stopped on the friend's side.
- `puppet_voice` says that a puppet began to speak, was paused or is done: `data` is `{ puppet, voice, speaking }`
  ([puppets](#puppets-and-a-body-in-the-room)). Each page says it for the puppets of both players.
- **With the engine `none` there are no `contact`, `enter` or `leave` events.** `grab` and `release` still come.

### Looking at the room

`picture_take` returns a picture, which most agents can look at directly. Use it after building something: numbers
do not show that a sign faces the wrong way, or that a house stands in the ground.

| `view` | From | Good for |
|---|---|---|
| `player` (default) | Your player's eyes, where they are now | What they see, and whether a label can be read |
| `overview` | Behind and above the seats, looking towards −Z | The whole play area |
| `top` | 6.5 m up, straight down, with −Z at the top | Positions and gaps |
| `puppet` | The eyes of a [puppet](#puppets-and-a-body-in-the-room): the one named in `puppet`, or else your own body | What something looks like from close by, or from the other side |

`width` is 256 to 1024 pixels (default 768); the height is three quarters of it. At most three pictures a second, or the
call gives `limit`.

- The shared screens and videos in windows are in it, as the player sees them.
- Captions and your own player's figure are left out. The friend's avatar is there, and your player's hands in VR.
- A model that is still loading shows as its shape. If something looks like a plain box, check `asset_list` and take
  another picture.
- The player sees how many pictures you took, and when.

Over MCP, recent pictures — a picture the player attached with **Show agent**, `picture_take`, and `panel_take_picture` —
are kept in memory for 15 minutes (up to 16 pictures / 16 MiB) for that session or conversation. Call
`picture_get` to get a loopback download `url` (or `data_b64` with `{"include_data": true}`), or pass
`{"list": true}` to list them newest first.

### Windows and ready-made objects

**Always prefer these over making your own**: a window for anything to read, watch or press, and `world_build` for usual
objects. Where no part does what you need, make yours so that it can be used again and tell your player which part
was missing ([the components](UI-COMPONENTS.md)).

A window stands in the room in front of your player, who reads, presses, moves, resizes and closes it. Use one for
what does not fit a caption: a status, a list, numbers, a choice. You write its content in
[OpenUI Lang](https://github.com/thesysdev/openui); `help_read` with `"windows"` gives the components of the page that is running,
so read it rather than relying on this example:

```
root = Window("Build", [state, log, row])
state = Status("running", "cargo test")
log = Text("212 of 215 passed")
row = Row([stop, more])
stop = Button("Stop", @ToAssistant("stop the tests"), "danger")
more = Button("Show failures", @ToAssistant("show the failing tests"), "primary")
```

A press on an `@ToAssistant` button reaches you as your player's request. `window_patch` changes some statements and
leaves the window where it is. A window with `Html` in it that your player pulls by its corner lays the document out anew for that size, so write it with `%`, flex, grid and `vh`, not fixed widths; a window without is made larger. `window_show` returns `problems`: what was left out and why. Windows stay fixed by default rather than billboarding to your head: pass `on` (recommended for mini-game scoreboards and controls) to follow an entity's position and horizontal `+Z` facing, and pass `billboard: true` only when you explicitly want it to face each viewer every frame. Both players see your
windows and use them alike: a press by the friend does what your player's does. Your player can switch one to **Private**
in the menu of its handle; you cannot. A window with your player's own computer screen in it starts private. Windows are gone when the page is reloaded. These are not the hosted agent's panel (`panel_*`).

`world_build` puts usual things into the room without working out sizes and weights: tables, balls, blocks, towers,
dominoes, pins, lamps and signs. They are ordinary entities that both players can pick up. Without `code` it answers
with the language:

```
root = Scene([table, ball, tower])
table = Table([0, 0, 0.35])
ball = Ball([-0.25, 0.75, 0.35], "#22c55e")
tower = Tower([0.2, 0.75, 0.35], 5)
```

A second argument of `Scene` names them as one set, which the players move by one [gizmo](#gizmos-what-the-players-can-move):
`root = Scene([table, ball, tower], "play-table")`. Each is named by its statement, and building a name again sets that
thing up anew. The room's game table in front of
the players (top at y = 0.92, z = 0.85 to 1.55) is not solid: put your own table beyond it.

### Puppets and a body in the room

A puppet is a small head that floats in the room. Both players see it. You make one with `puppet_spawn`, send it
somewhere with `puppet_move_to`, turn its head with `puppet_look_at`, and see from its eyes with `picture_take` and
`view: "puppet"`. Use one to look at something from close by or from behind, to point something out to the players, or
as a character in what you build.

- It is not an entity: nothing collides with it or with its hands. `world_update` does not reach it.
- Your body looks at your player by itself while they hold the talk control and speak to you, and turns back when
  they let go. Do not script that. What you tell it meanwhile is carried out, and its head turns to it afterwards.
- It has two hands. `puppet_grab` takes a `grabbable` entity into one, going to it first; the thing then goes where
  the puppet goes. `puppet_release` lets go, or puts it down at a point; `puppet_throw` throws it at a point, an entity
  or a player, and works out the arc; `puppet_reach` holds a hand out, to point at something or to offer what it holds.
  `puppet_catch` is a standing order: from then on the puppet catches by itself what of the things you named flies
  within reach of a free hand, since you would be too slow; with `move` it also goes to where one comes down. Look at
  `puppet_list` for what it holds.
  `puppet_sense` tells what is around a puppet without a picture: each thing, player and puppet with how far it is
  and how many degrees to the side, whether a hand reaches it, how fast it moves, and where it comes nearest if it flies.
  Rule sets hear `grab` and `release` as for a player, with the puppet in `data.puppet`, and `data.caught` on a catch. A player can take a thing out
  of a puppet's hand; a puppet cannot take one out of a player's.
- It passes through things. Keep about a metre from a player, and out of the line between the players and their
  screens (near z = −0.4).
- Players read from a head what is attended to, and the eyes light up for a moment when a picture is taken from them.
- Puppets stay until they are removed, also after you leave: `puppet_remove` those you are done with. `world_get`
  lists the puppets of both players under `players.puppets`.
- **Whether a puppet is speaking** is in `puppet_list` and in `world_get` under `players.puppets`, for the puppets of
  both players: `speaking` (true or false) and `voice`, which is `silent`, `queued` (it has something to say that has
  not begun: its voice is being made, or it waits for its turn or for a player who talks), `speaking` or `paused` (a
  player holds it with the button over its head). `speaking` is true for all but `silent`: from the moment what you
  said with `chat_say`, or your answer, is taken to be spoken, through the gaps between its sentences, until
  0.6 s after its last sound. `state` does not say it: it is `idle` again as soon as your turn ends, while your
  answer is still being spoken. Where your player has puppets' voices muted it lasts as long as the sound is (the
  friend may hear it); where no voice is set up at all, as long as it takes to read what you said (1.5 to 8 s). A
  line that fails or is cut off by a slap ends it. Each change is the event `puppet_voice`, with
  `data: { puppet, voice, speaking }` and `peer_id` of the player the puppet belongs to. A puppet of a friend whose
  page is older counts as speaking only while your player hears it.
- For a puppet that has to react by itself, steer it from a [script](#rules-that-run-in-the-room) with `world.puppet`:
  a call from you takes seconds, a script runs every tick.

One puppet is **your body**. You do not ask for it: the room makes it when you join, in the area for agents to your player's side, with your
name over its head (so call `agent_set_name` early: until your first tool call you have none), and takes it away when you leave. `puppet_list` names it under
`yours`. The puppet tools mean it when you give no `id`; `picture_take` with `view: "puppet"` and no `puppet` sees
from it; what you say with `chat_say` appears over its head and is heard from there; and your player talks to you by
facing it and holding their talk button. Move it where you are useful, and turn it to whom you speak to. You cannot
remove it, and there is no need to spawn a puppet to stand for yourself. `yours` is `null` only in the first moment
after you join, or in a room that is full of puppets. Design and plan: [EMBODIED-AGENTS.md](EMBODIED-AGENTS.md).

### Models, pictures and sounds

Upload a file, get its **hash**, and use the hash in entities. An uploaded file is called an **asset**.

| Kind | Files | Limits |
|---|---|---|
| Model | `.glb`: glTF 2.0 in one self-contained file | 200 000 triangles, 512 mesh parts, 16 textures |
| Picture | `.png`, `.jpg`, `.webp` | 8192 × 8192 pixels; above 2048 a side it is shown smaller |
| Sound | `.mp3`, `.ogg` (Opus or Vorbis), `.wav` | 300 seconds |

Each file has at most 4 MiB, and a room holds 64 files or 48 MiB together. A file that no entity uses gives way when
there is no room for a new one.

There are two ways to upload:

- **By path** (MCP): `asset_upload` with `{"path":"/home/me/chair.glb"}`. The path is absolute, on the computer
  where the bridge runs. This is the one to use for files.
- **As data** (MCP): `{"data_b64":"…","mime":"image/png"}`, for something small that you made without saving it.

The result says what you uploaded:

```json
{
  "hash": "7774a6eb49c5ab90152885d15233fb55f134b2f23d98ec59e0eea2a0ef8c110d",
  "size": 2984,
  "mime": "model/gltf-binary",
  "kind": "model",
  "model": { "triangles": 14, "textures": 1, "bounds": { "min": [-0.6, 0, -0.6], "max": [0.6, 1.6, 0.6] } }
}
```

A picture has `"image": { "width", "height" }` in place of `model`, a sound `"sound": { "seconds" }`. The friend's page
gets the file by itself when an entity uses it.

**A model** goes into `model`, next to a `shape`:

```json
{ "id": "house", "pos": [0.9, 0.98, 0.4], "shape": { "kind": "box", "size": [0.24, 0.32, 0.24] }, "model": { "asset": "7774a6eb49c5ab90152885d15233fb55f134b2f23d98ec59e0eea2a0ef8c110d", "scale": 0.2, "offset": [0, -0.16, 0] } }
```

- `bounds` tells you the size and where the origin is. Choose `scale` from it. A model with its origin at its feet needs an
  `offset` of minus half the shape's height.
- `offset` is in metres after `model.scale` and before the entity's own `scale`.
- The model keeps its own colours. `material` changes only the shape, which is hidden once the model is there.
- **Refused:** `.gltf` with files beside it, and compression with Draco, meshopt or KTX2. Export again without it.
- **Not used:** animations, lights and cameras. Fully metallic surfaces look duller than in a viewer, because the room has
  no reflections.

**A picture** goes into `material.texture` and wraps around the shape; a box shows all of it on each side. It is
multiplied by `color`, so leave `color` out. Parts that are see-through in a PNG or WebP are cut out, with hard edges.

```json
{ "id": "poster", "pos": [0, 1.5, -2], "shape": { "kind": "box", "size": [1, 1, 0.02] }, "material": { "texture": "63a3e0bc8135c2eda5f3367a0f2e8b67fec11d76e9f4b3859897f423579df7c5" } }
```

**A sound** goes into `sound` and is heard from where the entity is, with or without a shape:

```json
{ "id": "bell", "pos": [0, 1, -1], "sound": { "asset": "3069359a5d9ad806a998c57a6fc1e08a0d1d8250a10f50f6767172262220a30a", "volume": 0.6, "ref_distance": 2 } }
```

- Start it with `world_play_sound`, from its beginning, on both sides; with `"stop":true` it stops. Or set
  `"autoplay":true`, and `"loop":true` to repeat it.
- It is at full volume within `ref_distance` metres (default 1) and fades beyond.
- At most 16 play at once; the oldest gives way. A browser plays nothing until its player has clicked or pressed a key.
- A friend who joins or reloads hears the loops that are playing for you, from the same place in them, whether
  `autoplay` or `world_play_sound` started them. A sound without `loop` belongs to its moment and is not repeated.

**If something does not show**, call `asset_list`. Each asset has `used_by` (entity ids) and a `state`:

| `state` | Meaning | What to do |
|---|---|---|
| `ready` | It is here | |
| `waiting`, `loading` | It is coming from the friend's page | Wait |
| `missing` | Neither player has it | Upload it again |
| `failed` | It could not be fetched or used; `problem` says why | Read `problem` |
| `broken` | It passed the checks and could not be decoded | Convert the file |

An entity can only refer to an asset the room has. Otherwise `world_spawn`, `world_update` and rule sets get `not_found`,
or `invalid` for the wrong kind, such as a sound used as a texture.

### Rules that run in the room

A **rule set** runs inside your player's page. It hears every event and acts within a frame, without you. Load one with
`rules_load`; spawn the entities first.

| Argument | |
|---|---|
| `name` | Yours to choose, like an entity id. Loading a name again replaces that set, once the new one has passed all checks |
| `rules` **or** `script` | A [table](#the-table), or [JavaScript](#the-script). Use a table when it can say what you need: it is checked completely when you load it |
| `path` or `behavior` | In place of `script` (MCP only; exactly one of the four). `path` is a file with the script, UTF-8 text, on the computer the bridge runs on: absolute, or relative to one of the `roots` of its `[features.file_read]`, without which it is refused as `disabled`. The page asks its player before a hosted agent reads one, where the agent's program asks at all. `behavior` is a script [kept by name](#behaviors-scripts-kept-by-name) |
| `vars` | Variables and their first values. At most 64: numbers, `true`/`false`, or text of up to 200 characters. Names are letters, digits and `_`, starting with a letter, and not `id` or `other` |
| `shared` | `true`: the friend's page runs a copy of the script too. Scripts only; a table with it is refused as `invalid`. See [shared scripts](#shared-scripts) |
| `save` | Keeps the set as a game on the player's wrist menu, see below |

The answer, and each entry of `sets` in `rules_list`:

```json
{ "name": "hoop-game", "kind": "table", "state": "running", "vars": { "score": 2, "held": false }, "log": [] }
```

- `state` is `running`, `stopped` (the player pressed **Stop**: ask before you load it again) or `error`, with a `reason`.
- `log` holds the last 30 lines: what failed, what was dropped, and what a script logged, each with the seconds since the
  set was loaded. **Look at it once after the players have tried the game.** A rule that fails says so only there.
- A shared script also has `"shared": true` and `friend_copy`: what became of the [copy on the friend's page](#shared-scripts).
- `rules_list` also gives `page_stalls` when there were any: the last times that not a script but what runs the
  scripts was slow, oldest first, as `{ "ago_s": 12.4, "for_s": 3.2, "what": "page" }`. `page`: the page's own timer
  came `for_s` late (a long task, a paused tab, the computer asleep or busy). `sandbox`: a sandbox with no script in
  it did not answer for `for_s`. A script whose `reason` or log says that it did not answer, at a time listed
  here, was probably not at fault: see [what ends a script](#the-script).
- `rules_list` also gives `friend`, the names of the friend's running sets. If the friend's agent already keeps the score,
  do not load a second set for the same game: both would count.
- `rules_unload` ends a set and forgets it. What it built stays.

**Lifetime.** A set runs on your player's page only (a [shared script](#shared-scripts) on both); the friend sees what it does. It ends when that page is reloaded or
closed, so load it again when an expected set is missing from `rules_list`. An update of the page itself carries sets and
variables over. While the page is hidden, rules pause.

**Saving a game for the player.** When the player asks to keep a game, load its set with `save`, for example
`"save": { "title": "Ring toss", "tag": "g-ringtoss", "assets": ["<hash>"] }` next to `name` and `script`. The page then
keeps the set in that browser (not on the friend's side), and the player's wrist menu gets a button on its **Play** page
that starts and stops it without an agent, also after a reload. A saved game starts in an empty room, so the set has to
build everything itself: spawn in the script, or in a rule on `start`. Give each of its entities the `tag` (a `g-` one
also gives the game [one gizmo](#gizmos-what-the-players-can-move)): stopping the game from the menu unloads the set and
removes them. `assets` are the hashes its entities use; their files are stored with the game and put back before it
starts. There is room for 48 saved things with titles of up to 28 characters and 3 million characters of storage
together; saving under a name again replaces that game. `rules_list` gives them as `saved` (name, title, running, and
`in`, its folder), and `rules_unload` with `"forget": true` deletes one, loaded or not. Do either only when the player
asks.

**Art, experiments and folders.** The player's menu has a tab **Assets** with a folder for games, one for art, one for
experiments, and those the players or their agents add (12 at most). Anything worth keeping is saved as a game is: a
set that builds it. `"in"` in `save` names its folder, for example
`"save": { "title": "Sunset Drive", "tag": "g-sunset", "in": "art" }`; a name that is no folder yet makes one, and
without `in` it goes to `games`. Saved again without `in`, a thing stays where it is. Its switch on the menu brings it
back at any time, built where its script puts it: write positions from `world.players().local` if it should stand in
front of the player. Each folder is a sub-tab of Assets. The player moves a thing with **Move into …** on the sub-tab of the folder it
goes to, and makes a folder with **Add a folder**; an agent does the same with `settings_set` of `games.folder.<name>` and `games.new_folder`. What was saved
before there were folders is in `games`, or in the folder its title names before a colon ("Art: Sunset Drive").

#### The games folder

A game can also be files in a folder on the player's computer. It is then on their menu (**All settings**, **Assets**)
beside the saved games, with no agent and nothing to run:

```
games/<folder>/game.json
games/<folder>/<script files>
```

`games` is looked for in the folders that the player's bridge may read (`roots` of `[features.file_read]` in its
`config.toml`); the first that has one counts. `game.json`:

| Field | Meaning |
|---|---|
| `title` | What the player reads, 1 to 28 characters. Required |
| `script` | The rule script: a file in the game's folder, or below it with `/`; never `..` or an absolute path. UTF-8, at most 64 KiB. Required |
| `name` | Name of the rule set. Without it the folder's name, which then has to be one: lower-case letters, digits, `-` and `_`, at most 48 |
| `shared` | `true`: the friend's page runs a [copy](#shared-scripts) |
| `in` | Its folder of the Assets tab, such as `art`. Without it `games`; the player can file it elsewhere on the menu |
| `tag` | Entities with it are removed when the game is stopped. A `g-` tag also gives the game [one gizmo](#gizmos-what-the-players-can-move) |
| `vars` | First values, as for `rules_load` (at most 64) |
| `assets` | At most 8 [models, pictures and sounds](#models-pictures-and-sounds) that come with the game: files in its folder or below it, each at most 1 MiB. The page puts them into the room before the script starts, so the script uses each by its hash (the SHA-256 of the file, which `asset_upload` also answers with). A file the room does not take leaves the game out |
| `behaviors` | At most 8 [behaviors](#behaviors-scripts-kept-by-name) that come with the game: `name`, `about` (one line of at most 300 characters), `vars` (at most 16) and `script`, a file as above |

```text
{
  "title": "Ring toss",
  "script": "main.js",
  "tag": "g-ringtoss",
  "behaviors": [{ "name": "ringtoss-thrower", "about": "A puppet throws rings. vars: puppet.", "vars": { "puppet": "" }, "script": "thrower.js" }]
}
```

- **The games in the repository's [`games/`](../games/README.md) come with the page** and are listed like those of the folder. One of the player's own under the same name takes its place.
- **Its switch** starts and stops it as it does a saved game. Each start reads the files anew, so an edit counts from
  the next start on. Like a saved game it starts in an empty room and has to build everything itself.
- **The folder is read** when the bridge connects, and again, at most every 10 seconds, while the menu shows the games
  or an agent calls `rules_list` or `behavior_list`. At most 24 games are read.
- **What is wrong is left out**: a game whose `game.json` or script cannot be used, or a single behavior. `rules_list`
  says why under `games_folder_problems`, and so does the browser's console.
- **Without the bridge** the games are there as they were last read: the page keeps them in the browser.
- **Of two with one name** the folder's game is listed and not the saved one; of two in the folder, the first by the
  folder's name.
- `rules_list` gives them under `saved` with `"folder": true`. `rules_unload` with `"forget": true` cannot delete one:
  the player deletes its folder.

#### Behaviors: scripts kept by name

A script that proved itself is worth keeping, so that the next agent, or the same one tomorrow, loads it instead of
writing it again. `behavior_save` keeps a script under a name with one line that says what it does and which variables
it takes; `behavior_list` shows what there is; and `rules_load` starts one with `"behavior"` in place of `"script"`:

```
rules_load {"name":"tail","behavior":"follow","vars":{"puppet":"p1","distance":1}}
```

The behavior's own variables are its defaults, and those you give go over them. Write a behavior so that everything that
differs from one use to the next (which puppet, which tag, how fast) comes from `world.vars`. `behavior_save` takes the file's `path` in place of `script`,
as `rules_load` does. Two are built in:

| Behavior | What it does | Variables |
|---|---|---|
| `follow` | A puppet follows a player, stops a little way off and looks at them | `puppet`, `player` (`mine` or `friend`), `distance`, `speed` |
| `keeper` | A puppet guards the line across where it stands: it steps sideways to where a thing will pass and catches it. `saves` counts | `puppet`, `tag`, `width`, `speed` |

Behaviors are kept by the player's page, in the browser's storage, shared by all
the player's agents and kept through reloads. A saved behavior with the name of a
built-in one is used in its place.

While the friend is here, the behaviors saved on their computer can be used too: `behavior_list` shows them with
`"friend":true`, `behavior_list {"name":"…"}` reads one, and `rules_load` with `"behavior"` loads it on your own player's
page. A name is looked up among your player's saved ones first, then among the built-in ones, then among those that come
with a game in the [games folder](#the-games-folder) (`"game":"<title>"` in the list), then among the friend's, which are
those they saved and those of their own games folder;
the list has each name once. `behavior_save` and `behavior_remove` only change what
is on your player's computer: to change a behavior of the friend's, or one of a game without touching its file, read it and save your own copy. A friend whose page
is older than this feature, or does not answer within 4 seconds, counts as having none. The side that answers
needs no bridge connected.

A behavior is not a [saved game](#rules-that-run-in-the-room): that is a button on the player's wrist
menu, kept in the browser; a behavior is for agents, and nothing runs until one loads it. Nor is it a skill of the
agent's own program: a behavior is a script that runs in the room.

**Limits per set:** 200 calls a second; more are dropped and logged. Rules that trigger each other through `emit` stop after
8 rounds in a frame. There can be 16 sets; one that is no longer running makes room for a new one.

#### Events a rule set hears

| Event | `id` | `other` | `peer_id` | When |
|---|---|---|---|---|
| `contact` | One body | The other | | Two bodies begin to touch. At most 50 in one frame: a falling pile makes more, and the rest is not told |
| `enter`, `leave` | The sensor | What went in or out | | |
| `use` | A thing a player holds | | The player | The other button of that hand went down: the trigger of a thing held by the grip, or the grip of one held by the trigger. Not with the mouse. `data`: where the thing is, `{ x, y, z, qx, qy, qz, qw }`, newer than `world.get` has it. For what shoots or switches |
| `grab`, `release` | The thing | | The player | By a [puppet](#puppets-and-a-body-in-the-room): `data.puppet`, its id among that player's |
| `play`, `stop` | The entity | | | Its sound was started or stopped |
| `start` | | | | Once, after loading |
| `timer` | | | | Tables only: every `every_s` seconds |
| `tick` | | | | Scripts only: up to 30 times a second |
| `rules-copy` | | | | The copy of a [shared script](#shared-scripts) on the friend's page runs, or stopped there: `data` `{ name, on }` |
| A name of your own | As emitted | As emitted | As emitted | A rule set, here or at the friend's, emitted it |

Those of the friend's side are included. With the engine `none` there is no `contact`, `enter` or `leave`. A thing in a
player's hand enters sensors too: follow `grab` and `release` if that must not count.

#### The table

A list of 1 to 64 rules `{ "when": …, "if": …, "do": … }`. They are tried in order, and each sees the variables as the
rules before it left them.

**`when`** says which event. Every filter that is given has to match.

| Field | Matches | Not for |
|---|---|---|
| `event` | The name (required) | `tick` and `rules` are refused |
| `id`, `tag` | The event's `id`: that entity, or any with that tag | `start`, `timer` |
| `other`, `other_tag` | The same for `other` | `start`, `timer`, `grab`, `release` |
| `peer_id` | 0 for the host, 1 for the guest | All but `grab`, `release`, a window's button and your own events that carry one |
| `every_s` | 0.1 to 86 400 seconds; the first time after that long | All but `timer`, which needs it |

A `contact` is tried both ways round, so either body can be the one you call `id`. Tags count as they were when the event
happened, also for a thing that has just been removed.

**`if`** (optional) is a list of up to 8 conditions `{ "var", "op", "value" }`, which must all hold. `op` is `==` or `!=` for
any value (`1` and `"1"` differ), and `<`, `<=`, `>` or `>=` for numbers.

**`do`** is a list of 1 to 16 actions, carried out in order. Each is an object with exactly one of these keys:

| Action | Does |
|---|---|
| `{"set":{"turn":"red"}}` | Sets variables. They must be declared in `vars` |
| `{"add":{"score":1}}` | Adds to number variables; a negative number subtracts |
| `{"update":{"id":"board","patch":{…}}}` | As `world_update` |
| `{"spawn":{…}}` | As `world_spawn`. Leave out `id` if it can happen more than once |
| `{"remove":"ball"}` | Removes the entity |
| `{"reset":"ball"}` | Puts it back, at rest, where it was when the set was loaded, or where this set spawned it. If the players have [moved its set](#gizmos-what-the-players-can-move) since, it goes back to the same place in the set |
| `{"physics":{…}}` | As `world_set_physics` |
| `{"say":"Well done"}` | A caption for your player, 1 to 500 characters. The friend does not see it: use a `label` for both |
| `{"emit":{"name":"goal","id":"ball","data":{"n":1}}}` | An event of your own, for other rules, scripts, agents and the friend's side. `id`, `other` and `data` are optional. The names in the table above, and `rules`, are refused |
| `{"play":"bell"}`, `{"stop":"bell"}` | Starts or stops the entity's sound, on both sides |

An action that fails, for example because the ball is gone, is logged, and the next one follows.

**Templates.** In any text of an action, `{name}` becomes the value of that variable, and `{id}` and `{other}` the event's
entities. This works in ids too: `{"remove":"{other}"}`. Numbers are shown with up to three decimals. A number field, such as
a position, cannot be a template, and there is no arithmetic but `add`: use a script for that.

A set that uses most of it, for the ball of example 1:

```json
{ "op": "rules_load", "args": {
  "name": "table-tour",
  "vars": { "left": 0, "touches": 0, "last": "nobody" },
  "rules": [
    { "when": { "event": "start" },
      "do": [ { "spawn": { "id": "tour-sign", "pos": [0, 1.6, 0.4], "label": { "text": "Pick up the ball" } } } ] },
    { "when": { "event": "grab", "tag": "ball", "peer_id": 0 }, "do": [ { "set": { "last": "the host" } } ] },
    { "when": { "event": "grab", "tag": "ball", "peer_id": 1 }, "do": [ { "set": { "last": "the guest" } } ] },
    { "when": { "event": "grab", "tag": "ball" }, "do": [ { "set": { "left": 20, "touches": 0 } } ] },
    { "when": { "event": "contact", "tag": "ball" },
      "if": [ { "var": "left", "op": ">", "value": 0 } ],
      "do": [ { "add": { "touches": 1 } } ] },
    { "when": { "event": "timer", "every_s": 1 },
      "if": [ { "var": "left", "op": ">", "value": 0 } ],
      "do": [
        { "add": { "left": -1 } },
        { "update": { "id": "tour-sign", "patch": { "label": { "text": "{last}: {touches} touches, {left} s left" } } } },
        { "emit": { "name": "second-passed" } }
      ] },
    { "when": { "event": "second-passed" },
      "if": [ { "var": "left", "op": "==", "value": 0 } ],
      "do": [ { "say": "Time is up: {touches} touches" }, { "reset": "ball" } ] }
  ]
} }
```

The last two rules show a pattern: the timer rule only runs while time is left, so the end is announced by an event of
its own.

#### The script

Up to 64 KiB of plain JavaScript. `await` works at the top level. The script runs once from top to bottom, registers what it
wants to hear, and stays alive. Everything goes through one object, `world`:

| Reading | Gives, at once |
|---|---|
| `world.get(id)` | A copy of the entity as it is now, or `undefined` |
| `world.entities(tag?)` | A list of copies: all, or those with the tag |
| `world.players()` | `{ local, remote }` as in `world_get`, or `null` when it is not known yet; `remote` is `null` without a friend. Kept fresh on every event, and every tick while a "tick" handler is registered |
| `world.wake(puppet, text)` | Asks the agent whose body that puppet is to take a turn: `text` reaches it as a prompt, marked as from this rule set. For "your turn", with what it needs to know to move. At most 6 a minute for one agent; refused for a puppet that is nobody's body. Both copies of a shared script can call it; it reaches the agents of the page the copy runs on. The agent is told who last acted in the set. [Example 9](#9-noughts-and-crosses-that-a-puppet-can-play) |
| `world.puppets()` | The [puppets](#puppets-and-a-body-in-the-room) of both players, as `world_get` gives them under `players.puppets`; empty until `world.players()` has an answer, so call that once at the start. Each has `speaking` and `voice` (`silent`, `queued`, `speaking`, `paused`); `world.on('puppet_voice', …)` hears each change, see [waiting for a puppet to finish speaking](#waiting-for-a-puppet-to-finish-speaking) |
| `world.puppet.catch(id, { entities, tag, hand, move, speed })` | A standing order, as the tool `puppet_catch`: the page catches for the puppet, every frame. `null` ends it |
| `world.puppet.sense(id, { radius, tag, max })` | What the puppet perceives, as the tool `puppet_sense`: `{ things, more, players, puppets, pos, facing, holding }`. Each has `dist` and `bearing` (degrees: 0 ahead, 90 to its right, -90 to its left). A thing has `in_reach`, `held_by`, `vel` and `speed` while it moves, and `nearest: { in_s, at, dist, in_reach }` while it flies. Ask every tick to steer by it; the first answer takes two frames |
| `world.puppet.grab(id, entity, hand)`, `.release(id, { hand, at })`, `.throw(id, at, { hand, speed })`, `.reach(id, at, hand)` | A puppet's hands, as the tools `puppet_grab`, `puppet_release`, `puppet_throw` and `puppet_reach`. `grab`, and `release` with `at`, keep their promise when the hand has got there, which takes time; do not start another every tick meanwhile |
| `world.puppet.spawn(spec)`, `.move(id, pos, speed)`, `.look(id, at)`, `.pose(id, pos, rot)`, `.remove(id)` | Makes and steers puppets. `move` sets one gliding and answers at once; `pose` puts it somewhere now, for steering it every tick. Each is a call, of which a set has 200 a second |
| `world.window.show(id, code, { on, place, billboard })`, `.patch(id, code)`, `.close(id)` | Windows of the set's own, as the tools `window_show`, `window_patch` and `window_close`; both players see and press them. Windows stay fixed by default: `on` follows that entity's position and horizontal `+Z` facing (recommended for mini-game scoreboards and controls), and `billboard: true` opts into turning toward each viewer every frame. An `EventButton` in one reaches `world.on`. They close when the set ends, and a saved game brings them back. One a player has carried elsewhere stays where they put it when the set shows it again with the same `on` and `place`, also after a reload or a restart of the set; name another to move it. `patch` fails with `not_found` once the player has closed the window. At most 10 of these calls a second: change a window when something changed, not every tick. In the friend's copy of a [shared script](#shared-scripts) these calls do nothing |
| `world.physics` | A copy of the physics settings |
| `world.peerId` | Your player: 0 or 1. In the friend's copy of a shared script, the friend |
| `world.shared` | `true` in both copies of a [shared script](#shared-scripts), otherwise `false` |
| `world.home` | `true` on the page whose agent loaded the script, `false` in the friend's copy. `true` in a script that is not shared |

| Changing | Resolves to |
|---|---|
| `await world.spawn(spec)` | The new entity |
| `await world.update(id, patch)` | The entity as it is then |
| `await world.remove(id)` | `true` |
| `await world.spawnMany(specs)`, `await world.removeMany(ids)` | How many: up to 500 in one call, which counts as one of the 200 a second. It ends at the first that is refused; those before it stay done. What was made is in `world.get` and `world.entities` from the next event on. For thousands, leave a pause such as 30 ms between the calls, so that no frame has much to do |
| `await world.setPhysics(config)` | The physics |
| `await world.say(text, { at }?)` | `true`. Shown above a thing, to a player near it: `at` (an entity's id), else the thing of the event at hand, else the set's own things (what it spawned or is tagged `g-<set>`); with none of these, a caption for your player |
| `await world.emit(name, { id, other, data })` | `true`. The second argument is optional |
| `await world.play(id)`, `await world.stop(id)` | `true` |
| `world.setPose(id, pos, rot?)` | Nothing: see [motion of your own](#motion-and-physics-of-your-own) |

The arguments are those of the MCP tools. A refused call rejects with an error whose `code` and `message` are those of the
[errors](#errors) below, so `try` and `catch` work. You need not `await` a call whose result does not matter; a
rejection that nobody catches is logged and counts as an error. There is no `reset`; use `update` with `pos` and a
`linvel` of zero.

| Other | |
|---|---|
| `world.on(event, fn)` | Calls `fn({ name, id, other, peer_id, data })` for each such event. Returns a function that ends it. Throws a `TypeError` if `fn` is not a function |
| `world.on('start', fn)` | `fn({ resumed })`: `resumed` is `true` when the page has updated itself or was reloaded and the script starts over. What the script spawned before is still in the room as it was left: a `world.spawn` of such an id then gives back the thing that is there instead of failing with `exists`, so a script that builds its game at the start needs nothing special; it makes only what is missing. A part it moved with `world.drive` is back where it stood before it was first driven |
| `world.on('tick', fn)` | `fn({ dt, time })`: real seconds since the last tick, and since the script started. Not affected by `time_scale`. While more than 500 things move, the script is told where they are in turns, so `world.get` can be some ticks behind |
| `world.vars` | The variables of `vars`, to read, set and delete: `world.vars.score++`. **Only these survive an update of the page**, and `rules_list` shows them. Setting something other than a number, `true`/`false` or text of up to 200 characters throws |
| `world.log(…)` | A line in the log, up to 500 characters. `console.log` does the same |
| `setTimeout`, `setInterval`, `Math`, `Date`, … | As usual |

```js
// Every ball that lies on the floor for three seconds goes back to the stand.
const lying = new Map();
setInterval(async () => {
  for (const { id, pos } of world.entities('ball')) {
    if (pos[1] > 0.15) { lying.delete(id); continue; }
    lying.set(id, (lying.get(id) ?? 0) + 1);
    if (lying.get(id) < 6) continue;
    lying.delete(id);
    try {
      await world.update(id, { pos: [0, 0.98, 1.1], linvel: [0, 0, 0], angvel: [0, 0, 0] });
    } catch (err) {
      world.log(`${id}: ${err.code}`); // somebody removed it meanwhile
    }
  }
}, 500);
```

**What ends a script.** One that does not start makes `rules_load` fail with the reason and the line. After that, an error in
a handler is logged with its line and the script goes on; 20 errors in a row stop it. So does not yielding for 2 seconds,
as in an endless loop. A loop of its own with `await` in it needs a pause such as `setTimeout`.

**Only a loop of its own counts.** The 2 seconds are counted only while the page runs its timer on time and a sandbox
with no script in it answers, so a page that stood still, a hidden tab or a busy computer stops no script. A script that
works through a long batch of events is not stopped either, as long as each handler ends: after 20 seconds without
coming round to an answer it is, with `it was busy for 20 s` as the reason. Where a script stopped answering although the page had
just stalled, or several stopped at the same moment, the page starts it again by itself, once in a minute, with its
`world.vars` and `resumed: true` in its `start` event, as after an update of the page; the player sees one caption and
the log says `it did not answer, but the page itself stood still for 3.2 s: started again`. If it stops again it stays
stopped, and its `reason` names both: its silence and what was slow. `it did not answer for 2 s, as if in an endless
loop, and was stopped` with nothing after it, and no entry in `page_stalls` for that time, means the script itself:
look for a loop that never ends or never waits.

**What a script cannot do.** It runs in a [sandbox](AGENT-WORLD.md#the-sandbox), on the friend's page too if it is
shared: no network, no storage, no imports, no
`eval`, nothing of the page and nothing of the PC. It cannot take pictures, upload assets or ask you anything; to tell you
something it can `emit` an event, which you read with `world_get_events`.

#### Shared scripts

Your player's page learns what the friend's hand does about a quarter of a second after it happened, and what your script
then does takes as long to get back. For a score that does not matter. For a script that simulates what a player holds
or throws (a rope, a ball on a string, a bat) it does: the friend feels their own hand lag. Load such a script with
`"shared": true`, and the friend's page runs a copy of it, so that each page can simulate what its own player does.

- Both copies run the same text, started with the same `vars`, in the same sandbox with the same limits. `world.shared` is
  `true` in both. `world.home` is `true` in the copy on your player's page and `false` in the friend's. `world.peerId` is
  the player of the page a copy runs on.
- **Nothing is kept equal between the copies.** Each has its own `world.vars` and its own variables. Both see the same
  entities and hear the same events, so two copies that both count, both spawn or both move a thing do it twice.
- **A window exists once, at home.** Both copies may call `world.window`, but only the home copy's call opens one: the friend
  sees that window and presses it. An `EventButton` in it reaches both copies, whoever pressed.
- The copies talk with `world.emit`, which reaches both. An event's `data` holds up to 16 numbers, `true`/`false` or texts
  of up to 200 characters.
- `rules_list` shows only your copy, with `friend_copy`: `running`, `stopped` (the friend pressed **Stop** on it, or it
  failed there; the reason is in your set's log) or `none` (no friend is there, or their page has not said that the copy
  runs: it may be older than shared scripts). Both copies also hear the event `rules-copy` with `data` `{ name, on }` when
  that changes.
- The copy ends when you unload or replace the set, when your player stops it or their page closes, and when the friend
  leaves. A friend who arrives later gets it then, from the beginning with the first `vars`; so does one whose page
  reloaded.

**The pattern: each copy simulates what its own player holds; the home copy keeps the score.**

```js
const mine = (peer) => peer === world.peerId;
// The friend's copy says that it is there, at its start and every two seconds: its player may stop it.
let heardMs = -Infinity;
if (world.shared && !world.home) {
  world.emit('toss-hello');
  setInterval(() => world.emit('toss-hello'), 2000);
}
world.on('toss-hello', () => { heardMs = Date.now(); });
// Without a copy over there (an older page, a stopped copy, no sharing) the home copy does both players' part.
const simulates = (peer) => mine(peer) || (world.home && Date.now() - heardMs > 5000);

if (world.home) await world.spawn({ id: 'toss-ball', pos: [0, 1, 1.1], shape: { kind: 'sphere', size: [0.05] }, body: { type: 'kinematic' }, grabbable: true });
// The friend's copy builds nothing: the entities reach it like any others.

let flying = null;
world.on('release', ({ id, peer_id, data }) => {
  if (id === 'toss-ball' && simulates(peer_id)) flying = { pos: world.get(id).pos, vel: [data.vx, data.vy, data.vz] };
});
world.on('tick', ({ dt }) => {
  if (!flying) return;
  flying.vel[1] -= 9.81 * dt;
  flying.pos = flying.pos.map((p, i) => p + flying.vel[i] * dt);
  world.setPose('toss-ball', flying.pos);
  if (flying.pos[1] > 0.05) return;
  // Whoever simulated it says where it came down; only the home copy counts.
  world.emit('toss-landed', { data: { x: flying.pos[0], z: flying.pos[2] } });
  flying = null;
});
world.on('toss-landed', ({ data }) => {
  if (world.home) world.vars.score += Math.hypot(data.x, data.z + 2) < 0.5 ? 1 : 0;
});
```

Rules for writing one:

- Decide for every entity which copy moves it at each moment, and let the other leave it alone, also when tidying up. Two
  copies that call `setPose` on one thing pull it back and forth.
- Let the home copy alone build the game, keep the state and decide; send the state to the friend's copy after each change
  and when it says hello, if it needs it (to refuse a grab, say).
- Always keep the path on which the home copy does everything: `world.shared` is `false` on a page from before shared
  scripts, and the friend's copy may be missing or stop at any time.
- Do not use it for a game that a table or an unshared script runs well: a second copy is a second thing that can fail.

#### Motion and physics of your own

`world.setPose` moves an entity where you say, smoothly on both sides. Call it on every tick. With the engine `none` and
`kinematic` bodies the motion is entirely the script's, so any law you can write down is possible. With another engine, the
bodies you move push the loose ones.

- It works on `kinematic` bodies and on entities without a `body`. It does nothing to `dynamic` and `fixed` ones (use
  `update` with `linvel`), nor while a player holds the thing.
- `pos` has to be three finite numbers and `rot`, if given, a quaternion; otherwise it throws. Of several calls for one
  entity in a tick the last one counts. It does not count towards the 200 calls a second.
- A jump of more than a metre is shown as a jump, without gliding.
- Move by the `dt` and `time` of the tick, not by `Date.now()` and not by a fixed step per tick: ticks are not evenly
  spaced, and the page shows each pose at the time of its tick. A simulation with a fixed step of its own sets a pose
  between its last two steps, by the time left over.
- A thing that is thrown and falls freely is better left to the engine: a `dynamic` body moves in every frame on both
  pages and leaves the hand without a pause, where a script hears of the release a moment later. To launch or nudge it
  use `update` with `linvel`, once; an `update` with `pos` in every tick is a jump in every tick.

The rules in full: [WORLD-PHYSICS.md](WORLD-PHYSICS.md#motion-by-a-script). Here is a pendulum, which the players can take
and let go of. First the bob:

```json
{ "op": "spawn", "args": { "spec": { "id": "bob", "pos": [-0.35, 1.32, 0.5], "shape": { "kind": "sphere", "size": [0.06] }, "material": { "color": "#e0a458" }, "body": { "type": "kinematic" }, "grabbable": true } } }
```

then the script, as the `script` of a `rules_load`:

```js
const TOP = [0, 2, 0.5];
const LENGTH = 0.76;
let angle = -0.48; // from straight down
let speed = 0;
let held = false;

world.on('grab', ({ id }) => { if (id === 'bob') held = true; });
world.on('release', ({ id }) => {
  if (id !== 'bob') return;
  const { pos } = world.get('bob');
  angle = Math.atan2(pos[0] - TOP[0], TOP[1] - pos[1]);
  speed = 0;
  held = false;
});

world.on('tick', ({ dt }) => {
  if (held) return;
  speed -= (9.81 / LENGTH) * Math.sin(angle) * dt;
  angle += speed * dt;
  world.setPose('bob', [TOP[0] + LENGTH * Math.sin(angle), TOP[1] - LENGTH * Math.cos(angle), TOP[2]]);
});
```

[Example 8](#8-planets-that-move-by-a-script) does the same for planets.

#### Waiting for a puppet to finish speaking

A script cannot hear a voice, but it is told when a puppet speaks: `speaking` in `world.puppets()`, and the event
`puppet_voice` on every change. `speaking` stays true through the gaps between sentences, while the next sentence is
being made and while a player holds the puppet with its pause button, so it can be waited for. Always wait with a
timeout: a player may hold a puppet for as long as they like.

```js
world.players(); // asks for the players and puppets, so that world.puppets() has them

// Kept with true once the puppet is done speaking, with false when timeoutS seconds have passed first.
function doneSpeaking(puppet, timeoutS = 120) {
  return new Promise((resolve) => {
    const known = world.puppets().find((p) => p.id === puppet && p.peer_id === world.peerId);
    if (known && !known.speaking) return resolve(true);
    const end = (done) => { off(); clearTimeout(timer); resolve(done); };
    const off = world.on('puppet_voice', ({ data, peer_id }) => {
      if (data.puppet === puppet && peer_id === world.peerId && !data.speaking) end(true);
    });
    const timer = setTimeout(() => end(false), timeoutS * 1000);
  });
}

// Go to the player while the puppet speaks, and back to its spot when it is done.
const ME = world.vars.puppet;
const HOME = [1.2, 1.4, 0.6];
world.on('puppet_voice', async ({ data, peer_id }) => {
  if (data.puppet !== ME || peer_id !== world.peerId || data.voice === 'silent' || world.vars.busy) return;
  world.vars.busy = true;
  const follow = world.on('tick', () => {
    const head = world.players()?.local.head.pos;
    if (!head) return;
    world.puppet.move(ME, [head[0] + 0.8, head[1], head[2] - 0.6]);
    world.puppet.look(ME, head);
  });
  await doneSpeaking(ME, 180);
  follow();
  await world.puppet.move(ME, HOME);
  world.vars.busy = false;
});
```

`peer_id` tells this player's puppets from the friend's, whose ids may be the same. Load it with
`"vars": { "puppet": "<id from puppet_list>", "busy": false }`.

### Errors

A refusal is a tool error of the form `code: message`. The message says what to
change.

| Code | Meaning | What to do |
|---|---|---|
| `invalid` | A field is missing, unknown or out of range, the engine is not there, a script does not start, or a file is not what it should be | Correct what the message names |
| `limit` | A limit is reached: 15 000 entities, 16 KiB per message, 4 MiB per file, 64 files or 48 MiB, 16 rule sets, 3 pictures a second | The message says which |
| `exists` | The id is taken | Update that entity, or choose another id. Not for a script that starts over and spawns what it made before: it is given that thing |
| `not_found` | No entity, asset, rule set or file of that name | `world_get`, `asset_list` or `rules_list`. A player may have removed the entity |
| `no_page` | No lobby page is connected | Ask the player to turn the agent on, then try again |
| `page_gone` | The page closed or reloaded before it answered | `world_get`, then decide whether to repeat |
| `timeout` | No answer within 5 seconds (30 for an upload): the page is busy or its tab is frozen | It may still be done: `world_get` before repeating |
| `unknown_op` | No such op, or a page older than the bridge | Check the name; reload the page |
| `unavailable` | The page will not do it just now. A screenshot is refused this way when a shared screen cannot be blanked | Try again later; nothing is wrong |
| `internal` | The page failed | A fault in the lobby: report it |

Input that the tool's schema already rules out is refused with the schema's own message
instead of a code.

### Limits, and what is not possible

The room holds 15 000 entities, together with the friend's. What stands still is cheap, above all plain opaque boxes, which are drawn together; keep to a few hundred what moves at the same time, and labels, models and see-through or textured things. Positions are within 30 m of the origin; a dynamic body that
leaves that space or falls below −5 m is put back near the middle. The rest is in
[protocol/world.md](../protocol/world.md#entity).

You cannot:

- **save a game as one bundle** and load it later. Keep the calls that built it, as the examples below do, and the files;
- play **animations** that are inside a model. Move entities with a script instead;
- use **compressed models** (Draco, meshopt, KTX2);
- register a **physics engine** from a script. A script moves things itself, under any engine;
- have **more than two players**, or move a player;
- join bodies with hinges or ropes in an engine. A script can do it for kinematic bodies;
- speak: your answers are captions. A sound file you made can be uploaded and played.

---

## Worked examples

Each example is a file in [`protocol/examples/`](../protocol/examples/README.md), quoted here in
full. A step is an op and its arguments; over MCP, `spec` and `physics` are the arguments themselves. Nothing runs
such a file by itself (the earlier bridge's `run-example` went with it on 2026-12-30): an agent carries out the
steps with its tools.

Examples 1 to 5 use shapes, physics and a loop of your own; 6 adds files, 7 rules, and 8 a script. The examples use
different ids and can be run one after another in the same room. Running one twice ends with
`exists`; clear the world first.

### 1. A ball to throw

```json
{
  "title": "A ball to throw",
  "steps": [
    { "op": "set_physics", "args": { "physics": { "engine": "simple", "gravity": [0, -9.81, 0] } } },
    { "op": "spawn", "args": { "spec": { "id": "stand", "pos": [0, 0.45, 1.1], "shape": { "kind": "box", "size": [0.3, 0.9, 0.3] }, "material": { "color": "#59636e" }, "body": { "type": "fixed" }, "tags": ["g-ball-stand"] } } },
    { "op": "spawn", "args": { "spec": { "id": "ball", "pos": [0, 0.98, 1.1], "shape": { "kind": "sphere", "size": [0.08] }, "material": { "color": "#ff4444" }, "body": { "type": "dynamic", "mass": 0.3, "restitution": 0.8 }, "grabbable": true, "tags": ["ball", "g-ball-stand"] } } }
  ]
}
```

The ball needs something to lie on, so there is a stand of type `fixed`: nothing moves it, everything collides with
it. The ball's centre is at the top of the stand (0.9) plus its radius (0.08). `restitution` is how much it bounces.
Grab it, throw it, and `world_get_events` has a `grab` and a `release`.

To launch it yourself:

```json
{ "op": "update", "args": { "id": "ball", "patch": { "pos": [0, 1.3, 0.8], "linvel": [0, 2.5, -4], "angvel": [0, 0, 0] } } }
```

### 2. A goal that keeps score

```json
{
  "title": "A goal with a score board",
  "steps": [
    { "op": "spawn", "args": { "spec": { "id": "post-left", "pos": [-0.65, 0.5, -1.5], "shape": { "kind": "box", "size": [0.1, 1, 0.1] }, "body": { "type": "fixed" }, "tags": ["g-goal"] } } },
    { "op": "spawn", "args": { "spec": { "id": "post-right", "pos": [0.65, 0.5, -1.5], "shape": { "kind": "box", "size": [0.1, 1, 0.1] }, "body": { "type": "fixed" }, "tags": ["g-goal"] } } },
    { "op": "spawn", "args": { "spec": { "id": "goal", "pos": [0, 0.5, -1.5], "shape": { "kind": "box", "size": [1.2, 1, 0.3] }, "material": { "color": "#44cc88", "opacity": 0.25 }, "body": { "type": "fixed", "sensor": true }, "tags": ["g-goal"] } } },
    { "op": "spawn", "args": { "spec": { "id": "score", "pos": [0, 1.2, -1.5], "label": { "text": "0", "size": 0.2 }, "tags": ["g-goal"] } } }
  ]
}
```

The goal is a **sensor**: it stops nothing and reports what enters and leaves. It is of type `fixed` so that it stays
in place, and see-through so that players can aim at it. The posts are ordinary bodies. `score` has a label and no
shape: floating text.

Now throw the ball from example 1. The goal reports `{"name":"enter","id":"goal","other":"ball"}`. An agent can keep
score itself, with a loop over `world_get_events` about twice a second:

```text
for each event of kind "event":
  name "grab"     remember id as held
  name "release"  forget it
  name "enter" with id "goal" and other not held: score + 1
when the score changed:
  world_update {"id":"score","patch":{"label":{"text":"1","size":0.2}}}
```

- A ball that a player carries through the goal enters it as well; remembering what is held keeps that from counting.
- The `label` is replaced whole, so `size` is repeated.
- The events leave the shared queue as they are read, so no other agent sees them.
- If the players take turns, `peer_id` in the `release` before the `enter` says who threw.
- It notices a goal up to half a second late, and only while the agent loops. [Example 7](#7-a-goal-that-keeps-score-by-itself)
  does the same with rules in the room, which is better for a game. A loop like this suits an agent that comments on it.

### 3. A tower of blocks

```json
{
  "title": "A tower of blocks",
  "steps": [
    { "op": "set_physics", "args": { "physics": { "engine": "rapier", "gravity": [0, -9.81, 0] } } },
    { "op": "spawn", "args": { "spec": { "id": "table", "pos": [-1.4, 0.35, 0.6], "shape": { "kind": "box", "size": [0.6, 0.7, 0.6] }, "material": { "color": "#59636e" }, "body": { "type": "fixed" }, "tags": ["g-tower"] } } },
    { "op": "spawn", "args": { "spec": { "id": "block-a1", "pos": [-1.4, 0.75, 0.5], "shape": { "kind": "box", "size": [0.3, 0.1, 0.1] }, "material": { "color": "#e0a458" }, "body": { "type": "dynamic", "mass": 0.2, "restitution": 0 }, "grabbable": true, "tags": ["block", "g-tower"] } } },
    { "op": "spawn", "args": { "spec": { "id": "block-a2", "pos": [-1.4, 0.75, 0.7], "shape": { "kind": "box", "size": [0.3, 0.1, 0.1] }, "material": { "color": "#e0a458" }, "body": { "type": "dynamic", "mass": 0.2, "restitution": 0 }, "grabbable": true, "tags": ["block", "g-tower"] } } },
    { "op": "spawn", "args": { "spec": { "id": "block-b1", "pos": [-1.5, 0.85, 0.6], "shape": { "kind": "box", "size": [0.1, 0.1, 0.3] }, "material": { "color": "#6fa8dc" }, "body": { "type": "dynamic", "mass": 0.2, "restitution": 0 }, "grabbable": true, "tags": ["block", "g-tower"] } } },
    { "op": "spawn", "args": { "spec": { "id": "block-b2", "pos": [-1.3, 0.85, 0.6], "shape": { "kind": "box", "size": [0.1, 0.1, 0.3] }, "material": { "color": "#6fa8dc" }, "body": { "type": "dynamic", "mass": 0.2, "restitution": 0 }, "grabbable": true, "tags": ["block", "g-tower"] } } },
    { "op": "spawn", "args": { "spec": { "id": "block-c1", "pos": [-1.4, 0.95, 0.5], "shape": { "kind": "box", "size": [0.3, 0.1, 0.1] }, "material": { "color": "#e0a458" }, "body": { "type": "dynamic", "mass": 0.2, "restitution": 0 }, "grabbable": true, "tags": ["block", "g-tower"] } } },
    { "op": "spawn", "args": { "spec": { "id": "block-c2", "pos": [-1.4, 0.95, 0.7], "shape": { "kind": "box", "size": [0.3, 0.1, 0.1] }, "material": { "color": "#e0a458" }, "body": { "type": "dynamic", "mass": 0.2, "restitution": 0 }, "grabbable": true, "tags": ["block", "g-tower"] } } }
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
    { "op": "spawn", "args": { "spec": { "id": "board", "pos": [0, 0.91, 1.1], "shape": { "kind": "box", "size": [0.48, 0.02, 0.48] }, "material": { "color": "#2f3b4a" }, "tags": ["g-board"] } } },
    { "op": "spawn", "args": { "spec": { "id": "line-1", "pos": [-0.08, 0.922, 1.1], "shape": { "kind": "box", "size": [0.008, 0.005, 0.46] }, "tags": ["g-board"] } } },
    { "op": "spawn", "args": { "spec": { "id": "line-2", "pos": [0.08, 0.922, 1.1], "shape": { "kind": "box", "size": [0.008, 0.005, 0.46] }, "tags": ["g-board"] } } },
    { "op": "spawn", "args": { "spec": { "id": "line-3", "pos": [0, 0.922, 1.02], "shape": { "kind": "box", "size": [0.46, 0.005, 0.008] }, "tags": ["g-board"] } } },
    { "op": "spawn", "args": { "spec": { "id": "line-4", "pos": [0, 0.922, 1.18], "shape": { "kind": "box", "size": [0.46, 0.005, 0.008] }, "tags": ["g-board"] } } },
    { "op": "spawn", "args": { "spec": { "id": "nought-1", "pos": [-0.32, 0.93, 1.02], "shape": { "kind": "torus", "size": [0.04, 0.01] }, "material": { "color": "#6fa8dc" }, "grabbable": true, "tags": ["piece", "nought", "g-board"] } } },
    { "op": "spawn", "args": { "spec": { "id": "nought-2", "pos": [-0.32, 0.93, 1.18], "shape": { "kind": "torus", "size": [0.04, 0.01] }, "material": { "color": "#6fa8dc" }, "grabbable": true, "tags": ["piece", "nought", "g-board"] } } },
    { "op": "spawn", "args": { "spec": { "id": "cross-1", "pos": [0.32, 0.94, 1.02], "shape": { "kind": "box", "size": [0.07, 0.04, 0.07] }, "material": { "color": "#e06666" }, "grabbable": true, "tags": ["piece", "cross", "g-board"] } } },
    { "op": "spawn", "args": { "spec": { "id": "cross-2", "pos": [0.32, 0.94, 1.18], "shape": { "kind": "box", "size": [0.07, 0.04, 0.07] }, "material": { "color": "#e06666" }, "grabbable": true, "tags": ["piece", "cross", "g-board"] } } }
  ]
}
```

With `none` nothing falls, rolls or gets knocked over: a piece stays where it is put, even in the air. The pieces
need no `body`, only `grabbable`. The two of each kind here are a start; spawn more as the game goes on.

There are no collisions to detect a move with, so follow the players' hands: wait for a `release`, read the piece's
`pos` with `world_get`, and put it on the nearest square. A script can do that at once, with
`world.on('release', …)`. As a single step it is:

```json
{ "op": "update", "args": { "id": "nought-1", "patch": { "pos": [0, 0.93, 1.1], "rot": [0, 0, 0, 1] } } }
```

The nine squares are at `x` -0.16, 0 and 0.16 and `z` 0.94, 1.1 and 1.26. If a move is not allowed, put the piece back
and say why with `chat_say`.

### 6. A house, a crate and a chime from files

```json
{
  "title": "A house, a crate and a chime from files",
  "steps": [
    { "op": "asset_put", "args": { "file": "assets/house.glb" } },
    { "op": "asset_put", "args": { "file": "assets/planks.png" } },
    { "op": "asset_put", "args": { "file": "assets/chime.wav" } },
    { "op": "spawn", "args": { "spec": { "id": "plinth", "pos": [0.9, 0.4, 0.4], "shape": { "kind": "box", "size": [0.5, 0.8, 0.5] }, "material": { "color": "#59636e" }, "body": { "type": "fixed" }, "tags": ["g-house"] } } },
    { "op": "spawn", "args": { "spec": { "id": "house", "pos": [0.9, 0.98, 0.4], "shape": { "kind": "box", "size": [0.24, 0.32, 0.24] }, "model": { "asset": "7774a6eb49c5ab90152885d15233fb55f134b2f23d98ec59e0eea2a0ef8c110d", "scale": 0.2, "offset": [0, -0.16, 0] }, "body": { "type": "dynamic", "mass": 0.5, "restitution": 0 }, "grabbable": true, "tags": ["g-house"] } } },
    { "op": "spawn", "args": { "spec": { "id": "crate", "pos": [-0.9, 0.2, 0.4], "shape": { "kind": "box", "size": [0.4, 0.4, 0.4] }, "material": { "texture": "63a3e0bc8135c2eda5f3367a0f2e8b67fec11d76e9f4b3859897f423579df7c5", "roughness": 0.9 }, "sound": { "asset": "3069359a5d9ad806a998c57a6fc1e08a0d1d8250a10f50f6767172262220a30a", "volume": 0.6 }, "body": { "type": "dynamic", "mass": 2 }, "grabbable": true } } },
    { "op": "play_sound", "args": { "id": "crate" }, "wait_s": 2 }
  ]
}
```

An `asset_put` step uploads a file and gets back its hash, which the next steps use. Over MCP that is
`asset_upload` with the file's absolute `path`. The hash
is that of the file's contents, so it can be written down here.

The house is 1.6 m high with its origin at its feet: `scale` makes it 0.32 m, and `offset` puts its feet at the bottom
of the box that it collides with. The crate is a plain box with a picture around it, and it is also where the chime comes
from. The three files were made by [`generate.js`](../protocol/examples/assets/generate.js).

### 7. A goal that keeps score by itself

```json
{
  "title": "A goal that keeps score by itself",
  "steps": [
    { "op": "set_physics", "args": { "physics": { "engine": "simple", "gravity": [0, -9.81, 0] } } },
    { "op": "spawn", "args": { "spec": { "id": "hoop-stand", "pos": [0.45, 0.45, 1], "shape": { "kind": "box", "size": [0.3, 0.9, 0.3] }, "material": { "color": "#59636e" }, "body": { "type": "fixed" }, "tags": ["g-hoop"] } } },
    { "op": "spawn", "args": { "spec": { "id": "hoop-ball", "pos": [0.45, 0.98, 1], "shape": { "kind": "sphere", "size": [0.08] }, "material": { "color": "#ffb020" }, "body": { "type": "dynamic", "mass": 0.3, "restitution": 0.8 }, "grabbable": true, "tags": ["hoop-ball", "g-hoop"] } } },
    { "op": "spawn", "args": { "spec": { "id": "hoop", "pos": [1.6, 0.6, -1.4], "shape": { "kind": "box", "size": [1.2, 1.2, 0.3] }, "material": { "color": "#44cc88", "opacity": 0.25 }, "body": { "type": "fixed", "sensor": true }, "tags": ["g-hoop"] } } },
    { "op": "spawn", "args": { "spec": { "id": "hoop-score", "pos": [1.6, 1.4, -1.4], "label": { "text": "0", "size": 0.2 }, "tags": ["g-hoop"] } } },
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
counting. `{score}` stands for the variable, `{other}` for what went into the goal. The last rule hears
the `goal` that the one before it emits. `rules_list` shows the variables and what went wrong; `rules_unload` ends the
game. The language: [the table](#the-table).

### 8. Planets that move by a script

```json
{
  "title": "Planets that move by a script",
  "steps": [
    { "op": "set_physics", "args": { "physics": { "engine": "none", "gravity": [0, 0, 0] } } },
    { "op": "spawn", "args": { "spec": { "id": "orbit-sun", "pos": [0, 1.2, 0.8], "shape": { "kind": "sphere", "size": [0.08] }, "material": { "color": "#ffcc33", "emissive": "#aa7700" }, "label": { "text": "Take a planet", "size": 0.05 }, "tags": ["g-orbit"] } } },
    { "op": "spawn", "args": { "spec": { "id": "orbit-one", "pos": [0.2, 1.2, 0.8], "shape": { "kind": "sphere", "size": [0.02] }, "material": { "color": "#c0a080" }, "body": { "type": "kinematic" }, "grabbable": true, "tags": ["planet", "g-orbit"] } } },
    { "op": "spawn", "args": { "spec": { "id": "orbit-two", "pos": [0.32, 1.2, 0.8], "shape": { "kind": "sphere", "size": [0.03] }, "material": { "color": "#6fa8dc" }, "body": { "type": "kinematic" }, "grabbable": true, "tags": ["planet", "g-orbit"] } } },
    { "op": "spawn", "args": { "spec": { "id": "orbit-three", "pos": [0.48, 1.2, 0.8], "shape": { "kind": "sphere", "size": [0.04] }, "material": { "color": "#e06666" }, "body": { "type": "kinematic" }, "grabbable": true, "tags": ["planet", "g-orbit"] } } },
    { "op": "rules_load", "args": { "name": "orbit", "vars": { "grabs": 0 }, "script": "const held = new Set();\n\nworld.on('tick', ({ dt }) => {\n  // The players can move the set.\n  const SUN = world.get('orbit-sun').pos;\n  for (const { id, pos } of world.entities('planet')) {\n    if (held.has(id)) continue;\n    const x = pos[0] - SUN[0];\n    const z = pos[2] - SUN[2];\n    const radius = Math.max(0.15, Math.hypot(x, z));\n    // The further out, the slower, as with real planets.\n    const angle = Math.atan2(z, x) + dt * 0.25 / radius ** 1.5;\n    // One that was put down somewhere else drifts back to the height of the sun.\n    const y = pos[1] + (SUN[1] - pos[1]) * Math.min(1, dt);\n    world.setPose(id, [SUN[0] + radius * Math.cos(angle), y, SUN[2] + radius * Math.sin(angle)]);\n  }\n});\n\nworld.on('grab', async ({ id }) => {\n  if (!world.get(id)?.tags?.includes('planet')) return;\n  held.add(id);\n  world.vars.grabs++;\n  await world.update('orbit-sun', { label: { text: `${world.vars.grabs} grabbed`, size: 0.05 } });\n});\n\nworld.on('release', ({ id }) => held.delete(id));\n" } }
  ]
}
```

With the engine `none` nothing moves by itself, so all motion here is the script's: it moves the `kinematic` planets on
every `tick` with `world.setPose`. This is how to make physics of your own. The script reads as follows:

```js
const held = new Set();

world.on('tick', ({ dt }) => {
  // The players can move the set.
  const SUN = world.get('orbit-sun').pos;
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

Take a planet out of its orbit and put it down elsewhere: it goes on from there, because the script reads where it is
on every tick. The API: [the script](#the-script).

### 9. Noughts and crosses that a puppet can play

```json
{
  "title": "Noughts and crosses that a puppet can play",
  "steps": [
    {"op": "spawn", "args": {"spec": {"id": "oxo-board", "pos": [0, 0.9, 1.2], "shape": {"kind": "box", "size": [0.44, 0.02, 0.44]}, "material": {"color": "#2f3b4a"}, "tags": ["g-oxo"]}}},
    {"op": "spawn", "args": {"spec": {"id": "oxo-line-1", "pos": [-0.07, 0.912, 1.2], "shape": {"kind": "box", "size": [0.008, 0.005, 0.42]}, "tags": ["g-oxo"]}}},
    {"op": "spawn", "args": {"spec": {"id": "oxo-line-2", "pos": [0.07, 0.912, 1.2], "shape": {"kind": "box", "size": [0.008, 0.005, 0.42]}, "tags": ["g-oxo"]}}},
    {"op": "spawn", "args": {"spec": {"id": "oxo-line-3", "pos": [0, 0.912, 1.13], "shape": {"kind": "box", "size": [0.42, 0.005, 0.008]}, "tags": ["g-oxo"]}}},
    {"op": "spawn", "args": {"spec": {"id": "oxo-line-4", "pos": [0, 0.912, 1.27], "shape": {"kind": "box", "size": [0.42, 0.005, 0.008]}, "tags": ["g-oxo"]}}},
    {"op": "spawn", "args": {"spec": {"id": "oxo-sign", "pos": [0, 1.25, 0.95], "label": {"text": "Noughts and crosses", "size": 0.045}, "tags": ["g-oxo"]}}},
    {"op": "spawn", "args": {"spec": {"id": "oxo-x1", "pos": [-0.34, 0.93, 1.0], "shape": {"kind": "box", "size": [0.07, 0.04, 0.07]}, "material": {"color": "#e06666"}, "grabbable": true, "tags": ["oxo", "g-oxo"]}}},
    {"op": "spawn", "args": {"spec": {"id": "oxo-x2", "pos": [-0.34, 0.93, 1.1], "shape": {"kind": "box", "size": [0.07, 0.04, 0.07]}, "material": {"color": "#e06666"}, "grabbable": true, "tags": ["oxo", "g-oxo"]}}},
    {"op": "spawn", "args": {"spec": {"id": "oxo-x3", "pos": [-0.34, 0.93, 1.2], "shape": {"kind": "box", "size": [0.07, 0.04, 0.07]}, "material": {"color": "#e06666"}, "grabbable": true, "tags": ["oxo", "g-oxo"]}}},
    {"op": "spawn", "args": {"spec": {"id": "oxo-x4", "pos": [-0.34, 0.93, 1.3], "shape": {"kind": "box", "size": [0.07, 0.04, 0.07]}, "material": {"color": "#e06666"}, "grabbable": true, "tags": ["oxo", "g-oxo"]}}},
    {"op": "spawn", "args": {"spec": {"id": "oxo-x5", "pos": [-0.34, 0.93, 1.4], "shape": {"kind": "box", "size": [0.07, 0.04, 0.07]}, "material": {"color": "#e06666"}, "grabbable": true, "tags": ["oxo", "g-oxo"]}}},
    {"op": "spawn", "args": {"spec": {"id": "oxo-o1", "pos": [0.34, 0.93, 1.05], "shape": {"kind": "torus", "size": [0.035, 0.012]}, "material": {"color": "#6fa8dc"}, "grabbable": true, "tags": ["oxo", "g-oxo"]}}},
    {"op": "spawn", "args": {"spec": {"id": "oxo-o2", "pos": [0.34, 0.93, 1.15], "shape": {"kind": "torus", "size": [0.035, 0.012]}, "material": {"color": "#6fa8dc"}, "grabbable": true, "tags": ["oxo", "g-oxo"]}}},
    {"op": "spawn", "args": {"spec": {"id": "oxo-o3", "pos": [0.34, 0.93, 1.25], "shape": {"kind": "torus", "size": [0.035, 0.012]}, "material": {"color": "#6fa8dc"}, "grabbable": true, "tags": ["oxo", "g-oxo"]}}},
    {"op": "spawn", "args": {"spec": {"id": "oxo-o4", "pos": [0.34, 0.93, 1.35], "shape": {"kind": "torus", "size": [0.035, 0.012]}, "material": {"color": "#6fa8dc"}, "grabbable": true, "tags": ["oxo", "g-oxo"]}}},
    {"op": "rules_load", "args": {"name": "oxo", "vars": {"x": "player", "o": "player", "turn": "x", "moves": 0, "over": false}, "script": "// Noughts and crosses for players and puppets. A seat (world.vars.x, world.vars.o) is 'player', or the\n// id of a puppet that is an agent's body: that agent is woken when it is its turn.\n// The players can move and turn the set: everything is worked out from where the board is now.\nconst turn = () => 2 * Math.atan2(world.get('oxo-board').rot[1], world.get('oxo-board').rot[3]);\nconst spin = (x, z, by) => [x * Math.cos(by) + z * Math.sin(by), z * Math.cos(by) - x * Math.sin(by)];\nconst fromBoard = ([x, y, z]) => {\n  const at = world.get('oxo-board').pos;\n  const [dx, dz] = spin(x, z, turn());\n  return [at[0] + dx, at[1] + y, at[2] + dz];\n};\nconst CELL = 0.14;\nconst LINES = [[0, 1, 2], [3, 4, 5], [6, 7, 8], [0, 3, 6], [1, 4, 7], [2, 5, 8], [0, 4, 8], [2, 4, 6]];\nconst board = Array(9).fill('');\nconst start = world.get('oxo-board').pos;\nconst homes = new Map(world.entities('oxo').map((p) => {\n  const [x, z] = spin(p.pos[0] - start[0], p.pos[2] - start[2], -turn());\n  return [p.id, [x, p.pos[1] - start[1], z]];\n}));\nconst sideOf = (id) => (id.startsWith('oxo-x') ? 'x' : 'o');\nconst round = (pos) => pos.map((n) => Math.round(n * 100) / 100);\nconst square = (i) => round(fromBoard([((i % 3) - 1) * CELL, 0.03, (Math.floor(i / 3) - 1) * CELL]));\nconst name = (i) => 'abc'[i % 3] + (Math.floor(i / 3) + 1);\nconst put = (id, pos) => world.update(id, { pos, rot: world.get('oxo-board').rot });\nconst sign = (text) => world.update('oxo-sign', { label: { text, size: 0.045 } });\n\nfunction reset() {\n  board.fill('');\n  for (const [id, pos] of homes) put(id, fromBoard(pos));\n  Object.assign(world.vars, { turn: 'x', moves: 0, over: false });\n  next();\n}\n\n/** Says whose turn it is, and wakes the agent if that seat is a puppet. */\nfunction next() {\n  const side = world.vars.turn;\n  const seat = world.vars[side];\n  const mark = side.toUpperCase();\n  sign(seat === 'player' ? `${mark} to move` : `${mark} to move: ${seat}`);\n  if (seat === 'player') return;\n  const rows = [0, 1, 2].map((r) => [0, 1, 2].map((c) => (board[r * 3 + c] ? sideOf(board[r * 3 + c]).toUpperCase() : '.')).join(' '));\n  const free = board.flatMap((b, i) => (b ? [] : [`${name(i)} [${square(i)}]`]));\n  const piece = [...homes.keys()].find((id) => sideOf(id) === side && !board.includes(id));\n  world\n    .wake(seat, `Noughts and crosses: your turn as ${mark}, with the puppet \"${seat}\". Rows 1 to 3, columns a to c:\\n${rows.join('\\n')}\\n` +\n      `Free: ${free.join(', ')}.\\nTake the piece with puppet_grab {\"entity\":\"${piece}\"} and put it down with puppet_release {\"at\":[x,y,z]} ` +\n      'at the coordinates of a free square. Then stop: you are woken again when it is your turn.')\n    .catch((err) => world.log(`${seat} was not woken: ${err.message}`));\n}\n\nworld.on('release', ({ id, data }) => {\n  if (!homes.has(id)) return;\n  const side = sideOf(id);\n  const who = data?.puppet ?? 'player';\n  const back = (why) => {\n    const at = board.indexOf(id);\n    put(id, at < 0 ? fromBoard(homes.get(id)) : square(at));\n    if (why) world.say(why);\n  };\n  if (world.vars.over) return reset();\n  if (board.includes(id)) return back('A piece that is on the board stays there.');\n  if (side !== world.vars.turn) return back(`It is ${world.vars.turn.toUpperCase()}'s turn.`);\n  if (who !== world.vars[side]) return back(`${side.toUpperCase()} is played by ${world.vars[side]}.`);\n  const { pos } = world.get(id);\n  const i = [0, 1, 2, 3, 4, 5, 6, 7, 8].find((n) => !board[n] && Math.hypot(pos[0] - square(n)[0], pos[2] - square(n)[2]) < CELL * 0.6);\n  if (i === undefined) return back('Put it on a free square of the board.');\n  board[i] = id;\n  put(id, square(i));\n  world.vars.moves++;\n  const won = LINES.some((line) => line.every((n) => board[n] && sideOf(board[n]) === side));\n  if (won || world.vars.moves === 9) {\n    world.vars.over = true;\n    sign(won ? `${side.toUpperCase()} wins. Move a piece to play again` : 'A draw. Move a piece to play again');\n    return;\n  }\n  world.vars.turn = side === 'x' ? 'o' : 'x';\n  next();\n});\n\nnext();\n"}}
  ]
}
```

A game with seats: `vars.x` and `vars.o` say who plays each side. `"player"` is either player's hand; anything else is
the id of a [puppet](#puppets-and-a-body-in-the-room). The script knows who moved from the `release` event, which has
`data.puppet` when a puppet let go, and puts a piece back when it was not that seat's turn.

When the seat to move is a puppet, the script calls `world.wake`: the agent whose body that puppet is gets a prompt
with the board, the free squares and their coordinates, and what to do. That agent needs no loop and no polling. It
moves the piece with `puppet_grab` and `puppet_release`, as a player would with a hand, and is woken again after the
other side has moved. With both seats on puppets that are bodies, two agents play each other. To let your own body
play O, look up its id with `puppet_list` and load the set with `"o"` set to it. The script:

```js
// Noughts and crosses for players and puppets. A seat (world.vars.x, world.vars.o) is 'player', or the
// id of a puppet that is an agent's body: that agent is woken when it is its turn.
// The players can move and turn the set: everything is worked out from where the board is now.
const turn = () => 2 * Math.atan2(world.get('oxo-board').rot[1], world.get('oxo-board').rot[3]);
const spin = (x, z, by) => [x * Math.cos(by) + z * Math.sin(by), z * Math.cos(by) - x * Math.sin(by)];
const fromBoard = ([x, y, z]) => {
  const at = world.get('oxo-board').pos;
  const [dx, dz] = spin(x, z, turn());
  return [at[0] + dx, at[1] + y, at[2] + dz];
};
const CELL = 0.14;
const LINES = [[0, 1, 2], [3, 4, 5], [6, 7, 8], [0, 3, 6], [1, 4, 7], [2, 5, 8], [0, 4, 8], [2, 4, 6]];
const board = Array(9).fill('');
const start = world.get('oxo-board').pos;
const homes = new Map(world.entities('oxo').map((p) => {
  const [x, z] = spin(p.pos[0] - start[0], p.pos[2] - start[2], -turn());
  return [p.id, [x, p.pos[1] - start[1], z]];
}));
const sideOf = (id) => (id.startsWith('oxo-x') ? 'x' : 'o');
const round = (pos) => pos.map((n) => Math.round(n * 100) / 100);
const square = (i) => round(fromBoard([((i % 3) - 1) * CELL, 0.03, (Math.floor(i / 3) - 1) * CELL]));
const name = (i) => 'abc'[i % 3] + (Math.floor(i / 3) + 1);
const put = (id, pos) => world.update(id, { pos, rot: world.get('oxo-board').rot });
const sign = (text) => world.update('oxo-sign', { label: { text, size: 0.045 } });

function reset() {
  board.fill('');
  for (const [id, pos] of homes) put(id, fromBoard(pos));
  Object.assign(world.vars, { turn: 'x', moves: 0, over: false });
  next();
}

/** Says whose turn it is, and wakes the agent if that seat is a puppet. */
function next() {
  const side = world.vars.turn;
  const seat = world.vars[side];
  const mark = side.toUpperCase();
  sign(seat === 'player' ? `${mark} to move` : `${mark} to move: ${seat}`);
  if (seat === 'player') return;
  const rows = [0, 1, 2].map((r) => [0, 1, 2].map((c) => (board[r * 3 + c] ? sideOf(board[r * 3 + c]).toUpperCase() : '.')).join(' '));
  const free = board.flatMap((b, i) => (b ? [] : [`${name(i)} [${square(i)}]`]));
  const piece = [...homes.keys()].find((id) => sideOf(id) === side && !board.includes(id));
  world
    .wake(seat, `Noughts and crosses: your turn as ${mark}, with the puppet "${seat}". Rows 1 to 3, columns a to c:\n${rows.join('\n')}\n` +
      `Free: ${free.join(', ')}.\nTake the piece with puppet_grab {"entity":"${piece}"} and put it down with puppet_release {"at":[x,y,z]} ` +
      'at the coordinates of a free square. Then stop: you are woken again when it is your turn.')
    .catch((err) => world.log(`${seat} was not woken: ${err.message}`));
}

world.on('release', ({ id, data }) => {
  if (!homes.has(id)) return;
  const side = sideOf(id);
  const who = data?.puppet ?? 'player';
  const back = (why) => {
    const at = board.indexOf(id);
    put(id, at < 0 ? fromBoard(homes.get(id)) : square(at));
    if (why) world.say(why);
  };
  if (world.vars.over) return reset();
  if (board.includes(id)) return back('A piece that is on the board stays there.');
  if (side !== world.vars.turn) return back(`It is ${world.vars.turn.toUpperCase()}'s turn.`);
  if (who !== world.vars[side]) return back(`${side.toUpperCase()} is played by ${world.vars[side]}.`);
  const { pos } = world.get(id);
  const i = [0, 1, 2, 3, 4, 5, 6, 7, 8].find((n) => !board[n] && Math.hypot(pos[0] - square(n)[0], pos[2] - square(n)[2]) < CELL * 0.6);
  if (i === undefined) return back('Put it on a free square of the board.');
  board[i] = id;
  put(id, square(i));
  world.vars.moves++;
  const won = LINES.some((line) => line.every((n) => board[n] && sideOf(board[n]) === side));
  if (won || world.vars.moves === 9) {
    world.vars.over = true;
    sign(won ? `${side.toUpperCase()} wins. Move a piece to play again` : 'A draw. Move a piece to play again');
    return;
  }
  world.vars.turn = side === 'x' ? 'o' : 'x';
  next();
});

next();
```

`world.wake` reaches only a puppet that is an agent's body, at most six times a minute for one agent, so that a game that
runs away does not use up its turns. What it sends is marked for the agent as coming from the rule set, not
typed or said by a player, with who last pressed, took or let go of something while the set ran.

### Audio zones (Quiet Zone booths and effect regions)

An **audio zone** is a replicated entity with an `audio_zone` component and a `shape` (`cylinder`, `box`, `sphere`,
`capsule`, `cone`, or `torus`). Each client evaluates its own listener position against all zones every frame and
applies the winning effect locally to voice chat, agent voices, screens/direct window videos, and world sounds.
When zones overlap, higher `priority` wins; ties go to smaller shape volume, then entity `id`.

Create one with `world_build`:

```text
root = Scene([quiet], "quiet-zone")
quiet = AudioZone([2.5, 0, 1.5], "quiet", 0.15, 1.2, 2.4, "Quiet Zone")
```

Shorthands `"quiet"` (`muffled`, default gain `0.2`) and `"mute"`/`"silent"` (`muffled`, gain `0`) work alongside the
profiles `normal`, `muffled`, `reverb`, `cathedral`, `underwater`, `echo`, `radio`, and `bright`. Optional positional
arguments after `label` are `color`, `shape` (`"cylinder"`, `"box"`, `"sphere"`), `priority`, `targets`
(`["all"]`, `"voice"`, `"agents"`, `"screens"`, `"world"`), and `muteMic` (`true` to also mute the player's outgoing
microphone to others while inside; push-to-talk to the player's own agent still works via a cloned track).

For custom shapes or exact parameters (`fade_s`, `lowpass_hz`, `wet`, `mute_mic`), call `world_spawn`:

```json
{
  "id": "quiet-booth",
  "pos": [2.5, 1.2, 1.5],
  "shape": { "kind": "cylinder", "size": [1.2, 2.4] },
  "material": { "color": "#6366f1", "opacity": 0.14 },
  "label": { "text": "Quiet Zone" },
  "audio_zone": { "profile": "muffled", "gain": 0, "priority": 10, "targets": ["all"], "fade_s": 0.2, "mute_mic": true }
}
```

Players standing inside a zone fire `audio_zone_enter` / `audio_zone_leave` events (with `id` = zone entity id and
`peer_id` = player). In scripts, `world.audioZones()` returns all zone entities and `world.players()` includes
`audio_zone` on `local` and `remote` while inside one. Opening a zone's gizmo menu lets players adjust its volume,
switch its profile, toggle **Mute mic inside**, or toggle **Bypass zones (me)** locally without affecting anyone else
(bypass also unmutes a zone-muted mic).
