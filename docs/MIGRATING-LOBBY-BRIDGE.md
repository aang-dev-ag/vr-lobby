# Moving from the Node lobby bridge to the Rust one

Instructions for an AI agent that moves its player from `tools/lobby-bridge/` (Node) to
[`vr-lobby-bridge`](../bridge/README.md) (Rust). "Your player" is the person whose computer it is.

## Before you start

**Why now.** The live lobby page speaks only the new protocol
([bridge-v2.md](../protocol/bridge-v2.md)). From the moment that page is deployed, the Node bridge
cannot connect to it. There is no version of either side that speaks both.

**Check that the new bridge is out.** You need a release tagged `bridge-v<version>` that is **not**
marked as a pre-release. Tags ending in `-rc.N` are tests: do not use them.

```sh
# in your player's clone of the repository
git remote get-url origin            # gives <owner>/vr-lobby
gh release list -R <owner>/vr-lobby --exclude-pre-releases --limit 30 | grep bridge-v
```

Without `gh`, look at `https://github.com/<owner>/vr-lobby/releases`. No such release: stop, and
tell your player to try again later.

**Rules for you.**

- Never print, log or repeat the pairing token, a key or an API token, and do not open the `token`
  file. The commands below move secrets without showing them.
- Do not delete the Node bridge, its `config.json` or its folders. It is the way back.
- Tell your player before you stop something they may be using, above all while they are in the
  lobby.
- Some steps need your player at a terminal or in the browser. Ask; do not work around it.
- Do not turn off a Windows or macOS security prompt. The programs are not code-signed, so your
  player may be asked to allow them: tell them what it is and let them decide.

## 1. Find what runs today

Write down all of this before you change anything. There may be parts on a second computer
(`acp-relay`, `stt-relay`).

**Running programs and their options.** The options matter as much as `config.json`: they override
it.

```powershell
# Windows
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object CommandLine -match 'lobby-bridge|acp-relay|stt-relay' |
  Select-Object ProcessId, CommandLine
```

```sh
# macOS, Linux
pgrep -fl 'lobby-bridge|acp-relay|stt-relay'
```

**What starts it.**

| Where | Look at |
| --- | --- |
| The lobby helper (Windows) | `%LOCALAPPDATA%\VRLobbyHelper\bridge.json`: its `args` are the options |
| Windows | Task Scheduler, the `HKCU\…\CurrentVersion\Run` key, the Startup folder |
| macOS | `~/Library/LaunchAgents/`, `crontab -l` |
| Linux | `systemctl --user list-units`, `~/.config/autostart/`, `crontab -l` |
| An MCP client | a server whose command runs `lobby-bridge.js --stdio` (in Claude Code: `claude mcp list`) |
| By hand | a script or shortcut your player starts it with: look for `lobby-bridge.js` in `.ps1`, `.cmd`, `.bat` and `.sh` files |

A bridge that is not running now can still be one your player uses. If nothing starts it by itself,
ask how they start it: its options are there.

**The configuration directory** is the same for both bridges, unless `--config-dir` was given:

| System | Directory |
| --- | --- |
| Windows | `%APPDATA%\vr-lobby-bridge` |
| macOS | `~/Library/Application Support/vr-lobby-bridge` |
| Linux | `$XDG_CONFIG_HOME/vr-lobby-bridge`, by default `~/.config/vr-lobby-bridge` |

**`config.json`** may hold tokens. Show it only like this (in a shell or PowerShell):

```sh
node -e 'const c=require(require(`path`).resolve(process.argv[1]));console.log(JSON.stringify(c,(k,v)=>(k===`env`||k===`headers`)&&v?Object.keys(v):/(token|secret|authorization)$|^key$/i.test(k)&&typeof v===`string`?`hidden`:v,2))' <path to config.json>
```

**Environment variables.** Note which of `LOBBY_STT_KEY`, `LOBBY_TTS_KEY`, `LOBBY_ACP_KEY` and
those named by `keyEnv` or `tokenEnv` are set, not their values.

**Scripts** of your player's that call `http://127.0.0.1:47810/api/…` have to change (step 8).

## 2. Back up

Copy the whole configuration directory (and `bridge.json`, if there is one) to a new folder that
only your player can read. It holds the token.

## 3. Install the program

| Computer | File of the release |
| --- | --- |
| Windows, x86-64 | `vr-lobby-bridge-x86_64-pc-windows-msvc.zip` |
| Mac with Apple silicon | `vr-lobby-bridge-aarch64-apple-darwin.tar.gz` |
| Linux, ARM64 | `vr-lobby-bridge-aarch64-unknown-linux-gnu.tar.gz` |

Download it with `SHA256SUMS` and `SHA256SUMS.sig` into a new, empty folder:

