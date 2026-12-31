# vr-lobby-minimal-bridge

The lobby's bridge, a strict forwarder: it gives the lobby page what a web browser
cannot do itself, and nothing else. Plan: [docs/MINIMAL-BRIDGE-PLAN.md](../docs/MINIMAL-BRIDGE-PLAN.md). Protocol:
[protocol/minimal-bridge-v1.md](../protocol/minimal-bridge-v1.md).

**Status (2026-12-29): implemented end-to-end across `minimal-bridge/` and `web/src/minimalBridge/`.** Guardrail limits:
`<= 500` code lines per `.rs` file, `<= 7,850` total code lines in `crates/vr-lobby-minimal-bridge/src/`, zero
`#[allow(...)]`.

## Scope

Two rules, checked by [`scripts/check-minimal-bridge.mjs`](../scripts/check-minimal-bridge.mjs):

1. **It only forwards**: the authenticated loopback or TLS link and OS secrets, allowlisted programs, the inbound
   `/mcp` JSON-RPC, allowlisted `http`/`ws`/`tcp`/`udp` endpoints, the Moonlight sidecar with WebRTC (picture and
   sound) and input (mouse, keyboard, touch, pen, gamepads), and opt-in raw `web_fetch`, `open_url` and `file_read`. No product logic, UI state, prompts, schemas, audio processing or HTML
   parsing: those are `web/src/minimalBridge/`'s.
2. **`config.toml` declares capabilities only**: which features are on, the URLs, protocols or programs behind them,
   and the host's security boundaries.

It listens on port `47815`.

## Layout

- `crates/minimal-bridge-proto`: the wire types and their TypeScript and JSON Schema export.
- `crates/vr-lobby-minimal-bridge`: the program. `src/contracts.rs` is what its modules share.

All dependencies of the planned modules are already declared. `keyring` itself is not among them: its default Linux
store pulls in a banned crate, so the platform stores are used with `keyring-core`, and on Linux that is the kernel
keyring, which does not outlive a reboot.

## What an entry can say

| Entry | Choices |
|---|---|
| `[[features.executables]]` `kind` | `stdio-lines` (lines), `stdio-bytes` (bytes as they are), `pty` (in a terminal), `oneshot-file` (runs once) |
| `file_ext` | the ending of the `{file}` of a `oneshot-file`; `wav` when absent |
| `provides`, on an executable or an endpoint | what it is for: a list of `stt`, `tts`, `mcp`; the page offers it for that alone. `[]`: none of these. Where it is left out, the page goes by the id, and offers a `oneshot-file` for speech only when the id says so (`tts`, `say`, …; `stt`, `whisper`, …) |
| `grace_ttl_s` | how long a running program outlives the page's connection: 60 s, at most 86400 |
| `[[features.endpoints]]` `protocol` and `url` | `http` (`http://`, `https://`), `ws` (`ws://`, `wss://`), `tcp` (`tcp://`, or `tls://` with a verified certificate), `udp` (`udp://`) |
| `auth`, with `secret_ref` | `none`, `bearer`, `token`, `ws-subprotocol`, `header` or `query` (named by `auth_name`), `preamble` (`tcp`: `preamble = "AUTH {secret}\n"`) |
| `[features.file_read]` `enabled`, `roots` | reading and listing files inside `roots` (absolute folders), never writing. The page uses it for local links, for the `path` an agent gives an upload or a script, and for the player's own games: a folder `games` inside a root is on their menu by itself ([the guide](../docs/AGENT-WORLD-GUIDE.md#the-games-folder)) |

## Build and test

```sh
cargo build
cargo fmt -p vr-lobby-minimal-bridge-proto -p vr-lobby-minimal-bridge -p xtask --check   # not --all: that reformats crates/proto too
cargo clippy --locked --all-targets -- -D warnings
cargo nextest run --locked                                                      # or: cargo test --locked
cargo deny check
cargo run --locked -p vr-lobby-minimal-bridge-proto --bin export_schema         # --check in CI
node ../scripts/check-minimal-bridge.mjs --cargo
```

