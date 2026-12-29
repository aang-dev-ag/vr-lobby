# vr-lobby-bridge

The lobby's local bridge as one Rust program: the lobby page and the Steam Frame client speak to it
as [protocol v2](../protocol/bridge-v2.md) says. It replaces the Node bridge in
[`tools/lobby-bridge/`](../tools/lobby-bridge/README.md), which neither speaks to any more; that one
is kept until this one has been run on real hardware. Plan:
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
```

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
# audio = false     # the picture only, without the computer's sound
# mute_host = true  # silence that computer's own speakers while it is watched
```

```sh
vr-lobby-bridge video pair laptop   # enter the PIN it shows in the host's web page
vr-lobby-bridge video apps laptop
```

The picture is `width` by `height`, whatever the computer's own screen is: give its native size
for a picture that is not scaled, and more `bitrate_kbps` with it.

Clicking, dragging and scrolling on the forwarded screen in the room move that computer's mouse.
An Apollo host has to allow this for the paired device (Mouse Input, among the device's
permissions in Apollo's web page); Sunshine allows it by default. There is no keyboard.

Pictures reach the page over WebRTC on `127.0.0.1`, so only a browser on the node's computer can
watch; `/v2/video/ws?source=<id>` is the fallback for WebCodecs, for pictures only.

The computer's sound comes with the picture: the host's stereo Opus packets go to the page unchanged,
as a second track of the same connection. In the room it is heard from the screen, and the page passes
it on to the friend beside the picture; **Sound** in the page sets how loud each screen is. One's own
forwarded screen is silent in the room until it is turned on there, since that computer is usually
heard by itself; `mute_host = true` silences it at the source instead. Sound is in sync with the
picture only as far as the browser plays both as they arrive: the two are not tied to one clock.

Passing the picture on to a headset is not done.

`web/scripts/check-bridge-video.mjs` checks decoding of picture and sound in a real Chromium with a
stand-in sidecar; `web/scripts/check-screen-sound.mjs` checks passing the sound on between two lobby
pages.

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
`bridge-v<version>` tag. It refuses to without the repository secret `VR_LOBBY_RELEASE_SIGNING_KEY`
(`openssl genpkey -algorithm ed25519`) and the variable `VR_LOBBY_RELEASE_PUBKEY`, its public half
(`openssl pkey -in key.pem -pubout -outform DER | tail -c 32 | base64`).

## Not there yet

Only test releases have been made, and an update from one to the next has not been done. Nothing
has been run on a headset. Video and the mouse have been tried with Apollo on Windows, not with
Sunshine. Endpoint mode has been tested between a Mac and a Windows PC. The tray menu has been
used on Windows; it has not been clicked through on macOS or run on a Linux desktop.
`service install` and start at login have been run on Windows only.