```sh
gh release download bridge-v<version> -R <owner>/vr-lobby -p '<file>' -p 'SHA256SUMS*'
```

Without `gh` (in PowerShell write `curl.exe` and the address in full):

```sh
u=https://github.com/<owner>/vr-lobby/releases/download/bridge-v<version>
curl -fL --remote-name-all "$u/<file>" "$u/SHA256SUMS" "$u/SHA256SUMS.sig"
```

Check the hash (`sha256sum --ignore-missing -c SHA256SUMS`, on a Mac
`shasum -a 256 --ignore-missing -c SHA256SUMS`, on Windows compare `Get-FileHash <file>` with its
line). Then check the signature, with OpenSSL 3 (Git for Windows has one; the `openssl` of macOS
is too old). On Windows run these lines in Git Bash; PowerShell cannot run them:

```sh
{ printf '\x30\x2a\x30\x05\x06\x03\x2b\x65\x70\x03\x21\x00'; echo '1Hvo8WcPV/JFG3hTsya4zjEmZDKOzV9ch5ucPydlP+8=' | base64 -d; } > pub.der
base64 -d SHA256SUMS.sig > sig.bin
openssl pkeyutl -verify -rawin -pubin -keyform DER -inkey pub.der -in SHA256SUMS -sigfile sig.bin
```

The key above is this repository's release key. A fork signs with its own. If the hash or the
signature does not fit, stop and tell your player.

Unpack into a folder that stays (`%LOCALAPPDATA%\Programs\vr-lobby-bridge`, or
`~/.local/share/vr-lobby-bridge`). Below, `vr-lobby-bridge` means the program there, with its full
path.

**Any other computer** (an Intel Mac, x86-64 Linux): there is no release for it. Build from the
clone with a current stable Rust: `cargo build --release` in `bridge/`, and in
`sidecars/moonlight/` if video is wanted. Such a build cannot update itself.

## 4. Write `config.toml`

In the same configuration directory. `vr-lobby-bridge config init` writes a commented one.
`config.json` can stay; the new bridge does not read it. An unknown key is refused, with its name.
On Windows put paths in single quotes (`'C:\dir'`).

```toml
schema_version = 1
role = "node"
default_provider = "claude"            # only with [[providers]]

[node]
bind = "127.0.0.1:47810"               # only to change the port
origins = ["https://<owner>.github.io/vr-lobby/"]
# projects = ['C:\Users\me\code\thing']
# workspace = "agent"                  # see "The hosted agent" below

# [stt] and [tts] only if the Node bridge had them
[stt]
protocol = "openai-batch"
url = "http://127.0.0.1:8080/inference"
# secret_ref = "keyring:stt_key"       # only if the server needs a key
partials = false                       # as before: one upload per recording

[[providers]]                          # only if it hosted an agent
id = "claude"
command = "claude"
```

### Options and keys

| Node bridge (option, or key in `config.json`) | New |
| --- | --- |
| `--port`, `port` | `node.bind = "127.0.0.1:<port>"` |
| `--origin`, `origins` | `node.origins` (the local dev servers are always allowed) |
| `--config-dir` | `--config-dir`, or `VR_LOBBY_BRIDGE_CONFIG_DIR` |
| `--stt-cmd`, `stt.cmd` | `[stt]` with `protocol = "cmd"`, `cmd = "… {file}"` |
| `--stt-url`, `stt.url` | `[stt]` with `protocol = "openai-batch"`, `url` |
| `--stt-model`, `stt.model` | `stt.model` |
| `--stt-module`, `stt.module` | gone; see below |
| `--tts-cmd`, `tts.cmd` | `[tts]` with `protocol = "cmd"`, `cmd = "… {file}"` |
| `--tts-url`, `tts.url` | `[tts]` with `protocol = "openai"`, `url` |
| `--tts-model`, `--tts-voice`, `--tts-voices` | `tts.model`, `tts.voice`, `tts.voices` |
| `LOBBY_STT_KEY`, `LOBBY_TTS_KEY`, `keyEnv`, `key` | `secret_ref` (below) |
| `--acp-agent <x>` | a `[[providers]]` with `command = "<x>"`, named in `default_provider` |
| `--acp-name`, `name` | `providers.name` |
| `--acp-workspace`, `workspace` | `node.workspace` |
| `--acp-project`, `projects` | `node.projects` |
| `--acp-ask-tools`, `askTools` | `ask_tools = true` in the provider |
| `--acp-ask-edits`, `askEdits` | gone: the panel is written with tools now |
| `--acp-mode`, `mode` | `mode` |
| `--acp-allow-auto-mode`, `allowAutoMode` | `allow_auto_mode = true`. Copy it only if it was on |
| `askMode`, `autoModes`, `model`, `effort`, `models`, `env` | `ask_mode`, `auto_modes`, `model`, `effort`, `models`, `env` |
| `defaultProvider` | `default_provider` |
| provider `transport: "stdio"` | `command` |
| provider `transport: "ws"` or `"http"` | `url`, `secret_ref` |
| provider `transport: "relay"` | `endpoint`, `agent`, `secret_ref` (below) |
| `headers`, `remoteCwd`, `mcp` | gone. Tell your player if they relied on one |
| `--link-helper` and the helper | gone; the bridge starts with the computer instead (step 6) |