### macOS Keychain prompts after rebuilding

A freshly built macOS binary gets a new ad-hoc code signature, so macOS asks on screen again before the bridge may read
a `keyring:` item. While that prompt is waiting, requests using that secret time out after 5 s with a warning instead of
hanging, and work again without restarting the bridge once you answer.

Signing each build with a stable self-signed identity should avoid repeated prompts across rebuilds, though this is
untested:

```sh
codesign --force --sign <identity> --identifier vr-lobby-minimal-bridge <binary>
```

## Video

The bridge runs [`vr-lobby-moonlight`](../sidecars/moonlight) for it: started, watched and ended with the bridge. It is
GPL-3.0, so it stays a program of its own.

```sh
cargo bundle    # builds both, into target/bundle
```

Copy what is in `target/bundle` into one folder. With `features.video.executable` left out, the bridge runs the sidecar
beside it.

## Screen sound

In the room's Bridge settings, **Screen sound** says whether a shared screen is heard and where the sharer hears it.
A change holds at once, also for a screen that is already shown: on, off and another PC's screen leave the picture alone;
for "from the screen" the page asks for that screen's stream anew by itself, and the screen stays where it is.

| Choice | The sharer hears their screen | Use it when |
|---|---|---|
| On: this PC’s screen | from the PC itself, as usual | the default: nothing on the PC changes |
| On: this PC, from the screen | from the screen in the room | a trial, offered only where it was turned on (below): a headset on this PC, with Sunshine or Apollo on it |
| On: another PC’s screen | from the screen in the room | the screen is another computer’s |
| Off | from the PC itself; the friend hears nothing | |

### Heard from the screen

**A trial, off by default.** On 2026-12-30 it left a player hearing nothing at all, the friend's voice included: the
host had made the virtual device the default and the lobby was not on the headset. The choice is therefore offered
only in a browser where it was turned on, with `?screen-sound=room` in the lobby's address or
`localStorage['vr-lobby.screen-sound-from-screen'] = '1'`; anywhere else a stored "from the screen" is plain "On:
this PC’s screen". Try it with someone at the PC who can pick the headset again in Windows.

The page asks the host to be silent only after it has put the lobby on the headset and seen it there
(`holdHeadset`, `web/src/audio/lobbyOutput.ts`), looks again whenever the devices change and twice a second, and
when the lobby is no longer there it shows the screen again at once with the PC playing its own sound, says so with
the bridge's settings, and does not try again until the page is loaded anew. What it can see is which device the
browser says the lobby is on, not whether sound comes out of it.

