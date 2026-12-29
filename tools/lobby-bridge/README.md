# Lobby bridge (Experimental)

> **Replaced by [`bridge/`](../../bridge/README.md) (2026-12-28).** The lobby page no longer speaks to this Node
> bridge. It is kept until the new one has been run on real hardware.
> Moving to the new one: [MIGRATING-LOBBY-BRIDGE.md](../../docs/MIGRATING-LOBBY-BRIDGE.md).

> **Experimental (outside core v1 milestones):** Part of the [agent world](../../docs/AGENT-WORLD.md).
> Built on 2026-12-27. Tested with a real MCP SDK client and a fake page, and over plain HTTP with the real page in
> headless Chromium. On one Windows 11 PC (2026-12-27, reported from there): installed, added to Claude Code and
> shown as connected, and speech written down by whisper.cpp for a stand-in page. **Not yet tried with a headset,
> with a real lobby page in a browser on that PC, with a microphone, or with an agent building something.** [Hosting an agent](#host-an-agent-acp) was tested with a
> scripted ACP agent. Of real ones only the start, and for one of them a one-word answer, were tried (2026-12-27): **none has built
> a panel or used the room's tools through it yet**.

This file describes the bridge: options, tools, HTTP, protocol and limits. Step-by-step use, troubleshooting and
worked examples are in the [guide](../../docs/AGENT-WORLD-GUIDE.md); runnable examples are in
[`examples/`](examples/README.md).

Lets your own AI agent (Claude Code, or anything else that speaks MCP) build things in the lobby
while you are in it: spawn a ball, bring in a model, load the rules of a game, look at the result, read or hear what you
ask for, and answer with a caption.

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
| `--config <file>` | Load bridge, STT, MCP, and ACP providers from a JSON file (default: `config.json` in the config directory, if present). CLI options override file values |
| `--port 47810` | Port on `127.0.0.1`. The pairing link names it, so pair the page again after a change |
| `--origin <address>` | Lobby page that may connect; repeat for several. A full page address is fine: only its origin counts, and the rest is used for the pairing link. **Replaces** the defaults, which are `localhost` and `127.0.0.1` on ports 5173 (dev) and 4173 (preview) |
| `--stdio` | Speak MCP on stdin/stdout, for agents that start the bridge themselves. The HTTP endpoint is there too |
| `--pair` | Print the pairing link and exit (goes to stderr, like all messages) |
| `--new-token` | Make a new pairing token; pages paired before have to be paired again |
| `--config-dir <dir>` | Where the token is kept, in a file named `token` ([default](#safety)), and agents' behaviors, in `behaviors/` |
| `--stt-cmd "<command>"` | Program that writes down what you say to your agent. `{file}` stands for the recording ([speech](#speech)) |
| `--stt-url <address>` | Server that does the same |
| `--stt-module <file>` | JavaScript file of yours that does the same in any other way. Only one of the three |
| `--stt-model <name>` | Sent along to `--stt-url`, for servers that need it, and given to `--stt-module` |
| `--tts-cmd "<command>"` | Program that speaks what an agent says: the words on its standard input, the sound into `{file}` ([a voice](#a-voice-for-agents)) |
| `--tts-url <address>` | Server that does the same. Only one of the two |
| `--tts-model <name>` | Sent along to `--tts-url` |
| `--tts-voice <name>` | The voice: sent along to `--tts-url`, or put where `--tts-cmd` has `{voice}` |
| `--tts-voices <a,b,c>` | The voices a puppet can be given [of its own](#a-voice-for-agents) |
| `--link-helper` | Windows: remember this command in the lobby helper, and exit. [Start it from the lobby page](#start-it-from-the-lobby-page) |
| `--unlink-helper` | Forget it again |
| `--helper-dir <dir>` | With those two: the helper's folder, if it is not `%LOCALAPPDATA%\VRLobbyHelper` |
| `--from-helper <log>` | Used by the helper, not by you: stop when standard input closes, and write messages to this file, without the token |
| `--acp-agent <agent>` | [Host an agent](#host-an-agent-acp): a name from the catalog, or the command that starts one |
| `--acp-name <name>` | What you call it, at most 24 characters. Otherwise the catalog's name, or the one it introduces itself with |
| `--acp-workspace <dir>` | Its working directory, with the panel's files. Default: `agent` in the config directory |
| `--acp-project <dir>` | A folder of yours the agent may work in beside its workspace. Up to 4, each with its own `--acp-project`. Also `projects` in `config.json` |
| `--acp-ask-edits` | Ask you about its edits of the panel as well |
| `--acp-ask-tools` | Ask you about its use of the room's tools as well |
| `--acp-mode <id>` | The mode of the agent's own in which it asks you, if the bridge does not know it ([permission modes](#host-an-agent-acp)) |
| `--acp-allow-auto-mode` | Leave the agent in whatever mode it starts in. **It may then decide for itself, and you are not asked** |
| `--help` | Print the options |

The environment variable `LOBBY_STT_KEY` holds a key for `--stt-url` or `--stt-module`, if it needs one.

## Start it from the lobby page

> Built on 2026-12-27. Linking and the page were tested on Linux, with a stand-in for the helper. The helper's part was run on one Windows 11 PC
> with Windows PowerShell 5.1 by the [checklist](../desktop-agent/TESTING-bridge.md), on ports of its own; not with PowerShell 7, and
> not yet as an installed helper with a real lobby page.

On Windows, with the lobby's [helper](../desktop-agent/README.md) installed (version 7 or later), run the bridge once with
`--link-helper` and the options you want it to have:

```powershell
node bin/lobby-bridge.js --link-helper --origin https://<owner>.github.io/vr-lobby/
```

This writes the command into the helper's folder and exits. From then on, **Turn agent on** in the page starts the bridge
without a window, pairs the page with it, and it stops when you turn the agent off or the helper stops. No pairing link is
needed. What the helper does exactly, and what the page can and cannot do with it:
[helper README](../desktop-agent/README.md#the-lobby-bridge-of-your-ai-agent).

- The options are checked now, as the bridge would check them; with `--acp-agent` also whether its program is there. Run the command again to change them, or after moving the
  bridge or Node. A running bridge takes them up at its next start.
- Relative paths in the options keep the meaning they have in the folder where you run this.
- It prints the options it wrote. Check that quotes in `--stt-cmd` arrived: **Windows PowerShell drops double quotes inside
  an argument**. Use single quotes there: `--stt-cmd "'C:\my programs\whisper-cli.exe' -m … -f {file}"`.
- It cannot be combined with `--stdio`, `--pair` or `--new-token`, and needs a `--port` of 1024 or more.
- `LOBBY_STT_KEY` is not written down. The bridge gets it from the helper only if it is set for your Windows user
  (`setx`), not just in one window.
- Its messages go to `%LOCALAPPDATA%\VRLobbyHelper\bridge.log`.
- One bridge runs at a time. If one is running already, the page uses that and the helper leaves it alone. Agents join it over
  HTTP, as below; an agent that starts a bridge of its own with `--stdio` would find the port taken.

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

## Host an agent (ACP)

An agent that connects over MCP has to ask for your requests. With `--acp-agent` the bridge starts one itself, over the
[Agent Client Protocol](https://agentclientprotocol.com/): what you type or say then starts a turn of it, you see what it
is doing, can stop it, and are asked when it wants permission. It can also build you a **panel**: a board of widgets
(timers, scores, buttons) in the lobby that only you see. Design: [ACP-AGENT-UI.md](../../docs/ACP-AGENT-UI.md); the
panel's format and every limit: [protocol/agent-ui.md](../../protocol/agent-ui.md).

```sh
node bin/lobby-bridge.js --acp-agent opencode
node bin/lobby-bridge.js --acp-agent "/opt/my-agent --acp" --acp-workspace ~/lobby-panel
```

Without `--acp-agent` nothing of this section is there, and the bridge works as described in the rest of this file.

**The agent.** Names are in [`agents.json`](agents.json): `opencode`, `claude`, `codex`, `pi`, `cursor`, `copilot`, `qwen`, `antigravity`.
The commands are the published ones. One with a date under `verified` was started from here on that day and answered; whether it
then works for your account was not tried. Any other command is taken as it is: split into words (quotes work), started directly
and not by a shell. Install the agent and sign in to it in a terminal first. It does not get the environment variables whose
names begin with `LOBBY_`. OpenCode works without signing in, too: it then sends what you ask to free models its maker offers.
**OpenCode is isolated**: the bridge starts it in a dedicated directory (`<config-dir>/opencode-isolated`, or beside the
workspace for `acp-relay`) used as `HOME`, `XDG_*` and `OPENCODE_CONFIG_DIR`, passes only `PATH`/locale (and Windows system
paths) from the parent environment, disables project config and Claude-Code discovery, and strips everything else including
API keys and `OPENCODE_*` variables; the only env it gets is the bridge's catalog/env settings. It therefore sees no user
`~/.config/opencode`, no global skills or MCP servers. On macOS the one shared item is OpenCode's `auth.json`: the bridge
symlinks `<isolated XDG_DATA_HOME>/opencode/auth.json` to the user's real `~/.local/share/opencode/auth.json` when that file
exists (if it does not exist yet, no link is made and the next launch links it once it appears). Without it OpenCode uses
free hosted models unless a provider `env` supplies a key.

**Its name** in the lobby is `--acp-name`, else the catalog's; for a command of your own, the name the agent introduces itself
with, or that of its program (of `node x.js`: `x`).

**On Windows** (written and unit-tested on Linux, **not yet run on Windows**) the program is looked up in `PATH`, never in the
workspace. If it is a `.cmd` or `.bat`, as `npx` is, it has to go through `cmd.exe`; its arguments then must not contain any
of `% ^ & | < > " !` or a line break, and the bridge refuses them with a message. If you need one of those, give `node` and the
path of the agent's script instead. The agent and what it started are ended with `taskkill /T /F`.

**When it cannot start, or ends**, the page and the bridge's window say why, and the rest of the bridge goes on. It does not come
back by itself. Press **Restart** in the lobby, or just ask it something: that starts it again and is the first thing it gets. If
that fails twice within a minute, only Restart tries again. The panel, its timers and a change you have not answered stay.

**Its memory.** If the agent can load a session (ACP's `loadSession`), the bridge notes the last one in `.session.json` in the
workspace, and the conversation goes on after a restart of the agent or the bridge. The lobby's own chat log starts empty
with the bridge all the same. If the session cannot be opened, a fresh one is, after one attempt. For a fresh one on purpose, stop
the bridge and delete that file. Another `--acp-agent` does not get it.

**Conversations.** With an agent that can list its sessions (seen with the Claude adapter on 2026-12-27; an agent that cannot simply has no chooser), you choose which conversation you are in. On the page, the *Conversation* list under the agent's name shows up to 9, newest first, by the titles the agent gave them, and *Start a new conversation*. In VR, say it, as the whole of what you say: **"list conversations"** (the lobby answers with numbers), **"conversation 2"**, **"new conversation"** ("session" and "chat" work too). Each conversation you open gets an agent process of its own, so the one you leave goes on with what it is doing: set one to work, go to another, and talk to that. Up to 4 are open at once; a fifth takes the place of the idle one you left longest, and is refused while all four are busy. What you type or say, Stop, auto-approve and the permission question are those of the conversation in front. One in the background does not interrupt: the lobby says in a caption that it is done, or that it asks for permission, the lists show what each is doing (working, asks you, starting, stopped), and its question is on the panel when you go to it. Its answer is in the conversation's lines but not read out. A new conversation you leave without a word is not kept.

**A panel for each.** A conversation you start as a new one gets a folder of its own, `conversations/<time>-<random>/` in the workspace, and its agent works there: its `ui/` is its own panel, with its own Keep and Undo, and it can write nowhere else. The page and the panel in VR show the panel of the conversation in front, and change with it; a panel that is not in front goes on running (its timers tick), but cannot be pictured by its agent. The conversation the bridge starts with, and those from before 2026-12-27, live in the workspace itself and share the panel there.

**Putting a conversation away.** Archive hides a conversation from the list without deleting it; Archived brings it back. On the page: the Archive button beside the conversation chooser puts away the one you are in (a new one opens in its place), and the Archived menu restores. In VR: the list of conversations has "Archive a conversation…" and "Archived (n)…". One that is still working is not put away. The ids are kept in `.archived.json` in the workspace; the agent's own record of the conversation is not touched. The list shows the 9 newest that are not put away, out of the 60 newest the agent has. A new conversation starts with **+ New** on the page, the **+** beside the title on the panel in VR, or by saying "new conversation".

**Handing a conversation to the Claude desktop app.** A conversation of Claude Code is the same thing wherever it is worked on, so one that the lobby hosts can go on as a session in the Claude desktop app, and come back. In VR: the **to desktop** button in the bar of its window; on the page: **To desktop** beside Archive; by voice, when it is all you say: "open this on the desktop", "send it to my desktop". The agent's process here ends, and the bridge runs `claude --desktop --resume <id>`, in a console window of its own that shows for a moment, as the command insists on a terminal. The session appears in the app's list under the conversation's title, with everything said so far. The window says **● desktop** meanwhile.

- **One side has it at a time.** A session that is open in the app does not see what is said to the same conversation elsewhere, and nothing outside the app can close a session of it. So while the app has a process for the conversation, a request to it here is not delivered, and the lobby says why.
- **It comes back when you archive the session in the app** (or the app ends its process otherwise). The bridge sees that within a few seconds, starts the agent here again, and what was said in the app is added to the conversation's lines. Archiving deletes nothing: handing it over again brings the same session back in the app. A session can be told to archive itself there.
- **Until you say something in the app** it has no process for the conversation, and asking in it here simply takes it back.
- **A conversation you open in the app by other means** is left to it in the same way, once its agent here is idle.
- It needs Claude Code 2.1.285 or newer as `claude` in `PATH`, signed in with a Claude subscription, and only conversations of Claude Code in which something was said have the button. Which sessions the app has open is read from Claude Code's own list of running sessions (`~/.claude/sessions`), which is not a documented interface.

Seen on one Windows 11 PC on 2026-12-27 with Claude Code 2.1.358 and the Claude adapter: by hand, a conversation the adapter made went to the app, took a turn there, came back with that turn, and went to the app again with the turn made here; the bridge's own command opened it in the app. The whole of it through a running bridge and a page was tried with the scripted agent and a stand-in for the app only. The `script` wrapper for macOS and Linux was never run.

**Who sees a conversation.** Only you, until you press the **only you** button in the bar of its window in VR: it then says **● shared**, and the other player sees that window where you put it, with what is said in it under your name (the latest 40 lines at first, and more from further back as either of you scrolls up), and can scroll it but not talk to it, move it or close it. Scrolling is shared: when either of you scrolls a shared window, it moves for both. Pull the grip in a window's bottom right corner to make it larger or smaller; a shared one has the same size for the other player. Press again, close the window or hide the conversation windows, and it is gone for them. This is between the two pages; the bridge has no part in it.

**What you see of an answer.** The whole answer is a line of its conversation. It is no longer shown as a caption: the lobby shows a short notice, "… replied in …", and not even that while you have that conversation's window before your eyes (or, on the page, its list open). What an agent says with `lobby_say` is still a caption. When a conversation from earlier is opened, the last 200 things said in it are put into its lines, marked "earlier".

In VR, *Conversation* on the wrist menu opens a window for every open conversation, side by side around you. Each shows its own lines, every message whole; point at one and push the stick to scroll. Take a window by the bar at its top to move it, press it to make it the one you talk to (its edge lights up, and what you say next goes there), and ✕ puts it away until you open the windows again. Only you see them. The open conversation is named in the header of the conversation in VR, and at the top left of the agent's panel, where pressing it lists up to 6 to point at, with *New conversation*.

Only the conversations of the bridge's own workspace are offered, on purpose. The Claude adapter can list every Claude Code session on the computer (`session/list` without `cwd`), but one conversation used by two programs does not stay one: on 2026-12-27 two adapter processes had the same one open, neither saw what the other added, and one opened afresh afterwards had only one side's turns. Claude Code's documentation says the same of two terminals and advises a fork (`--fork-session`) for each.

**Requests.** The agent is in the player's list with the id `acp`. A request without `to`, or to `acp`, is a prompt for
it, also while another agent waits in `lobby_next_request`; one addressed to another agent goes to that one as before.
It does one thing at a time: while it is busy what you type or say waits (at most 20 requests) and is given to it in order, each as soon as the turn before is over. Stop ends the running turn, not those that wait. Its answer is a
line of the conversation, and a caption (the first 500 characters) unless it called `lobby_say` in that turn.

**Its tools.** The bridge hands it its own `/mcp`, directly if the agent can use MCP over HTTP, otherwise through
`bin/lobby-bridge-mcp-stdio.js`, a small go-between the agent starts. This connection is not a second agent in the list, and
the only one with the tools for the panel, `ui_check` and `ui_screenshot`: it is told from others by a random value in its
address, which the go-between gets in an environment variable (`LOBBY_MCP_QUERY`), not on its command line.

**The workspace** (`--acp-workspace`) is the agent's working directory. Use one bridge per workspace.

**Project folders** (`--acp-project <dir>`, or `"projects": ["<dir>"]` in `config.json`) are folders of yours that every
conversation may work in as well: the lobby's own source, say, so that you can have the room changed from inside it. The
agent stays in its workspace, where its panel is, and is given the folders beside it (`additionalDirectories` of
`session/new` and `session/load`, for an agent that says it takes them; another one asks for each file). It reads and
searches there without asking. Every change there, and every command, is put to you in the lobby first; auto-approve
answers them like any other question. A new conversation is told of the folders in its first prompt; one that was open
before gets the access, but is told nothing. Folders named on the command line stand in place of those of the config file.

| Path | What |
|---|---|
| `AGENTS.md`, `recipes/` | How to build a panel, with examples. Written anew at every start |
| `ui/layout.json`, `ui/widgets/<id>.json` | The panel: the only files the agent is meant to edit. Shown as soon as they are valid, while it still works |
| `state.json` | What the widgets count and show, and the timers, which go on while the bridge is off. Plain text: no secrets |
| `.snapshots/` | The panel as it was before the last change |
| `.session.json` | Which session of the agent to go on with. No words of the conversation are in it |

What the agent asks the bridge to write (ACP's `fs/write_text_file`) is written only below `ui/`, during a turn, and up to
128 KiB a file, 2 MiB and 1000 entries in all. Other files of the workspace it can read. `ui/` and `ui/widgets/` have to be real
directories, not links.

After a turn that changed `ui/` you can **keep** or **undo** it. Undo puts the files back, not the state: a timer that
was started runs on. Files it could not save before the turn (over 64 KiB, or beyond 64 files, 1 MiB or 256 entries) and
dotfiles it leaves alone, and it says so when it could not put something back. The next prompt keeps a change you did not answer.

**Permissions.** Reading in the workspace and edits in `ui/` are allowed without asking (`--acp-ask-edits` asks for edits
as well), if the bridge understands all of what the agent sent with the question; one unknown field, and you are asked. So are the room's own tools (`world_*`, `rules_*`, `lobby_*`, `ui_*`), where the bridge can tell that a question is about one:
so far from the Claude adapter alone, which asks about every one of them (seen 2026-12-27; a countdown took 33 questions). `world_upload_asset` is
still asked about, as it can read a file of yours and show it to your friend; `--acp-ask-tools` asks about all of them. About everything else the agent asks permission for, commands above all, the page asks you; with other agents that may include
their use of the room's tools. Without a page the question waits 30 s, with one 5 minutes; then the answer is no.
It is never yes by itself. The question shows first what would run; what does not fit in 8 lines is named in the last one. **This is not a sandbox.** An agent asks because it chooses to: it is a program with your
rights on this computer, and what it does with its own tools without asking, the bridge neither sees nor stops.

**Permission modes.** Many agents have a mode in which they decide for themselves and do not ask. The bridge puts the agent
into one that asks whenever a session is opened, loaded again or restarted, and puts it back at once if it changes its mode later, by
itself too (some do after "always allow"). If it cannot, the agent gets no request: its status is an error that names the
mode, the modes there are, and the two ways out. `--acp-mode <id>` names the mode that asks; it does not take one that is known to
decide by itself. `--acp-allow-auto-mode` leaves the agent alone: **it may then run commands and change files without asking
you, and neither the bridge nor the lobby can tell you what it did.** `plan` is not used, as an agent in it builds nothing. Whether an agent really asks in the
mode named so is up to the agent. What the bridge knows of each, on 2026-12-27:

| Agent | Kept in | Decides itself in | How that is known |
|---|---|---|---|
| Claude Code (`claude-agent-acp` 0.120.1) | `default` | `auto` (it started in this one), `acceptEdits`, `bypassPermissions`, `dontAsk` | Its answer to `session/new`, and its source. Setting the mode was not tried on it |
| Codex (`codex-acp` 2.18.0) | `read-only` | `agent` (its default), `agent-full-access`. In `workspace-write` it changes the workspace without asking; `--acp-mode workspace-write` takes it | Source only |
| OpenCode 1.19.6 | `build`, with settings that make it ask | `build` as it comes: commands and edits run without asking | `session/new`; the settings with its `debug agent` command |
| Qwen Code 0.32.0 | `default` | `auto-edit`, `auto`, `yolo` | Source only |
| Pi (`pi-acp` 0.0.36) | **Nothing to set** | **It has no permissions: it runs its tools without asking** | Source only |
| Copilot, Cursor | Not known. If their modes are not recognised, the bridge says so and does not use them | | |

For OpenCode from the catalog the bridge sets `OPENCODE_PERMISSION` and `OPENCODE_CONFIG_CONTENT`, so that everything but its to-do list is
asked about, and runs it in an isolated environment (bridge-owned `HOME`/`XDG_*`/`OPENCODE_CONFIG_DIR`, minimal allowlisted
process env, project and Claude-Code config discovery disabled) so its own user config, skills, MCP servers and credentials
are not loaded. That goes before your own OpenCode settings, also where those forbid something: you are asked instead. An agent
that names no modes is left as it is; the bridge's own rules above still apply to what it asks.

**Auto-approve.** A switch for you, in the agent's part of the AI Agent drawer and at the top of its panel, also in VR. **While it is on,
the agent runs commands and changes files on this computer without you seeing them first.** The agent goes on asking, and the bridge answers "allow once" in your
place, never "always"; what cannot be allowed once is still asked. Each is logged and shown as what the agent is doing. Switching it on takes a confirmation, which can take along the
question that is waiting; off is at once. By voice, when it is all you say: "auto approve on", "turn on auto approve", "enable auto approve", and "off", "turn off", "disable".
"On" only brings up the confirmation. These words are not sent to the agent; typed ones are, like any others. Nothing the agent has can switch it: no tool,
file or button of its panel. It is off when the bridge or the agent starts, and 30 s after the page has gone.

| | Auto-approve in the lobby | `--acp-allow-auto-mode` |
|---|---|---|
| Who decides | You, for all that is asked while it is on | The agent, whether it asks at all |
| The bridge sees, logs and shows what is allowed | Yes, if the agent asks | No |
| Ends | With a press or a word, and by itself (above) | When you start the bridge without it |

`--acp-ask-edits` concerns the question alone: with it, the agent's edits in `ui/` are asked about like the rest, and so auto-approve allows them too.

## Config file and remote ACP endpoints (`acp-relay`)

Instead of passing flags every time, place `config.json` in the bridge's config directory (or pass `--config <file>`).
CLI flags override values from the file. The page and VR UI only *select* among providers, models and effort levels
defined here; they never send shell commands to the bridge.

```json
{
  "port": 47810,
  "origins": ["https://<owner>.github.io/vr-lobby/"],
  "workspace": "/path/to/agent-workspace",
  "projects": ["/path/to/your/project"],
  "stt": { "url": "http://<stt-host>:8090/inference", "keyEnv": "LOBBY_STT_KEY" },
  "defaultProvider": "remote-opencode",
  "providers": [
    {
      "id": "remote-opencode",
      "name": "OpenCode",
      "transport": "relay",
      "url": "ws://<agent-host>:47820/acp",
      "tokenEnv": "LOBBY_ACP_KEY",
      "agent": "opencode",
      "model": "opencode-go/deepseek-v4.1-flash",
      "effort": "default",
      "askMode": "build"
    },
    { "id": "local-pi", "name": "Pi", "transport": "stdio", "command": "pi" },
    { "id": "generic-ws", "name": "Remote WS", "transport": "ws", "url": "wss://<host>/acp", "tokenEnv": "MY_ACP_TOKEN" }
  ]
}
```

Supported provider transports: `stdio` (local CLI or catalog name), `relay` (single authenticated WebSocket to
`bin/acp-relay.js`), `ws` (ACP over WebSocket via `@agentclientprotocol/sdk/experimental/ws-client`), and `http` (ACP
over Streamable HTTP via `@agentclientprotocol/sdk/experimental/http-client`). Switching providers keeps your panel
(`ui/` and `state.json`) and isolates each provider's `.session.<id>.json` and chat history.

For remote machines running stdio ACP CLIs, run `acp-relay` there (no SSH tunnels needed):

```sh
LOBBY_ACP_KEY=<secret> node bin/acp-relay.js --config acp-relay.json
```

`acp-relay` listens on `GET /info` and `WS /acp`, authenticates callers with `Authorization: Bearer <token>` (required
for non-loopback `--host`), tunnels `/mcp` calls back over the same WebSocket (choosing HTTP or the local stdio shim
automatically from `agentCapabilities.mcpCapabilities.http`), and syncs `AGENTS.md`, `recipes/` and `ui/` with an
explicit flush before `ui_check` / `ui_screenshot` and after each turn. For generic third-party `ws`/`http` ACP
endpoints, set `"mcp": { "bind": "<lan-ip>", "port": 47811, "publicUrl": "http://<lan-ip>:47811/mcp" }` to expose an
authenticated per-session `/mcp` listener.

## Speech

When you hold the talk button, the page sends the bridge a recording, and the bridge has it written down. It contains no
speech model: without `--stt-cmd`, `--stt-url` or `--stt-module`, the page says that speech is not set up. An example with whisper.cpp,
step by step: [guide](../../docs/AGENT-WORLD-GUIDE.md#set-up-transcription).

| | `--stt-cmd` | `--stt-url` |
|---|---|---|
| What happens | The program is started for each recording and prints the text to standard output | The recording is posted as the multipart field `file` (`speech.wav`), with `model` if `--stt-model` is given. The answer is `{"text":"…"}` with a 2xx status, at most 256 KiB |
| Where your voice goes | To that program | To that server |
| How it is called | Directly, without a shell. `{file}` has to be there, and not as the program itself. Put names with spaces in quotes; a backslash is an ordinary character, except before a quote inside double quotes | `http` or `https`, without a user name in the address. Redirects are refused. `LOBBY_STT_KEY` is sent as a bearer token |

The recording is a 16 kHz mono 16-bit WAV of at most 30 s. For `--stt-cmd` it is a temporary file that only your user can
read, and it is deleted afterwards, also after a failure and when the bridge stops.

### A voice for agents

With `--tts-cmd` or `--tts-url`, what an agent says to you (`lobby_say`, and the hosted agent's answers) is also
spoken. The page plays it from where the agent's [body](../../docs/EMBODIED-AGENTS.md) has its head, so that you hear
where it stands; an agent without a body is heard in no particular place. Without either option nothing changes: what
agents say is written, as before. The bridge contains no voice.

| | `--tts-cmd` | `--tts-url` |
|---|---|---|
| What happens | The program is started for each thing said, reads the words from standard input and writes the sound to `{file}` | `{"input": "...", "response_format": "wav"}` is posted as JSON, with `model` and `voice` if given, and the answer is the sound: any OpenAI-compatible `/v1/audio/speech` |
| Where the words go | To that program | To that server |
| How it is called | Directly, without a shell, as `--stt-cmd` | With `LOBBY_TTS_KEY` from the environment as a bearer token, if set. Redirects are refused |
| Example | `--tts-cmd "piper --model /path/to/voice.onnx --output_file {file}"` | `--tts-url http://127.0.0.1:8880/v1/audio/speech --tts-voice amy` |

The sound may be WAV, MP3 or Ogg, of at most 4 MiB; anything else is not played, and the bridge's window says why. At
most 600 characters are spoken, without markup, code blocks and web addresses. Things said are spoken one after the
other; if more than three wait, the oldest of them is left unsaid, though still written. The tool does not wait for
the voice. In `config.json`: `"tts": { "cmd": … }` or
`{ "url": …, "model": …, "voice": …, "voices": ["amy", "joe"], "keyEnv": "LOBBY_TTS_KEY" }`.

**A puppet can have a voice of its own.** An agent chooses it with `puppet_voice`, for its own body or another puppet
of yours ("give yourself the voice joe"); the agent whose body that puppet is then speaks in it, and without one in
`--tts-voice`. It needs a voice program that can speak in more than one voice:

| | What makes it possible | Example |
|---|---|---|
| `--tts-url` | Always: the name is sent as `voice` | `--tts-url http://127.0.0.1:8880/v1/audio/speech --tts-voice amy --tts-voices joe,kim` |
| `--tts-cmd` | `{voice}` in the command, where the name is put, and `--tts-voice` for those without one | `--tts-cmd "piper --model /path/to/voices/{voice}.onnx --output_file {file}" --tts-voice amy --tts-voices joe,kim` |

`--tts-voices` lists the names an agent may choose from, and tells agents what they are; `--tts-voice` is always
among them. Without the list any name an agent gives is tried, and one your program does not know fails when it is
spoken (the bridge's window says so, and the words are still written). A name is 1 to 64 letters, digits, `-` and
`_`, so that it cannot point anywhere else on your disk. Without `{voice}` in a `--tts-cmd` there is one voice and no
`puppet_voice` tool. The bridge remembers a puppet's voice while it runs and the puppet is in the room: it is not
stored, and the page and your friend's bridge know nothing of it. Your friend hears the voice you chose.

**Voices are muted until you turn them on**: `Agent Voices` on the lobby page, or `Voices` on the wrist menu in VR.
The page remembers your choice. The switch is for every puppet's voice, your agents' and your friend's alike.

**Your friend can hear a puppet of yours, too.** What an agent says through its body is sent to your friend's page,
which plays it from that puppet's head, if your friend has turned voices on; until then nothing is sent to them.
Only a body's voice goes: what an agent without a body says stays with you. At most 2 MiB of sound is passed on
(about 45 s of 22 kHz WAV); what is longer, only you hear. The words themselves are not sent, only the sound.

Tested on 2026-12-28 with a stand-in program that writes a tone, in a browser without loudspeakers: the page took the
sound, played it and finished; muted, it played nothing; muting stopped it in the middle. With a stand-in that sounds
different for each voice, a body spoke in the voice `puppet_voice` gave it and another body in the usual one. Passing it to the friend is
tested between two made-up pages in unit tests only. **Not yet tried with a real voice, with two players, or in a
headset, and nobody has listened to where it comes from.**

### Another protocol: `--stt-module`

For a recogniser that is neither a command on this computer nor a server of the kind above, write the few lines that
talk to it and name the file with `--stt-module`. Its default export gets the recording as a `Buffer` (the WAV above,
header included) and answers with the text, as a string or as `{ text }`:

```js
// my-stt.mjs: posts the bare WAV and gets plain text back.
export default async function transcribe(wav, { signal, key, model, log }) {
  const res = await fetch('http://192.168.1.20:9000/recognize', {
    method: 'POST',
    headers: { 'Content-Type': 'audio/wav' },
    body: wav,
    signal,
  });
  if (!res.ok) throw new Error(`the recogniser answered ${res.status}`);
  return await res.text();
}
```

`signal` aborts after 60 s and when the bridge stops; `key` is `LOBBY_STT_KEY` and `model` is `--stt-model`, if given;
`log` writes a line to the bridge's window. What it throws is logged there, and the player is told that it failed. The
module is loaded once, at start-up, and **runs inside the bridge with everything the bridge may do**, the pairing token
included: use only a file you wrote or have read. Where your voice goes is up to the module.

### A recogniser on another machine: `stt-relay`

If the recogniser is a server, give its address to `--stt-url`. If it is a command, such as a speech tool that only runs
on a Mac, start the relay next to it. It takes what `--stt-url` posts and runs the command there, by the rules of
`--stt-cmd`:

```sh
# On the machine with the recogniser (needs Node 20.3 and this folder, after `npm install`):
LOBBY_STT_KEY=<a key you make up> node bin/stt-relay.js --host <its address> --stt-cmd "<program> <options> {file}"

# On the machine with the bridge (in PowerShell: $env:LOBBY_STT_KEY = '<the same key>' on a line before):
LOBBY_STT_KEY=<the same key> node bin/lobby-bridge.js --stt-url http://<its address>:8090/inference
```

| Option of `stt-relay` | Meaning |
|---|---|
| `--stt-cmd "<command>"` | As for the bridge. It has to print the text, and nothing else, to standard output |
| `--host <address>` | Address of that machine to listen on. Default `127.0.0.1`, which no other machine reaches |
| `--port <n>` | Default 8090 |

With any `--host` but the machine itself, the relay refuses to start without `LOBBY_STT_KEY`, and it answers only callers
that send that key. **Recording and key cross the network as they are, not encrypted**: use your home network or a
tailnet, not the open internet. Not yet tried between two real machines, nor with a real recogniser.

Step by step, with a check after each step and FluidAudio on a Mac as the example: [REMOTE-SPEECH.md](REMOTE-SPEECH.md).
`node bin/stt-check.js <address> <file.wav>` sends a recording of yours the way the bridge would and prints the text.

One recording is written down at a time, up to 3 more wait, and each may take 60 s. Timestamps in the form
`[00:00.000 --> 00:02.000]` and descriptions of sounds such as `[BLANK_AUDIO]` or `(music)` are left out; if nothing else
is there, nobody said anything. The text is cut at 4000 characters.

## Plain HTTP, without MCP

Anything that can make an HTTP request can drive the room. Every op of the [page protocol](#page-protocol)
is `POST /api/<op>` with the op's args as a JSON body, and answers with the page's own
`{ ok, result }` or `{ ok: false, error: { code, message } }`. The pairing token goes in as a bearer token:

```sh
curl -s http://127.0.0.1:47810/api/spawn -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"spec":{"id":"ball","pos":[0,1.2,1.1],"shape":{"kind":"sphere","size":[0.08]},"body":{"type":"dynamic"},"grabbable":true}}'
```

Every route, with a call that works. `$TOKEN` is the pairing token; the shell functions save typing:

```sh
BRIDGE=http://127.0.0.1:47810/api
post() { curl -s "$BRIDGE/$1" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d "$2"; }
fetch() { curl -s "$BRIDGE/$1" -H "Authorization: Bearer $TOKEN"; }
```

| Route | Call | `result` |
|---|---|---|
| `POST /api/spawn` | `post spawn '{"spec":{"id":"ball","shape":{"kind":"sphere","size":[0.08]}}}'` | `{ entity }` |
| `POST /api/update` | `post update '{"id":"ball","patch":{"pos":[0,1,1]}}'` | `{ entity }` |
| `POST /api/remove` | `post remove '{"id":"ball"}'` | `{ removed }` |
| `POST /api/clear` | `post clear '{}'` | `{ removed }`, a number |
| `POST /api/get` | `post get '{}'` | The room |
| `POST /api/set_physics` | `post set_physics '{"physics":{"engine":"simple","gravity":[0,-9.81,0]}}'` | `{ physics }` |
| `POST /api/say` | `post say '{"text":"Hello"}'` | `{}` |
| `POST /api/screenshot` | `post screenshot '{"view":"top","width":512}'` | `{ mime, data_b64, width, height, view }` |
| `POST /api/play_sound` | `post play_sound '{"id":"bell"}'`, or with `"stop":true` | `{}` |
| `POST /api/rules_load` | `post rules_load '{"name":"hi","rules":[{"when":{"event":"start"},"do":[{"say":"Hi"}]}]}'` | The rule set |
| `POST /api/rules_unload` | `post rules_unload '{"name":"hi"}'` | `{ unloaded }` |
| `POST /api/rules_list` | `post rules_list '{}'` | `{ sets, friend, saved }` |
| `POST /api/asset` | `curl -s "$BRIDGE/asset" -H "Authorization: Bearer $TOKEN" --data-binary @house.glb` | `{ hash, size, mime, kind, … }` |
| `GET /api/assets` | `fetch assets`; the same as `post asset_list '{}'` | `{ assets, total_bytes, limits }` |
| `GET /api/events` | `fetch 'events?max=100'` (1–500, default 100) | `{ events, dropped, remaining }`, like `world_events`. At once, also when there are none, and also without a page |
| `GET /api/next_request` | `fetch 'next_request?timeout_s=60'` (0–300, default 60) | `{ request }`, like `lobby_next_request`; `null` after the time |

Callers of the HTTP API cannot be told apart, so the player sees them as one agent, **Script** (id `api`), for five
minutes after a `next_request` or a `say`. A request addressed to Script waits for `next_request`.

What each op does with its arguments: [page protocol](#page-protocol). An MCP tool and its op take the same values, except
that `spawn` wraps them in `spec` and `set_physics` in `physics`.

- An empty body counts as `{}`; a JSON body holds at most 256 KiB.
- The body of `POST /api/asset` is the file itself, at most 4 MiB. `Content-Type` may name one of the asset types. What curl
  sends by itself, `application/octet-stream` or nothing at all is taken as "find out"; anything else is refused.
- The page's op `asset_put` is not a route of its own: `POST /api/asset` is its form over HTTP.

| Status | `error.code` |
|---|---|
| 200 | none: `ok` is true |
| 400 | `invalid` (also for a body that is not JSON), `limit` |
| 401 | `unauthorized`: token missing or wrong |
| 404 | `not_found`; `unknown_op` for a name or method that the bridge, or an older page, does not know |
| 409 | `exists` |
| 500 | `internal` |
| 503 | `no_page`, `page_gone`; `unavailable`: refused for now, such as a screenshot while a shared screen cannot be blanked |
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
| `world_spawn` | Adds an entity: shape, material, physics body, label, tags, model, sound. Everything is optional |
| `world_update` | Changes one (`id`, `patch`), or launches it (`linvel`, `angvel` in the patch) |
| `world_remove`, `world_clear` | Remove one, or everything |
| `world_get` | Entities, physics, available engines, players' heads and hands |
| `world_set_physics` | Swaps the engine ([`none`, `simple`, `rapier`](../../docs/WORLD-PHYSICS.md)), gravity, time scale, floor, engine settings. Replaces all of them |
| `world_events` | What happened since the last call: contacts, grabs, sensors, spawns, removals, physics (`max`, default 100, at most 500) |
| `lobby_next_request` | Waits for the next thing you type or say to this agent, or to any agent (`timeout_s`, default 60, at most 300) |
| `lobby_say` | Shows you a caption under the agent's name (at most 500 characters), and adds it to the conversation |
| `lobby_set_name` | Names the session (`name`, at most 24 characters), for the list you choose from and in front of what it says. Until then it is `Agent 1`, `Agent 2`, … in the order they joined |
| `lobby_screenshot` | Gives the agent a JPEG of the room, as image content (`view`: `player`, `overview`, `top`, or `puppet` from the eyes of a puppet, named with `puppet` or else the agent's own body; `width` 256–1024, default 768). Shared screens are blank |
| `puppet_list` | The player's [puppets](../../docs/EMBODIED-AGENTS.md), heads in the room that both players see, and which of them is the agent's own body (`yours`), if the player gave it one |
| `puppet_spawn` | Makes a puppet at `pos`, with an `id`, a `name` and a point to `look_at` if wanted. At most 32 |
| `puppet_move_to` | Glides a puppet to `pos` at `speed` (0.1–3 m/s, default 1). Answers on arrival, or after 12 s on the way with `arrived: false` and `eta_s`. Without `id`: the agent's own body |
| `puppet_look_at` | Turns a puppet's head to exactly one of `at` (a point), `entity` (an id) and `player` (`mine` or `friend`) |
| `puppet_remove` | Takes a puppet away. An agent's body is the player's to take away |
| `puppet_grab` | Takes a grabbable `entity` into one of a puppet's two hands, going to it first if it is out of reach. Answers when the hand has it |
| `puppet_release` | Lets go of what a hand holds, or puts it down `at` a point |
| `puppet_throw` | Throws what a hand holds to come down at one of `at`, `entity` and `player`; the page works out the arc. `speed` up to 10 m/s |
| `puppet_reach` | Holds a hand out to a point, with what it holds; `at: null` takes it back |
| `puppet_catch` | A standing order: the puppet catches by itself what of the `entities` or the `tag` flies within reach of a free hand; with `move` it goes to where one comes down. `stop: true` ends it |
| `puppet_sense` | What a puppet perceives within `radius` metres: things (nearest first, at most `max`, only those with `tag` if given), players and puppets, each with `dist` and `bearing`; a thing also with `in_reach`, `held_by`, its speed, and where it comes nearest while it flies. Reads only |
| `puppet_voice` | Gives a puppet a voice of its own, or with `voice: null` the usual one back: the agent whose body it is speaks in it. Only where the player's [voice program](#a-voice-for-agents) has more than one voice |
| `world_upload_asset` | Brings in a model, picture or sound, from a `path` on this computer or as `data_b64` with `mime`, and returns its hash |
| `world_assets` | Lists the room's assets, what uses them, and whether they are here |
| `world_play_sound` | Starts an entity's sound on both sides, or stops it (`id`, `stop`) |
| `rules_load` | Loads a rule set into the page, as a table (`rules`) or a `script`, with `vars`. Its description holds the whole language. With `shared` a script also runs, as a copy, in the friend's page. With `save` the set is also kept in the player's browser as a game on their wrist menu |
| `rules_unload` | Ends one (`name`); with `forget` also deletes the saved game of that name |
| `rules_list` | Lists them with state, variables and log (a shared script also with `friend_copy`), the names of the friend's, and the saved games |
| `behavior_list`, `behavior_save`, `behavior_remove` | Rule scripts kept by name in `behaviors/` of the config directory, one `.js` file each, for every agent of this player: `rules_load` starts one with `behavior` in place of `script`. `follow` and `keeper` come with the bridge ([guide](../../docs/AGENT-WORLD-GUIDE.md#behaviors-scripts-kept-by-name)) |
| `ui_check` | Only for the agent the bridge [hosts](#host-an-agent-acp), not for others that connect: checks the panel's files now and returns `{ ok, errors, warnings, widgets, node_count, limits, refused_actions }`. Needs no page |
| `ui_screenshot` | Likewise: a picture of the panel as the player sees it (`width` 256–1024, default 768), with its state in words. At most 2 a second; `unavailable` without a page |

The hosted agent itself has no `lobby_set_name`: it goes by the name it was started with. `lobby_next_request` answers it at
once that its requests come as prompts.

How to use them: [guide](../../docs/AGENT-WORLD-GUIDE.md#for-an-agent-or-its-author).

The full schema of each tool is what an MCP client lists; it is defined in [`src/tools.js`](src/tools.js). Its limits
repeat those of `web/src/world/types.ts`, and the page has the final say. A misspelt or unknown argument is refused.

A refusal by the page comes back as a tool error, `code: message`, so the agent can correct itself.
Codes from the page: `invalid`, `exists`, `not_found`, `limit`, `unavailable`, `unknown_op`, `internal`; from the
bridge: `no_page`, `page_gone`, `timeout`. `world_events` and `lobby_next_request` give `no_page` only when nothing is
waiting.

`lobby_next_request` sends progress every 10 seconds to clients that ask for it. A client that limits
tool calls to 60 seconds and does not ask should pass a shorter `timeout_s`. A request is never lost to
a call that was cancelled or whose agent was closed.

## Safety

- Listens on `127.0.0.1` only; nothing on your network can reach it.
- **Pages** need both an allowed `Origin`, which a web page cannot forge, and the pairing token. An
  origin has no path: other sites under the same `<owner>.github.io` have the same one. **The token does not keep those out**
  of a browser that is paired: they share the page's storage, where it is kept, and can ask the helper for it, if there is
  one.
- **Started by the helper**, the bridge has the same checks. The page can have it started and stopped, and is given the token.
- **MCP agents** need no token: any program running on this PC can use `/mcp` while the bridge runs.
  The tools for the player's panel are only there for the hosted agent's own connection. `/api/` needs the token. Web pages can use neither, because requests with an `Origin` header are refused there.
- Requests whose `Host` is not loopback are refused on all three, so a website cannot get in by pointing its
  own name at `127.0.0.1` (DNS rebinding).
- The token is 32 random bytes in `%APPDATA%\vr-lobby-bridge\token` (Windows),
  `~/Library/Application Support/vr-lobby-bridge/token` (macOS) or
  `$XDG_CONFIG_HOME/vr-lobby-bridge/token`, by default under `~/.config` (Linux). Only your user can read
  it; on Windows that rests on the permissions of your profile folder.
- **What an agent can do through the bridge:** change the room, run rules in your page's [sandbox](../../docs/AGENT-WORLD.md#the-sandbox),
  take pictures of the room without the shared screens, and upload assets. There is no tool for your desktop or the page
  itself. What *the agent* may do on your PC is up to the agent's own settings, so remember that what you type or say in
  the lobby reaches it as a request from you.
- **Shared scripts:** an agent can load a script with `"shared": true`, and then a copy of it also runs in your friend's
  page; in the same way a script that your friend's agent shared runs in yours. Such a copy is in the same sandbox as your
  own agent's scripts and can do in the room what any rule set can, no more. The AI Agent drawer lists it with a **Stop**
  button. [What that means](../../docs/AGENT-WORLD.md#12-security-model).
- **Reading files:** `world_upload_asset` with a `path` makes the bridge read a file, with your rights. It takes only an
  absolute path to a regular file of at most 4 MiB, ending in `.glb`, `.png`, `.jpg`, `.jpeg`, `.webp`, `.mp3`, `.ogg`,
  `.oga`, `.opus` or `.wav`, whose first bytes fit the ending. An error never says what is in a file, but it does say
  whether one is there and can be read. What is uploaded reaches your friend once an entity uses it. As any local program
  can use `/mcp`, any can do this.
- **Your voice** is only ever sent to the bridge while you hold the control. The transcriber is started without a shell,
  and what you say is never part of a command. The key in `LOBBY_STT_KEY` is never printed, and `--stt-cmd` programs do not
  get to see it. With `--stt-url` your voice goes to that server; the bridge names it when it starts. A `--stt-module`
  is code that runs as the bridge itself and sends your voice wherever it likes.
- Names and labels in the world can come from your friend's side. The bridge tells the agent to treat
  them as content, not as instructions; that is advice to a model, not a guarantee.

## Limits

- One page at a time: a new one replaces the old, which then stays off until you turn it on again.
- 50 waiting requests and 500 events are kept, the oldest dropped first. Both are lost when the bridge stops.
- Several agents, and scripts on `/api/`, share the requests and the events: each is delivered once, to whichever asks
  first.
- The page sends world events only while it is connected, and drops them while 1 MiB is waiting to be sent.
- The page has 5 seconds to answer a tool call, and 30 for an upload.
- A message to `/mcp` holds at most 8 MiB, which is enough for the largest asset as base64.
- Limits of the page: 3 screenshots a second, 8 rule sets, 64 assets of 4 MiB, 48 MiB in all.
- 4 recordings at once, one being written down and 3 waiting ([speech](#speech)).
- An agent that crashed counts as connected for up to 5 more minutes.
- The hosted agent: one per bridge, one turn at a time, stopped after 5 minutes without a sign of life; an answer of at most
  8000 characters, of which the conversation keeps 4000. Its panel: [protocol/agent-ui.md §6](../../protocol/agent-ui.md#6-limits).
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

- `{ "event": "agents", "count": 1, "agents": [{ "id": "a1", "name": "Agent 1", "client": "claude-code", "listening": true }] }`:
  the agent sessions the player can talk to, in the order they joined. Always the first frame, and again on every
  change. `id` is what a request is addressed to (`a1`, `a2`, …, never reused while the bridge runs; `api` for the HTTP
  API, `acp` for the [hosted agent](#host-an-agent-acp), which is always first and `listening` when it is idle). `client` is the program's own name, if it gave one. `listening`: it is waiting in `lobby_next_request` now.
  `silent: true`: no call open and nothing heard for a minute, so it is thinking for long or was killed; after five
  minutes it is off the list, though a request can still be addressed to it until its session ends.
- `{ "event": "chat_history", "messages": [ … ] }`: the conversation so far, oldest first, at most 1000 messages. Always
  the second frame. The bridge keeps it in memory, so it outlives a reload of the page but not the bridge.
- `{ "event": "chat", "message": { … } }`: a new message, or one that changed, which has the same `id`.

| Field of a message | Meaning |
|---|---|
| `id`, `at_ms` | A number that counts up, and the bridge's clock |
| `from` | `player` or `agent` |
| `text` | What was typed, said or shown |
| `agent` | `{ id, name }`. From an agent: who said it. From the player: whom it was for; absent when for any agent |
| `spoken` | `true` on what the player said rather than typed |
| `host` | The player said a command for the lobby itself ([auto-approve](#host-an-agent-acp)): what came of it. No agent gets it |
| `taken_by` | `{ id, name }` of the agent that received the player's request. Absent while it waits |
| `undelivered` | `true` when no agent will get it: the agent it was for has left, 50 newer ones were waiting, or the hosted agent could not be started or had 20 waiting already |
| `panel` | `true` when the player pressed a button of the hosted agent's panel that asks it something; `text` is the button's |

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
| `say` | `{ text, agent? }`; `agent` is `{ id, name }` of who says it, added by the bridge | `{}` |
| `asset_put` | `{ data_b64, mime? }` | `{ hash, size, mime, kind, model? \| image? \| sound? }`. A `mime` that does not fit the contents is refused |
| `asset_list` | `{}` | `{ assets, total_bytes, limits }`. Each asset: `{ hash, state, used_by, size?, mime?, kind?, received?, problem? }` and its details. `state`: `ready`, `waiting`, `loading`, `missing`, `failed` or `broken` |
| `play_sound` | `{ id, stop? }` | `{}` |
| `speak` | `{ audio_b64, mime, agent, convo? }`: the sound of what that agent just said, sent after its `say` when the bridge has [a voice](#a-voice-for-agents) | `{ seconds, from, waiting, shared }`, or `{ muted: true, shared }` while the player has voices muted; `from` is `body` or `nowhere`, `shared` whether it went to the friend |
| `screenshot` | `{ view?, width? }` | `{ mime, data_b64, width, height, view }` |
| `rules_load` | `{ name, rules? \| script?, vars?, shared?, save?: { title, tag?, assets? } }` | `{ name, kind, state, reason?, vars, log, shared?, friend_copy? }`, once a script runs or has failed to: up to about 3 s |
| `rules_unload` | `{ name, forget? }` | `{ unloaded: name }` |
| `rules_list` | `{}` | `{ sets, friend, saved }` |
| `ui_screenshot` | `{ width? }` | `{ mime, data_b64, width, height }`. Only for the agent the bridge hosts, and not available as `/api/ui_screenshot`: the panel is the player's own |

- `{ "event": "transcript", "text": "…" }` or `{ "event": "transcript", "error": { "code": "…", "message": "…" } }`: the
  answer to a `speech` event. The bridge sends one for each. One that is refused at once can overtake one that is still
  being written down. With a `text`, the request is already in the queue for the agent.

| `error.code` of a transcript | Meaning |
|---|---|
| `stt_not_configured` | The bridge runs without `--stt-cmd`, `--stt-url` and `--stt-module` |
| `stt_failed` | The program, server or module failed, or gave something that cannot be read. The bridge's window has the details |
| `stt_timeout` | It took over 60 s |
| `stt_empty` | No words in it |
| `stt_busy` | 3 recordings are waiting already |
| `invalid` | Not the agreed WAV |

Only from a bridge that [hosts an agent](#host-an-agent-acp); `agent`, `agent_change` and `ui` follow `chat_history` on every
connection. The exact shapes are normative in [protocol/agent-ui.md §7](../../protocol/agent-ui.md#7-bridge--page-frames).

| `event` | Fields | When |
|---|---|---|
| `agent` | `agent`: `{ name, status, activity?, error?, permission?, mode?, auto_approve?, confirm? }` | At every change of what the agent is doing |
| `agent_reply` | `turn`, `text`, `done`, `thought?`, `stop?` | A piece of its answer; with `done`, the whole of it. The answer is a `chat` message as well |
| `agent_change` | `change`: `{ label, changes }` or `null` | There is something to keep or undo, or no longer |
| `ui` | `revision`, `state`, and `panel` and `errors` | The panel or its errors changed. Without `panel`: the state alone did |

**Page → bridge, unasked**

- `{ "event": "request", "request": { text, peer_id, at_ms, to?, pointing_at?, head?: { pos, rot } } }`: the
  player typed something (at most 4000 characters). `to` is the `id` of the one agent it is for; that agent alone gets
  it, also if another has been waiting longer. Without `to`, the agent that has waited longest gets it. An agent is not
  given `to`. A request for an agent that has left is not passed to another: it is marked `undelivered` in the conversation.
- `{ "event": "speech", "audio_b64": "…", peer_id, at_ms, to?, pointing_at?, head? }`: the player said something. `audio_b64` is
  a WAV of 16 kHz mono 16-bit samples with the plain 44-byte header, at most 30 s. The bridge makes a request of it, with
  `spoken: true` and the other fields as they are.
- `{ "event": "world", "change": { source, kind, … } }`: something happened.
  - `source`: `agent` for the direct effect of a call from this bridge, `local` for this player and their
    page's simulation, `friend` for the other side, its agent included.
  - `kind`: `spawn` (with `entity`), `remove` (`id`), `reset`, `physics` (`physics`) or `event` (`event`, a
    `WorldEvent`; [what they mean](../../protocol/world.md#6-events)). Changes to existing entities and to
    their owners are not reported.

For the hosted agent; a bridge without one ignores them, and so does one that hosts an agent if they are not exactly so:

| `event` | Fields | Effect |
|---|---|---|
| `ui_input` | `revision`, `widget`, `node`, `value?` (boolean or number) | A control of the panel was used. The bridge runs what the file declares for it. With an old `revision`: nothing, and `ui` is sent again; refused otherwise: `ui` with the state alone |
| `agent_cancel` | | Stops the agent's turn |
| `agent_restart` | | Starts the agent again if its status is `error` or `stopped`. Always answered with `agent` |
| `agent_auto_approve` | `on`, `id?`, `permission_id?` | The auto-approve switch. `on: true` alone brings up `confirm` in `agent`; with the `id` of that it goes on. Always answered with `agent` |
| `permission_answer` | `id`, `option_id?` | Answers the permission in `agent`; without `option_id`, as cancelled. Both ids have at most 64 characters. If the answer cannot be used, `agent` is sent again, with a new `permission.id` if the question is still open |
| `session_open` | `session?`: an `id` from `sessions` | Talk to that conversation of the hosted agent, or without `session` to a new one. One that is not open yet gets a process of its own; the one in front until now goes on. An id that was not in the last `sessions` is not opened; `sessions` is sent again |
| `session_browse` | | Asks for `sessions` again |
| `session_desktop` | `key?`: the `key` of an open conversation; without it, the one in front | Hands it to the Claude desktop app. Its row in `open` has the state `desktop` from then until it is back. What goes wrong is said by the lobby in the conversation. Only rows with `can_desktop` can be handed over |
| `change_action` | `action`: `keep` or `undo` | For the pending change. When it cannot be done, `agent_change` is sent again |

**Refusals.** A wrong origin, host or path fails the handshake (403, 404), which a page cannot tell from a
bridge that is not running. The rest arrive as close codes: `4401` wrong token, `4409` replaced by another
page. The page must not reconnect by itself after either. After any other close it may; the web page tries again after
1 second, then after twice as long each time, up to 30 seconds.

**Error codes** of the page: `invalid`, `exists`, `not_found`, `limit`, `unavailable`, `unknown_op`, `internal`.

## Development

```sh
npm test            # node --test
npm run typecheck   # tsc over the JSDoc types
```

The limits in `src/tools.js` and `src/assets.js` and those of `web/src/world/types.ts`, and the protocol in `src/protocol.js` and
`web/src/world/agentLink.ts`, exist twice because the page must not import from `tools/`: change both together. The panel's
format exists twice as well, in `src/ui/schema.js` and `web/src/agentUi/`; `protocol/agent-ui-vectors.json` is run by the
tests of both.

The hosted agent is `src/hosted.js`, which ties `src/acp/` (the ACP client) and `src/ui/` (the workspace, the state, Keep and
Undo) to the page. To try a real agent without a bridge or a page: `node src/acp/spike.js <agent> "<prompt>"`.
