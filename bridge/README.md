# vr-lobby-bridge

> **Legacy bridge.** This is the full-featured protocol v2 bridge, kept as an alternative during the transition. The
> strict forwarder-only bridge is [`minimal-bridge/`](../minimal-bridge/README.md)
> ([plan](../docs/MINIMAL-BRIDGE-PLAN.md)). Only bug fixes and compatibility work go here.

The lobby's local bridge as one Rust program: the lobby page and the Steam Frame client speak to it
as [protocol v2](../protocol/bridge-v2.md) says. It replaces the deprecated, removed JavaScript/Node
bridge (`tools/lobby-bridge/`), and all bridge work lives here. Plan:
[docs/RUST-LOBBY-BRIDGE-PLAN.md](../docs/RUST-LOBBY-BRIDGE-PLAN.md). Using it, step by step:
[the guide](../docs/AGENT-WORLD-GUIDE.md).

## Build and test

```sh
cd bridge
cargo build --release          # target/release/vr-lobby-bridge
cargo test
cargo clippy --all-targets -- -D warnings
cargo deny check               # no copyleft dependencies
cargo fmt -p vr-lobby-agent-ui -p vr-lobby-bridge-proto -p vr-lobby-bridge -p vr-lobby-updater
```

Do not run `cargo fmt --all`: it also reformats `frame/`, because this workspace uses its `proto` crate.

CI runs the tests with [cargo-nextest](https://nexte.st) (`cargo nextest run`, settings in
`.config/nextest.toml`): every test in a process of its own, all of them side by side, which is
quicker than `cargo test`. Both must pass, so a test may not lean on another one having run before
it, nor share a port, a file or a variable of the environment with one.

### What CI and a release do

- `.github/workflows/bridge-ci.yml`: lint and tests on Windows and Linux ARM, and the license check.
  It runs on a push to any branch but `main` that touches what the bridge is built from, so a
  branch needs no pull request to be tested (a pull request from a fork is tested too; one from a
  branch of this repository is not tested a second time). A newer push to the same branch ends
  the run before it. Branches read `main`'s caches and save none.
  The compiled tests are kept under a key made of everything they are compiled from (`bridge/`,
  `frame/crates/proto/`, `protocol/`), so a run that changes none of it compiles nothing. A test
  that includes a file from another folder needs that folder added to the key there.
- `.github/workflows/release-bridge.yml`: a push to `main` that changes what the bridge is built
  from is release `0.2.<run number>`. Runs for pushes close together build and test side by side.
  Only publishing waits its turn, and a run whose turn comes after a newer commit's release is out
  does not publish, so releases appear in the order of the commits and the newest commit always
  gets one. `vr-lobby-bridge update` installs the highest version, not the latest published.