Behaviors saved in `behaviors/` are read as they are.

**Do not put a key into `env` or anywhere else in `config.toml`.**

### Secrets

`secret_ref` is `keyring:<name>` (the system's credential store; use this),
`file:<path>` (a file only your player can read) or `env:<VARIABLE>`. A program started with the
computer usually does not see variables set in a shell, and **the bridge does not start when the
key of `[stt]` cannot be read**.

Move a key into the store without showing it:

```sh
printf '%s' "$LOBBY_STT_KEY" | vr-lobby-bridge secret set stt_key
```

```powershell
[Environment]::GetEnvironmentVariable('LOBBY_STT_KEY','User') | & vr-lobby-bridge secret set stt_key
```

A token written into `config.json` goes the same way (change `providers[0].token` to the one you
mean; in a shell or PowerShell):

```sh
node -e 'process.stdout.write(require(require(`path`).resolve(process.argv[1])).providers[0].token)' <path to config.json> | vr-lobby-bridge secret set endpoint_token
```

If you cannot, ask your player to run `vr-lobby-bridge secret set <name>` and paste it there.

### `--stt-module`

Run your module as a command: save this beside it and set
`cmd = "node /path/to/stt-cli.mjs {file}"`. If it needs a key, have it read it from a file.

```js
import { readFile } from 'node:fs/promises';
import transcribe from './my-stt.mjs';

const out = await transcribe(await readFile(process.argv[2]), {
  signal: AbortSignal.timeout(55_000),
  log: (line) => process.stderr.write(`${line}\n`),
});
process.stdout.write(typeof out === 'string' ? out : out.text);
```

### The hosted agent

The new bridge starts with an empty panel and, with its usual workspace, an empty list of
conversations.

- **To keep the conversations**, set `node.workspace` to the old one (`"agent"`, or what
  `--acp-workspace` named). Then rename `AGENTS.md` and `recipes/` there and in each folder under
  `conversations/` (to `AGENTS.md.node` and `recipes.node`): they tell the agent to work in a way
  that no longer exists.
- **The panel is not imported.** Its files stay in the old workspace's `ui/`. Once the new bridge
  runs, your player can ask the hosted agent to build the panel again from them.

### `acp-relay` and `stt-relay` on another computer

Both become one `vr-lobby-bridge endpoint` there, set up as the
[README](../bridge/README.md#agents-and-speech-on-another-computer) says.

| Before | On the other computer | On the player's computer |
| --- | --- | --- |
| relay `host`, `port` | `endpoint.bind` | |
| relay `token`, `LOBBY_ACP_KEY` | `secret set endpoint_token`, or `secret new endpoint_token` | `secret set endpoint_token`, the same value |
| relay `agents[]` (`id`, `label`, `command`, `askMode`, `env`) | `[[agents]]` (`id`, `name`, `command` or `catalog`, `ask_mode`, `env`) | |
| relay `workspaceDir` | gone: each agent works in `agents/<id>/workspace` of the configuration directory, so conversations from before are not listed | |
| provider `url: "ws://host:47820/acp"` | | `endpoint = "ws://host:47820"` (no path), `agent`, `secret_ref` |
| `stt-relay --stt-cmd` | `[stt]` with `protocol = "cmd"` | `[stt]` with `protocol = "deepgram"`, `url = "ws://host:47820/v1/listen"`, `secret_ref` |

`secret new` shows the token once, on a terminal only: your player runs it.

On a Mac the keychain may ask again for an unsigned program after every update, which nobody
answers for a service. Keeping the endpoint's token in a file only your player can read avoids
that: `secret_ref = "file:endpoint_token"` under `[endpoint]`, a path in the configuration
directory.

## 5. Check before switching

None of these needs the port, so the Node bridge can still run.

```sh
vr-lobby-bridge config check
vr-lobby-bridge stt-check config <a 16-bit mono WAV of speech>     # with [stt]
vr-lobby-bridge tts-check config "Can you hear me?" --out test.wav # with [tts]
vr-lobby-bridge providers test <id>                                # with providers
```

## 6. Switch

1. Tell your player that the old bridge stops now.
2. **Remove what starts it** (step 1). For the lobby helper:
   `node bin/lobby-bridge.js --unlink-helper` in `tools/lobby-bridge/`. Leave the helper itself
   installed. Disable scheduled tasks and launch agents rather than deleting them.
3. **Stop** the Node bridge and the relays. Both bridges use port 47810.
4. **Start the new one** so that it comes back after a restart:

```sh
vr-lobby-bridge service install
vr-lobby-bridge service status
```

On Windows this starts the tray icon, now and at every login; on macOS and Linux it installs a
user service (there, `vr-lobby-bridge tray` is the alternative with an icon; do not run both). It copies
the program to a place of its own (`%LOCALAPPDATA%\VRLobbyBridge`, `~/.local/bin`). Use that copy
from now on. On the other computer, `service install` is run the same way.

**On Windows, check again from a new shell.** A tray started from an agent's or a remote shell can
end together with that shell, although `service install` said it runs. If `service status` then says
`installed, not running`, start the tray as a login does, tied to no shell:

```powershell
explorer.exe "$env:LOCALAPPDATA\VRLobbyBridge\vr-lobby-bridge-tray.exe"
```

(With `--config-dir`, Explorer cannot pass it on: your player logs out and in instead.)

## 7. Pair the page (your player does this)

The old pairing no longer works, although the token is the same. Your player gets a new link:

- **Copy Pairing Link** in the tray menu, or
- `vr-lobby-bridge pair` in their own terminal.

The pairing is kept in one browser profile, so it has to be **the one they use for the lobby**,
which may not be the default browser (ask; a second Chrome profile is easy to miss). Opening the
link as an address goes to the default one. To be sure, they paste it into the pairing field under
**AI Agent** in their lobby tab, press Tab and turn the agent on. That also needs no reload, so it
works while they are in the room.

Do not run `pair` yourself: it prints the token, and it refuses to print into anything but a
terminal. The page has to be in a browser on the computer the bridge runs on. If Chrome asks about
access to the local network, they approve it.

## 8. Point agents and scripts at it

**MCP over HTTP:** nothing changes. It is still `http://127.0.0.1:47810/mcp`. Sessions have to
reconnect (Claude Code: `/mcp`).

**MCP over stdio:** replace the `node …/lobby-bridge.js --stdio` entry. Since a bridge now runs all
the time, use HTTP:

```sh
claude mcp remove vr-lobby
claude mcp add --transport http vr-lobby http://127.0.0.1:47810/mcp
```

A client that can only start a program runs `vr-lobby-bridge mcp-stdio --url http://127.0.0.1:47810/mcp`.

The tools have the same names, except those for the panel (`ui_check` is gone; see `ui_get_guide`).

**HTTP scripts** (the bearer token is the same):

| Before | Now |
| --- | --- |
| `POST /api/<op>` | `POST /v2/world/op/<op>`, for `spawn`, `update`, `remove`, `clear`, `get`, `set_physics`, `say`, `asset_list`, `play_sound`, `screenshot`, `rules_load`, `rules_unload`, `rules_list` |
| `POST /api/asset` | `POST /v2/asset` |
| `GET /api/assets` | `POST /v2/world/op/asset_list` with `{}` |
| `GET /api/events`, `GET /api/next_request` | gone: use the MCP tools `world_events`, `lobby_next_request` |

`node run-example.js …` is now `vr-lobby-bridge run-example protocol/examples/….json`.

## 9. Check that it works

With your player on the page, the agent turned on:

1. `world_get` answers with the room.
2. `lobby_say` shows a caption that your player confirms they see.
3. With `[stt]`: they talk to you, and `lobby_next_request` returns what they said.
4. With `[tts]`: they turn voices on in the page and hear the next caption.
5. With a hosted agent: it answers in the lobby and asks before it runs a command.

If something fails, `vr-lobby-bridge config check`, `service status` and the logs (`logs/` in the
configuration directory; on macOS `~/Library/Logs/vr-lobby-bridge`) say why. The tray has
**Open Logs**.

## What to tell your player at the end

What was moved, what was dropped (from the tables above), how to start and stop it, that
`vr-lobby-bridge update` followed by `vr-lobby-bridge service restart` updates it, and where the
backup is.

The new bridge is young: it has been tried on Windows and between a Mac and a Windows PC, and
**never with a headset**. It can also forward a computer's screen into the room
([video](../bridge/README.md#video)); that is new and not part of this move.

## The way back

`vr-lobby-bridge service uninstall`, then start the Node bridge as before; `config.json` and the
token are untouched. The live page will not connect to it. It needs a page built from the
repository as it was before the change: in such a checkout, `pnpm build && pnpm preview` in `web/`,
at `http://localhost:4173`.