The page asks the host not to play its sound (Moonlight's "mute host audio"). Sunshine or Apollo then makes a virtual
device the Windows default for as long as the stream runs, captures that one, and puts the old default back. The page
keeps the lobby itself (voices, agents, room sounds, the screens) on the headset. So the PC's sound is heard only at
the screen, and the friend gets none of the lobby back.

Set up, on the PC that shares:

1. **A virtual audio device.** With Steam installed, "Speakers (Steam Streaming Speakers)" is there and both hosts use
   it on their own; in Sunshine or Apollo leave **Virtual Sink** and **Audio Sink** empty. Without it, set
   `virtual_sink` to another virtual device (for example VB-Audio's cable) and restart the host.
2. **The headset is the Windows default output** when you show the screen (SteamVR usually makes it so). The page keeps
   the lobby on whatever is the default then.
3. **The microphone is allowed** for the lobby page: without it the browser names no output devices.
4. **Screen sound: On: this PC, from the screen**, with the screen shown or before showing it.

Check it: with the screen up, **Settings > System > Sound** shows the virtual device as the output, and music on the PC
comes from the screen. If the page cannot put or keep the lobby on the headset, it says so and has the PC play as before.
If the default does not change, the page carries on as "On: this PC’s screen".

- A program set to a particular output (in itself, or in Windows' volume mixer) does not follow the default: it stays
  flat in that device and nobody else hears it. Set it to "Default".
- Leave the lobby's browser on "Default" in Windows' volume mixer. The page picks the headset itself.
- While the screen is up, the volume keys and the taskbar's volume are the virtual device's.
- The sound comes through the capture, as the picture does, so it is later than the PC's own playing (expect about
  0.1 s; not measured).
- If the host ever leaves the virtual device as the default (it crashed, say), pick the headset again in Windows.

### Both players sharing at once

A PC that plays its own sound captures the lobby with it, the friend's screen included, and would send that back. A
page whose lobby is in its capture therefore does not send its screen's sound while it plays the friend's: one side is
heard at a time, the one that sounded first (the lobby's host, when both start together), and the other once that is
quiet for about a second. A PC set up as above is not held back.

## Tray icon and updates

`vr-lobby-minimal-bridge-tray` ([minimal-bridge-tray/](../minimal-bridge-tray/)) is in the same bundle. Start it
instead of `serve`: it runs the bridge beside it (passing on `--config`), and its icon is green while the bridge runs
and red when it does not, with the reason in the menu. From the menu: restart, **Update Now**, the configuration, the
log (`bridge.log` beside the configuration) and quit. It is a program of its own because the bridge carries no
interface and no updater.

Update Now installs the newest signed `minimal-bridge-v*` release over the folder it is in and starts again, which
ends running agent turns. Releases are built for Windows and ARM Linux, not macOS: there, `cargo bundle` again.

## Voices that run only while they are used

A voice engine is a server behind an endpoint (Wyoming over `tcp`, or an OpenAI-compatible one over `http`). It need
not run all day: give the bridge the program that serves the endpoint, as a `stdio-bytes` executable **with the same
`id` as the endpoint**, and the page starts it when something is to be said and nothing answers there.

```toml
# GLaDOS voices
[[features.endpoints]]
id = "glados-tts"
protocol = "tcp"
url = "tcp://127.0.0.1:10201"

[[features.executables]]
id = "glados-tts"
kind = "stdio-bytes"
command = 'D:/VRLobby/glados-tts/dist/glados-wyoming.exe --uri tcp://127.0.0.1:10201'
cwd = "D:/VRLobby/glados-tts/dist"

# Piper
[[features.endpoints]]
id = "piper-tts"
protocol = "tcp"
url = "tcp://127.0.0.1:10200"

[[features.executables]]
id = "piper-tts"
kind = "stdio-bytes"
command = 'D:/VRLobby/tts/piper/Scripts/python.exe -u D:/VRLobby/tts/piper-engine.py'
cwd = "D:/VRLobby/tts"
```

Restart the bridge after adding them (tray icon, **Restart**). Nothing new is asked of the bridge: a bridge that
has `stdio-bytes` (0.1.4 does) is enough, and the page decides when ([endpointServers.ts](../web/src/minimalBridge/endpointServers.ts)).

- **Started** when an agent or persona with that voice speaks and nothing answers on the endpoint. What it says waits
  for the engine instead of being lost. A server that already answers, however it was started, is used as it is and is
  never ended by the page.
- **Ended** when the endpoint was not used for 5 minutes; when the page is closed,
  after the program's `grace_ttl_s` (60 s unless set); and with the bridge, at once, with everything it started
  (a job object on Windows, a process group elsewhere). A reloaded page takes the running engine up again.
- **Started again** on the next use, also when it died by itself.
- **When it cannot be started** (the program is not found, it ends at once, it does not answer within 30 s), a
  "Lobby" line in the agent's conversation says why, with the end of what the program wrote, once until the voice works
  again. A persona is heard in the usual voice meanwhile.
- The program has no window, and its command comes from `config.toml` alone: the page can only ask for an `id`.
- Looking up which voices a source has (the Bridge menu) starts nothing: a stopped engine shows the voices it had
  when it last ran.

Measured on Windows 11 with bridge 0.1.4 and `glados-wyoming` (2026-12-30): a line said to a running engine came back
after 0.03 s; to one the page had stopped, after 0.55 s (start and voice load, about 0.5 s); the first line of all
after 2.6 s, of which 2 s is Windows saying that nothing listens on the port. Piper was not measured.

**Once this is in use, take the engines out of Windows start-up**, or they run all day as before and the page never
needs to start them. For the set-up above, in PowerShell, then sign out and in again (or end the two engines in Task
Manager):

```powershell
Remove-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name VRLobbyGlados, VRLobbyPiper
```

## Ideas repository

The page can show the Markdown files of a private Git repository cloned on one of the players' computers
(wrist menu, **Room** > **Ideas**). It takes two entries on that computer's bridge, both plain `git`; `cwd` is the
clone:

```toml
[[features.executables]]
id = "ideas-read"
kind = "oneshot-file"
command = 'git grep -I --no-color --untracked -n -z -e "" -- "*.md"'
cwd = "~/ideas"

[[features.executables]]
id = "ideas-pull"
kind = "oneshot-file"
command = "git pull --ff-only"
cwd = "~/ideas"
```

Restart the bridge after adding them. `ideas-read` shows the files as they are in the folder, uncommitted changes
too. **Update** in the window runs `ideas-pull` first, with whatever sign-in `git` has on that computer
(`gh auth setup-git`); leave the entry out and nothing is ever pulled. A bridge that forwards to this one offers them
too.

The window is its player's own until they share it in its menu. Then what it shows goes to the other player over the
peer connection, and they can open files, turn pages and press **Update**.

## Agent setup is the page's

With `page_env = true` on an executable, the lobby page sets the agent's variables and private folders when it starts
it ([launch.ts](../web/src/minimalBridge/acp/launch.ts)): isolation and permission rules for Claude Code and OpenCode.
An entry then needs only `id`, `kind`, `command`, `cwd` and `clean_env`. Whatever `env` or `env_paths` the entry still
sets wins over the page. Anyone who controls the page then decides what that agent may do on this computer.

## T3 Code threads: being told about them, and their puppets

The page can watch T3 Code threads for the hosted agent: it wakes the agent when a thread it named (`thread_watch`)
ends its turn, fails or waits for an answer, and the agent acts on it with its own T3 tools (below). The page reads the
threads itself, through an endpoint the bridge must name `t3`, so no model turn is spent on looking. On the computer
T3 Code runs on:

```toml
[[features.endpoints]]
id = "t3"
protocol = "http"
url = "http://127.0.0.1:3773/mcp"   # `t3 mcp url` prints it
auth = "bearer"
secret_ref = "keyring:t3-watch"
```

```sh
node scripts/t3-lobby-token.mjs   # from the repo root; BRIDGE=/path/to/vr-lobby-minimal-bridge where it is not on PATH
```

The script opens T3 Code's own approval page, and what the token may do is what you choose there. It lasts 30 days, after
which the script is run again. Where the bridge only forwards to the computer T3 Code runs on, the endpoint and the
token go on that computer's bridge. Leave `t3` off under **Bridge, Configure** as a tool for personas.

**Thread puppets** (docs/AGENT-LAYERS.md, "Guests"): a thread that takes a puppet with its `thread_id` is called by
its title, also after a retitle (any token that reads threads is enough for that), is sent what a player says to it
(`t3_thread_send`), and putting the puppet away settles the thread (`t3_thread_organize`). T3 Code lets a token write
only to threads within its own access, so for threads that run in full access, approve **Full access**. Whoever controls
the paired lobby page can then instruct agents on that computer: approve less, and the puppets only speak and are read.

A token from `t3 auth session issue --subject mcp-client --scope orchestration:read --ttl 30d --token-only`, piped into
`vr-lobby-minimal-bridge secret set keyring:t3-watch`, reads and cannot change anything: enough for being told about
threads. That `/mcp` takes such a token is not a documented interface (tried 2026-12-30, T3 Code
0.1.19-nightly.20261229).

## Sandboxed Claude Code on Windows

The Minimal Bridge runs Claude Code isolated from your normal Claude Code and Claude Desktop data:
only `vr-lobby` MCP tools, workspace-confined `Read`/`Write`/`Edit`/`Glob`/`Grep`, and MCP servers
added inside the sandbox's own `CLAUDE_CONFIG_DIR` are available. Shell, web, subagents, skills,
hooks, auto-memory, and project `.claude/` / `.mcp.json` files are disabled by default.

1. Install Node.js 22+.
2. Create an existing workspace folder, e.g. `mkdir $HOME\vr-lobby-workspace`.
3. Sign in once **inside the sandbox** (leaves your default Claude Code and Claude Desktop untouched):
   ```powershell
   $base = "$(vr-lobby-minimal-bridge config path | Split-Path)\claude-isolated"
   $env:CLAUDE_CONFIG_DIR = "$base\config"
   $env:HOME = "$base\home"
   $env:USERPROFILE = "$base\home"
   $env:APPDATA = "$base\appdata"
   $env:LOCALAPPDATA = "$base\local-appdata"
   npx -y @agentclientprotocol/claude-agent-acp --cli auth login
   npx -y @agentclientprotocol/claude-agent-acp --cli auth status
   ```
   `auth login` uses your Claude subscription by default (`--claudeai`); pass `--console` for Anthropic Console API billing. Confirm `auth status` prints `"loggedIn": true` with `configDirectory` pointing to `claude-isolated\config` (credentials are stored in `claude-isolated\config\.credentials.json`).

   On macOS/Linux, also set `HOME` to the isolated home folder during login — on macOS, leaving `HOME` unset/default stores credentials in your system Login Keychain, which the sandboxed bridge cannot read because `env_paths` overrides `HOME`:
   ```sh
   base="$HOME/Library/Application Support/vr-lobby-minimal-bridge/claude-isolated"
   mkdir -p "$base/config" "$base/home"
   HOME="$base/home" CLAUDE_CONFIG_DIR="$base/config" npx -y @agentclientprotocol/claude-agent-acp --cli auth login
   HOME="$base/home" CLAUDE_CONFIG_DIR="$base/config" npx -y @agentclientprotocol/claude-agent-acp --cli auth status
   ```
4. Optional — add a sandbox-only MCP server (for example `t3-code`):
   ```powershell
   $env:CLAUDE_CONFIG_DIR = "$base\config"
   npx -y @agentclientprotocol/claude-agent-acp --cli mcp add --transport http --scope user t3-code http://127.0.0.1:3773/mcp
   ```

   The player's default assistant ([docs/PERSONAS.md](../docs/PERSONAS.md#the-default-assistant)) needs this one:
   through it, it hands work to a coding agent on the computer. T3 Code asks each client to sign in, so after adding it,
   start the same sandboxed Claude Code (`… claude-agent-acp --cli`, with the variables above), run `/mcp` and sign
   in to `t3-code` once.
5. Run `vr-lobby-minimal-bridge config init`, then edit the config (`vr-lobby-minimal-bridge config path`):

```toml
[features.mcp_ingress]
enabled = true

[[features.executables]]
id = "claude"
kind = "stdio-lines"
command = "npx -y @agentclientprotocol/claude-agent-acp"
cwd = "~/vr-lobby-workspace"
clean_env = true
env_paths = { CLAUDE_CONFIG_DIR = "claude-isolated/config", HOME = "claude-isolated/home", USERPROFILE = "claude-isolated/home", APPDATA = "claude-isolated/appdata", LOCALAPPDATA = "claude-isolated/local-appdata", TMPDIR = "claude-isolated/tmp", TMP = "claude-isolated/tmp", TEMP = "claude-isolated/tmp", npm_config_cache = "claude-isolated/npm-cache" }
```

6. Run `vr-lobby-minimal-bridge config check`, start `vr-lobby-minimal-bridge serve`, then run
   `vr-lobby-minimal-bridge pair` in a terminal and open the printed link in Chrome.
7. Allow Chrome's local network access prompt when connecting to `127.0.0.1:47815`, then turn the agent on.

## Sandboxed OpenCode

To match the same isolation for OpenCode, point `env_paths` at `opencode-isolated/` and deny all tools except
workspace file tools, `vr-lobby_*`, and any MCP server defined inline inside `OPENCODE_CONFIG_CONTENT`.

OpenCode v2 (`2.7+`) stores live credentials in its SQLite database (`opencode.db`), not in the legacy `auth.json`
file. Do **not** symlink legacy `auth.json` (it can hold an expired API key). Instead, authenticate inside the sandbox
environment using `--standalone` (which avoids colliding with your default OpenCode background service on port `49374`):

```sh
base="$HOME/Library/Application Support/vr-lobby-minimal-bridge/opencode-isolated"
iso_env=(
  PATH="/opt/homebrew/bin:$HOME/.opencode/bin:/usr/bin:/bin"
  HOME="$base/home"
  XDG_CONFIG_HOME="$base/xdg/config"
  XDG_DATA_HOME="$base/xdg/data"
  XDG_CACHE_HOME="$base/xdg/cache"
  XDG_STATE_HOME="$base/xdg/state"
  TMPDIR="$base/tmp"
  OPENCODE_CONFIG_DIR="$base/config"
  OPENCODE_DISABLE_PROJECT_CONFIG=1
  OPENCODE_CONFIG_PROJECT_DISABLE=1
  OPENCODE_DISABLE_CLAUDE_CODE=1
  OPENCODE_DISABLE_CLAUDE_CODE_SKILLS=1
  OPENCODE_DISABLE_CLAUDE_CODE_PROMPT=1
  OPENCODE_DISABLE_AUTOUPDATE=1
)

# Fresh sign-in inside the sandbox:
env -i "${iso_env[@]}" opencode --standalone auth login

# Or copy active credentials from an existing OpenCode v2 install (without touching legacy auth.json):
opencode auth export \
  | python3 -c 'import json,sys; print(json.dumps([e for e in json.load(sys.stdin) if e.get("active") is True]))' \
  | env -i "${iso_env[@]}" opencode --standalone auth import

# Verify:
env -i "${iso_env[@]}" opencode --standalone auth list
```

```toml
[[features.executables]]
id = "opencode"
kind = "stdio-lines"
command = "opencode acp"
cwd = "~/.local/share/vr-lobby/workspace"
clean_env = true
env_paths = { HOME = "opencode-isolated/home", USERPROFILE = "opencode-isolated/home", XDG_CONFIG_HOME = "opencode-isolated/xdg/config", XDG_DATA_HOME = "opencode-isolated/xdg/data", XDG_CACHE_HOME = "opencode-isolated/xdg/cache", XDG_STATE_HOME = "opencode-isolated/xdg/state", TMPDIR = "opencode-isolated/tmp", TMP = "opencode-isolated/tmp", TEMP = "opencode-isolated/tmp", npm_config_cache = "opencode-isolated/npm-cache", OPENCODE_CONFIG_DIR = "opencode-isolated/config" }
env = { OPENCODE_DISABLE_PROJECT_CONFIG = "1", OPENCODE_CONFIG_PROJECT_DISABLE = "1", OPENCODE_DISABLE_CLAUDE_CODE = "1", OPENCODE_DISABLE_CLAUDE_CODE_SKILLS = "1", OPENCODE_DISABLE_CLAUDE_CODE_PROMPT = "1", OPENCODE_DISABLE_AUTOUPDATE = "1", OPENCODE_CONFIG_CONTENT = "{\"permission\":{\"*\":\"deny\",\"read\":\"allow\",\"glob\":\"allow\",\"grep\":\"allow\",\"edit\":\"ask\",\"write\":\"ask\",\"vr-lobby_*\":\"allow\",\"external_directory\":\"deny\"},\"agent\":{\"build\":{\"permission\":{\"*\":\"deny\",\"read\":\"allow\",\"glob\":\"allow\",\"grep\":\"allow\",\"edit\":\"ask\",\"write\":\"ask\",\"vr-lobby_*\":\"allow\",\"external_directory\":\"deny\"}}}}" }
```

Add any sandbox-only MCP server (e.g. `t3-code`) under `"mcp"` in `OPENCODE_CONFIG_CONTENT` and
whitelist its prefix (e.g. `"t3-code_*": "ask"`) before `"external_directory": "deny"`.