- A commit is not tested twice. To release a change: push the branch, wait for Bridge CI there
  (`gh run list --branch <branch> --workflow bridge-ci.yml --commit <sha>`), then move `main`
  forward to that very commit. The release's `tested` job looks for the run and leaves the tests
  out, saying which run it relied on; the build and the signing still happen on `main`. It
  relies on a run only when all of this holds, and otherwise runs the tests as before:
  the same commit hash (not a merge, rebase or squash); a run of Bridge CI in this repository
  started by a branch push or by hand (not a pull request's, which tests a merge); finished and
  green at its first attempt, with exactly the five jobs the release requires; and nothing under
  `.github/` changed by the push, so that the run used the workflows `main` had. A change to the
  workflows is therefore always tested on `main`, by the workflows it brings: whoever can push to
  `main` can still weaken them there, in plain sight, as before.
  The jobs' names are listed in `release-bridge.yml`; change them there with `bridge-ci.yml`.
- When the tests are left out, `main` saves no test caches for that commit. Start Bridge CI on
  `main` by hand (`gh workflow run bridge-ci.yml --ref main`) after a change to `Cargo.lock`, so
  that branches find the dependencies built.

After a change to the wire types, regenerate the schema and the TypeScript mirror:
`cargo run -p vr-lobby-bridge-proto --bin export_schema`.

## Run a node

```sh
vr-lobby-bridge config init        # writes config.toml
vr-lobby-bridge serve --origin https://<owner>.github.io/vr-lobby/
vr-lobby-bridge pair               # prints the pairing link, to a terminal only
```

| Command | What it does |
| --- | --- |
| `serve` | `/v2/page` for the lobby page, `/mcp` for agents |
| `serve --stdio` | the same, and MCP on stdin and stdout; ends when the agent leaves |
| `stt-check <url\|cmd> <wav>` | tries a speech backend with a recording |
| `tts-check <url\|cmd> <text>` | tries a [voice](#voices) with a sentence |
| `mcp-stdio --url <url>` | passes MCP on between stdin/stdout and a running bridge |
| `run-example <files>` | carries out Agent World example files |
| `config init\|check\|path\|edit` | the configuration |
| `providers list\|add\|remove\|test\|default` | the ACP providers in it |
| `providers discover` | endpoints heard on this network |
| `endpoint` | runs agents and speech for a node on another computer |
| `tray [--mode node\|endpoint]` | the bridge with an icon in the tray or menu bar |
| `service install\|uninstall\|status\|restart` | keeps the bridge running |
| `update [--check]` | installs the newest signed release over the program |
| `secret set\|new <name>` | puts a secret in the OS credential store |
| `video list\|info\|pair\|apps\|start\|stop\|status` | the video sources |

The configuration directory is `%APPDATA%\vr-lobby-bridge`,
`~/Library/Application Support/vr-lobby-bridge` or `$XDG_CONFIG_HOME/vr-lobby-bridge`;
`--config-dir` or `VR_LOBBY_BRIDGE_CONFIG_DIR` overrides it.

## The tray

`vr-lobby-bridge tray` (on Windows also `vr-lobby-bridge-tray.exe`, which opens no console) runs
the node or the endpoint, as `role` or `--mode` says, with an icon whose colour is the state: grey
idle, green paired, blue working, orange waiting for permission, red not running. Its menu opens
`config.toml`, reloads it, copies the pairing link or the endpoint's address, opens the logs, lists
the endpoints heard on the network, checks for updates and sets start at login.

A reload takes what it can without closing connections. A new address, token or certificate means
connecting again; a changed provider ends the hosted agent's conversations' processes and starts it
anew. A configuration that cannot be taken is refused as a whole and the one before stays.
`tray.auto_reload_config = true` reloads when the file is saved.
A change to providers other than the one in use leaves the open conversations running.

There is one tray per configuration directory, and it and `serve` cannot both listen on the same
port: with the tray, do not also run the node as a service. On Linux the tray needs a desktop with
a status notifier area.

## Updates

A release is tagged `bridge-v<version>` and has one archive per system, `SHA256SUMS` and an Ed25519
signature of it. `update` installs only what is signed with the key the program was built with
(`VR_LOBBY_RELEASE_PUBKEY`), so a program built from source updates nothing. The files are swapped
by renaming and put back if the new program does not start. The copy that the service and start at
login run is brought up to date with them.

## The hosted agent

With a `[[providers]]` entry the node runs an agent over ACP, and the player talks to it from the
lobby. It builds its VR panel with the `ui_*` tools and asks in VR before it acts.

```toml
[[providers]]
id = "claude"
command = "claude"     # opencode | claude | codex | pi | cursor | copilot | qwen | antigravity, or a command
```

`vr-lobby-bridge providers test claude` starts it once and says what it found. A provider has one of
`command` (started here), `endpoint` with `agent` and `secret_ref` (started by an endpoint, below),
or `url` (a server that speaks ACP over HTTP or WebSocket; only one on this computer can reach the
room's tools). `node.projects` names up to four folders an agent started here may also work in.

## Settings from the lobby

The wrist menu's **Bridge** tab shows what the node runs with and changes a few things in `config.toml`: which of its
agents, and whether its voice, are lent to personas (`[offers]`), the usual
voice (of `tts.voices`), the language spoken, words while speaking, each screen's resolution, frame rate and bitrate,
whether the tray looks for updates and takes edits at once, and whether the shared pack is used
(it also shows which one is). It can also have the file read again
([protocol](../protocol/bridge-v2.md#31-settings)).

## Changing what is built in

Files in `overrides/` in the config directory (`vr-lobby-bridge config path` shows where) take the
place of what is compiled into the bridge. Without them everything is as built.

| File | What it changes |
|---|---|
| `prompt.md` | What a hosted agent is told first. Its opening sentence stays, and so does the note about your project folders. |
| `guide.md` | The panel guide (`ui_get_guide`). |
| `recipes/<name>.md` | Replaces the recipe of that name, or adds one, which the guide and the list then name with its first heading. `recipes/README.md` replaces the list. |
| `tools.toml` | Tool descriptions, the server's instructions, and which room tools a hosted agent asks about. |
| `agents.json` | The agent catalog: an entry of a known name changes the fields it gives, another name adds an agent. |

```toml
# tools.toml
ask = ["world_clear"]          # ask me before these
unasked = ["puppet_move_to"]   # and not before these

[instructions]
hosted = """..."""             # or pulling, for agents that connect by themselves

[descriptions]
world_spawn = """..."""
```

```json
{ "agents": [
  { "name": "codex", "launchCommand": "npx -y @agentclientprotocol/codex-acp@2.18.0" },
  { "name": "mine", "label": "Mine", "launchCommand": "mine --acp", "installHint": "Install mine." }
] }
```

The texts apply to the next conversation or tool listing, without a restart. `agents.json` is read
with `config.toml`, so reload after changing it. `vr-lobby-bridge config check` lists the files in
use and says what is wrong with any of them. A file that cannot be used is logged and left out,
with one exception: with a broken `tools.toml` the hosted agent asks before every room tool, as the
file may have said to ask about one.

These files say among other things what an agent may do without asking. Keep the folder out of
`node.projects`.

### Extensions

Folders in `extensions/` beside it add to the bridge without a rebuild or a release: a tool that
the page carries out, the wording of what the lobby says, another way to say a spoken command, a
new spoken command for conversations written as a sandboxed script, a prompt, recipes and
behaviors. `extensions/extensions.toml` lists the folders
in use. What a folder may hold, the `run` forms of a tool, and what such a file can never do:
[docs/BRIDGE-EXTENSIONS.md](../docs/BRIDGE-EXTENSIONS.md). A tool from a file is asked about until
`overrides/tools.toml` lists it as `unasked`. Keep this folder out of `node.projects` too.

**The shared pack** is the same kind of folders for both players: kept in the repository's
[`pack/`](../pack/README.md), published signed beside the lobby page on every push to `main`, and
fetched by each released bridge within about a minute while a page is open. It is the lowest layer
of files, so anything of your own comes before it; its tools are always asked about; and a pack
that fails a check never replaces the last good one, which the bridge keeps in `pack/` in the
configuration directory. `[pack] source = "builtin"` in `config.toml`, or the switch in the wrist
menu's Bridge tab, turns it off, `[pack] pin` holds the bridge to one pack, and `config check`
shows which pack is in use. What a pack can never do and how it is signed:
[docs/BRIDGE-EXTENSIONS.md](../docs/BRIDGE-EXTENSIONS.md#the-shared-pack).

Scripts run in a sandbox. The bridge checks that, and where the file came from, for every script
all the same: one that is **not sandboxed and did not come from this PC** does not
run until you approve exactly that text. The lobby asks you: a window that is part of the bridge and
the page, which no extension, script or agent can change or answer, with **Run it** and **Do not
run it**. `vr-lobby-bridge scripts blocked`, `approved`, `refused` and `revoke` show and undo your
answers, and `scripts approve <hash>` at a terminal is there for when no page is open.
`config check` names what waits and what runs without a sandbox. Nothing can be in either state
today; the rule, what "sandboxed" means, who can answer and what a changed page could do:
[docs/BRIDGE-EXTENSIONS.md](../docs/BRIDGE-EXTENSIONS.md#which-scripts-run).

## Auto-approve

With it on, the hosted agent is allowed what it asks for without you being asked: commands and file
changes too, on the computer it runs on. The switch is on the agent's panel, and turning it on asks
you to confirm. It is kept as `[node] auto_approve` in `config.toml`, so it holds after a restart
until you switch it off.

## Personas

Agents the two players set up together in the room: name, instructions, model, voice and tools. You declare once, in
`config.toml`, what your bridge may lend (`[[offers.agents]]`, `[[offers.voices]]`, `[[offers.mcp]]`); the rest is
picked in VR, and nothing runs until you have allowed it there. What to write, what is enforced and what is not:
[docs/PERSONAS.md](../docs/PERSONAS.md).

## Puppets and saved behaviors

The `puppet_*` tools give an agent heads in the room that it moves, sees from and speaks with
([docs/EMBODIED-AGENTS.md](../docs/EMBODIED-AGENTS.md)). The hosted agent asks before it uses one that
acts; `puppet_list` and `puppet_sense` only look.

A behavior is a rule script kept by name (`behavior_list`, `behavior_save`, `behavior_remove`, and
`rules_load` with `behavior`). `follow` and `keeper` come with the bridge. Saved ones are
`behaviors/<name>.js` in the configuration directory and can be read and edited there; one with the
name of a built-in one takes its place. Saving and removing them still asks the player.

## Agents and speech on another computer

On the other computer (macOS or Linux):

```sh
vr-lobby-bridge config init --role endpoint
vr-lobby-bridge secret new endpoint_token     # printed once: store it on the VR computer too
vr-lobby-bridge service install               # copies itself to ~/.local/bin and keeps running
```

```toml
role = "endpoint"

[endpoint]
bind = "0.0.0.0:47820"      # or interface:en0:47820, or tailscale:47820
# mdns = true               # advertised as _vr-lobby._tcp, under vr-lobby-<computer>.local
# extra_path = ["/opt/homebrew/bin", "~/.local/bin"]
# tls_cert = "cert.pem"
# tls_key = "key.pem"

[[agents]]
id = "claude"
catalog = "claude"          # or command = "…", or command_glob = "~/tools/opencode-*/opencode acp"
# [[agents.extra_mcp]]      # MCP servers of this computer that the agent gets as well
# name = "t3"
# url = "http://127.0.0.1:3773/mcp"

# [stt]                     # optional: this computer writes down speech for the node
# [tts]                     # optional: this computer speaks for the node, see Voices
```

On the VR computer, after `vr-lobby-bridge secret set endpoint_token`:

```toml
[[providers]]
id = "mac-claude"
endpoint = "ws://vr-lobby-<computer>.local:47820"
agent = "claude"
secret_ref = "keyring:endpoint_token"

[stt]
protocol = "deepgram"
url = "ws://vr-lobby-<computer>.local:47820/v1/listen"
secret_ref = "keyring:endpoint_token"

[tts]
protocol = "openai"
url = "http://vr-lobby-<computer>.local:47820/v1/audio/speech"
secret_ref = "keyring:endpoint_token"
```

For voices, the endpoint has a `[tts]` of its own, of [any protocol](#voices), and offers it as
OpenAI's `/v1/audio/speech` (WAV only). So the node is configured the same way whatever speaks over
there. The node's `voice` and `voices` are sent on; its `model` is ignored, and a voice that the
endpoint's own `voices` does not list is refused. An endpoint from before this answers 404, which
the node's log says.

The node opens the connection; the VR computer needs no open port. The agent's workspace is on the
endpoint (`<config dir>/agents/<id>/workspace`), and the room's tools reach back through the same
connection. Every route of an endpoint needs the token, and none takes a web page. Without
`tls_cert` the token and the audio cross the network unencrypted, so use that only on a network you
trust or a Tailscale address. A certificate must be one the VR computer's system trusts.

Other ACP clients can use `/agents/<id>/acp` (HTTP or WebSocket) with the same token.

## Secrets

`config.toml` holds no secret, only where one is:

- `keyring:<name>`: the OS credential store, filled with `vr-lobby-bridge secret set <name>`
- `file:<path>`: a file only you can read
- `env:<VARIABLE>`

The pairing token is in the configuration directory, readable by you only. It is never logged.

## Speech

`/v1/listen` speaks Deepgram's streaming protocol (16 kHz mono PCM16 in binary frames; `Finalize`,
`CloseStream`, `KeepAlive`), whatever writes the words down behind it. `/v1/audio/transcriptions`
takes a WAV the way OpenAI's API does. Both need the pairing token. `[stt]` in `config.toml` names
the backend:

| `protocol` | `url` or `cmd` | Text while speaking |
| --- | --- | --- |
| `deepgram` | `ws[s]://…/v1/listen` | the server's |
| `openai-realtime` | `ws[s]://…/v1/realtime`, `dialect = "ga"`, `"beta"` or `"vllm"` | the server's |
| `openai-batch` | `http[s]://…/v1/audio/transcriptions` | by sending what was said so far again |
| `wyoming` | `tcp://host:port` | if the server streams |
| `cmd` | a command with `{file}` | none |

For the model a running [FluidVoice](https://github.com/altic-dev/FluidVoice) app has loaded, with
its local API on (it listens on that computer only):

```toml
[stt]
protocol = "openai-batch"
url = "http://127.0.0.1:47733/v1/audio/transcriptions"
```

- A recording has no length limit. One over about ten minutes is written down in parts.
- A backend that fails or is busy is tried again with the whole recording. When the bridge gives
  up it sends an `Error` and keeps the recording; another `Finalize` tries again.
- A client keeps its recording until the result marked `from_finalize` arrives, and after an
  `Error` or a lost link sends all of it again on a new connection
  ([`listenStream.ts`](../web/src/audio/listenStream.ts) does).
- `partials` (for `openai-batch`) is on by default for a server on the same computer only: each
  partial is another upload.

`web/scripts/check-listen.mjs` checks the whole way in a real Chromium.

## Voices

With `[tts]`, what an agent says (`lobby_say`, the HTTP `say`, a hosted agent's answer) is also
said aloud. It is shown in writing first, then turned into sound, and the page plays it from where
the agent's body has its head. Each player hears it only after turning voices on in the page. Without
`[tts]` it is only written.

The bridge makes no speech itself. `[tts]` names what does:

| `protocol` | `url` or `cmd` | For example |
| --- | --- | --- |
| `openai` | `http[s]://…/v1/audio/speech` | Kokoro-FastAPI, Speaches, LocalAI, OpenAI, an [endpoint](#agents-and-speech-on-another-computer) |
| `wyoming` | `tcp://host:port` | wyoming-piper |
| `cmd` | a program with `{file}`, where it writes the sound; the text is on its standard input; no shell | macOS `say`, Windows System.Speech |

`voice` is the usual voice. `voices` lists those an agent can give a puppet of its own with
`puppet_voice`; without the list any name is tried. A `cmd` has such voices only if it takes
`{voice}`. `openai` also takes `model` and `secret_ref`. A WAV, MP3 or Ogg of at most 4 MiB is
taken. What is said aloud is at most 600 characters, without markup and addresses; one thing is made
at a time, at most three answers wait, and one that takes over 30 seconds or fails is only logged.

The first sentence of what is said is made by itself, to be heard sooner; the rest follows as one
sound, begun shortly before the one playing ends. A hosted agent's answer is spoken sentence by
sentence while it is being written, not after it. So what it writes before using a tool is heard too,
and what it wrote before calling `lobby_say`. Thoughts and fenced code are left out. Stopping it
drops what waits, not the sound that is already playing.

Agents are asked to call `lobby_say` first, with a quick reaction, before they work on a request. A
hosted agent that calls it a second time in a turn speaks for itself: its answer is then neither
said nor shown again as a caption.

```sh
vr-lobby-bridge tts-check config "Can you hear me?" --out hello.wav
```

On an Apple Silicon Mac, [`tools/voice-tts`](../tools/voice-tts/README.md) is an `openai` server with
quick and expressive voices.

### Piper (runs natively)

[wyoming-piper](https://github.com/OHF-Voice/wyoming-piper) with [uv](https://docs.astral.sh/uv/):

```sh
uvx --python 3.13 --from "wyoming-piper>=2" wyoming-piper --voice en_US-lessac-medium --uri tcp://127.0.0.1:10200 --data-dir piper-voices --download-dir piper-voices
```

Without uv, with Python 3.10 to 3.14: `python3 -m venv piper`, `piper/bin/pip install "wyoming-piper>=2"`,
then `piper/bin/wyoming-piper` with the same arguments (on Windows `piper\Scripts\`, not tried). Keep
the `>=2`: where no current release fits the Python, pip otherwise takes an old one that does not
start.

```toml
[tts]
protocol = "wyoming"
url = "tcp://127.0.0.1:10200"
voices = ["en_US-lessac-medium", "en_US-amy-medium", "en_GB-alan-medium"]
```

[Listen to the voices](https://rhasspy.github.io/piper-samples/). One that is not there yet is
downloaded when first asked for, and that first sentence may be too late to be heard. Wyoming has no
key and no encryption: use it on this computer or a private network.

### Kokoro (Docker, OpenAI's API)

[Kokoro-FastAPI](https://github.com/remsky/Kokoro-FastAPI), about 1.5 GB to download:

```sh
docker run -p 127.0.0.1:8880:8880 ghcr.io/remsky/kokoro-fastapi-cpu:latest
```

```toml
[tts]
protocol = "openai"
url = "http://127.0.0.1:8880/v1/audio/speech"
voice = "af_heart"
voices = ["af_heart", "af_bella", "am_michael"]
```

[Speaches](https://speaches.ai/) and [LocalAI](https://localai.io/) offer the same API and need
`model` (not tried). So does OpenAI, with `model`, `voice` and `secret_ref` (not tried); what
agents say then goes to them.

### macOS `say` (nothing to install)

```toml
[tts]
protocol = "cmd"
cmd = "say -v {voice} --data-format=LEI16@22050 -o {file} -f -"
voice = "Samantha"
voices = ["Samantha", "Daniel", "Karen"]
```

`say -v '?'` lists the voices; `say` speaks a name it does not have in the system's voice, without
saying so. A puppet's voice has to be a name without spaces.

### Windows System.Speech (nothing to install; not tried)

Save as `C:\Tools\speak.ps1`:

```powershell
param([string]$Out, [string]$Voice)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$text = (New-Object IO.StreamReader([Console]::OpenStandardInput(), [Text.Encoding]::UTF8)).ReadToEnd()
$speech = New-Object System.Speech.Synthesis.SpeechSynthesizer
if ($Voice) { $speech.SelectVoice("Microsoft $Voice Desktop") }
$speech.SetOutputToWaveFile($Out)
$speech.Speak($text)
$speech.Dispose()
```

```toml
[tts]
protocol = "cmd"
cmd = 'powershell -NoProfile -ExecutionPolicy Bypass -File C:\Tools\speak.ps1 {file} {voice}'
voice = "Zira"
voices = ["Zira", "David"]
```

## Video

A node forwards the screen of a computer that runs Sunshine or Apollo to the lobby page, without
transcoding. `vr-lobby-moonlight` speaks the Moonlight protocol; it is GPL-3.0 and so a program of
its own ([`sidecars/moonlight/`](../sidecars/moonlight/README.md)), which the bridge starts when
someone watches and ends when nobody does. Put it beside `vr-lobby-bridge` or on `PATH`.

```toml
[[video.sources]]
id = "laptop"
host = "<computer>.local"
# label = "Laptop", width = 1920, height = 1080, fps = 60, bitrate_kbps = 20000, app = "Desktop"
# control = false   # show the picture only: the page cannot use that computer's mouse
```

```sh
vr-lobby-bridge video pair laptop   # enter the PIN it shows in the host's web page
vr-lobby-bridge video apps laptop
```

The picture is `width` by `height`, whatever the computer's own screen is: give its native size
for a picture that is not scaled, and more `bitrate_kbps` with it (the default, 20000, is meant for
1080p). Apollo and Sunshine can cap it (**Maximum Bitrate** in their web page).

Clicking, dragging and scrolling on the forwarded screen in the room move that computer's mouse.
An Apollo host has to allow this for the paired device (Mouse Input, among the device's
permissions in Apollo's web page); Sunshine allows it by default.

Aim at the forwarded screen and hold A/X to dictate into whatever has the keyboard there; click the text
field first. It needs the Keyboard Input permission in Apollo, and follows the same **Mouse control**
switch. Undo and Clear appear beside the talk button. Only dictation is typed: there is no keyboard
otherwise.

In VR, the **Screens** page of the wrist menu lists the sources, shows or hides one, and has a **Mouse control**
switch. The page has the same switch beside its **Show** buttons. It is remembered in that browser.

Pictures reach the page over WebRTC on `127.0.0.1`, so only a browser on the node's computer can
watch; `/v2/video/ws?source=<id>` is the fallback for WebCodecs. There is no sound yet. The page
shares the picture with the friend like a captured screen: their browser gets a second encode, at
most 1920x1080, 30 fps and 12 Mbit/s, whatever the source is configured to.

`web/scripts/check-bridge-video.mjs` checks decoding in a real Chromium with a stand-in sidecar.

## Who may connect

- The node listens on `127.0.0.1` unless `node.bind` says otherwise, and refuses any other address
  without `node.allow_native_client`.
- `/v2/page` takes the local dev servers and `node.origins`, and needs the token. A client without
  an `Origin` header needs `node.allow_native_client` as well.
- `/mcp`, `/v2/world/op/{op}` and `/v2/asset` are for programs on this computer: a request with an
  `Origin` header, or for another host name, is refused.
- With `node.tls_cert` and `node.tls_key`, other computers are served over TLS only; programs on
  this one may still connect plainly.

## Releases

[`release-bridge.yml`](../.github/workflows/release-bridge.yml) builds and publishes a release from a
`bridge-v<version>` tag, and from every push to `main` that changes what the bridge is built from. It refuses to without the repository secret `VR_LOBBY_RELEASE_SIGNING_KEY`
(`openssl genpkey -algorithm ed25519`) and the variable `VR_LOBBY_RELEASE_PUBKEY`, its public half
(`openssl pkey -in key.pem -pubout -outform DER | tail -c 32 | base64`).

A release build also carries `VR_LOBBY_PACK_PUBKEY`, the public half of the key that the shared
pack is signed with (`VR_LOBBY_PACK_SIGNING_KEY`, used by
[`deploy-pages.yml`](../.github/workflows/deploy-pages.yml) only). It is a second key on purpose:
the pack key cannot sign a release.

Releases are for x86-64 Windows and ARM64 Linux. CI neither builds nor tests macOS, because
GitHub's macOS runners never picked up a job for this repository: on a Mac, build from source as
[above](#build-and-test) (and in `sidecars/moonlight/` for video), and run the tests there. `update`
does not work on a Mac: a newer release has no archive for it.

## Not there yet

Only test releases have been made, and an update from one to the next has not been done. Nothing
has been run on a headset. Video and the mouse have been tried with Apollo on Windows, not with
Sunshine. Voices have been made with wyoming-piper, Kokoro-FastAPI and macOS `say`, through an
endpoint on the same computer and to a stand-in page: not yet between two computers, and not heard
in the lobby. Endpoint mode has been tested between a Mac and a Windows PC. The tray menu has been
used on Windows; it has not been clicked through on macOS or run on a Linux desktop.
`service install` and start at login have been run on Windows only.
