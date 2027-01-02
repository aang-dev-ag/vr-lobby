# The hosted agent and the panel it writes

How a coding agent is run by the player's own page over ACP (Agent Client Protocol), how it makes an interface of its own
in the room, and why it was built so. The research and the plan of 2026-12-27 that this came from are in the history
(`git show 906add0:docs/ACP-AGENT-UI.md`).

- Contract of the panel, its limits and its permission modes: [protocol/agent-ui.md](../protocol/agent-ui.md)
- Setting it up: [minimal-bridge/README.md](../minimal-bridge/README.md)
- Agents, personas and their bodies: [AGENT-LAYERS.md](AGENT-LAYERS.md), [PERSONAS.md](PERSONAS.md),
  [EMBODIED-AGENTS.md](EMBODIED-AGENTS.md)
- The tools an agent has in the room: [AGENT-WORLD-GUIDE.md](AGENT-WORLD-GUIDE.md)

## How it fits together

```text
the player's page
  agents/host/acp/   starts the agent, speaks ACP with it, answers its permission questions, keeps its conversations
  agents/host/mcp/   the room's tools, answered by the page
  agentUi/host/      checks the panel's documents, keeps its state and timers, runs its actions
  agentUi/           draws the panel, and around it what belongs to the host
        │  link of the Minimal Bridge: lines of the program, inbound /mcp calls
        ▼
  minimal-bridge     starts the program that its configuration names, and forwards
        │  stdin and stdout
        ▼
  the agent          Claude Code, Codex, OpenCode, ...
```

- **ACP carries the conversation and the permissions, MCP the room's tools.** The page names its own MCP server in
  `session/new`, so a hosted agent has them without any setup. The agent's own session is known by a random value in the
  address it is given; only that session has the `panel_*` tools.
- **The page is the only host.** A browser cannot start a program, so the bridge does that and nothing more.
- ACP v1. Messages are read leniently ([client.ts](../web/src/agents/host/acp/client.ts)): a variant the page does not know never
  ends a session. The page offers the agent no file access and no terminal.

## The conversation

- **A busy agent makes requests wait**: at most 20 are kept and become turns of their own, in order. Stop ends the
  running turn only. A `prompt` button of the panel is refused while it is busy.
- **Conversations are opened again** if the agent has `loadSession`; otherwise a fresh one starts. An agent that ended
  comes back with Restart or with the next request, not by itself over and over.
- **The name** of the agent stands in the host's part of the panel.

## Permissions

- **ACP's permissions are advisory.** An agent asks because it chooses to, and runs with the rights of the program it is.
  What keeps it in its place is how it is started: [launch.ts](../web/src/agents/host/acp/launch.ts) and
  [sandbox.ts](../web/src/agents/host/acp/sandbox.ts) give Claude Code and OpenCode private folders and a short list of tools.
- **What is not understood in full is asked** ([permissions.ts](../web/src/agents/host/acp/permissions.ts)). The decision is
  taken from the call's kind, paths and input, never from its title or the names of the options: those are the agent's own
  words. Reading in the workspace and the room's tools run unasked; no change of a file ever does.
- **Nothing answers in the player's place.** The player picks one of the modes the agent itself offers. A mode that asks
  less than every time takes a confirmation. Without a choice, or where the agent leaves its mode, the page puts it back to
  asking, and it gives the agent up if that fails ([modes.ts](../web/src/agents/host/acp/modes.ts)). `plan` does not count as
  asking, since an agent in it cannot build.
- The question is drawn by the host, outside what the agent can draw, and only the owner can answer it.

## The panel

- **It is data, not code**: JSON from a closed set of nodes and actions. Nothing in it runs, loads or is an address. An
  agent's scripts belong to rule sets, which have their own sandbox.
- **The host keeps time, state and actions.** The view sends the id of the node that was pressed; the host looks up what
  that node does. So a timer goes on while the panel is closed and after a reload.
- **Every turn can be undone.** The page compares the documents before and after a turn and offers Keep or Undo by what
  really changed, not by what the agent says. A new request keeps a pending change. Undo restores documents, not state.
- **A document that is refused changes nothing**, and the answer says where and why. The last good panel stays.
- **The agent looks at its work** with `panel_take_picture`. `picture_take`, the picture of the room, leaves the panel out.
- **The friend sees and presses it** on a picture of it until its owner switches Shared off. Permission questions and modes
  are the owner's.
- **Where:** it opens from the agent's window, toward its body, and is a window of the shared library.

### Legibility

Where it opens, no text is under 1° and nothing to press is under 5 cm
([agentPanel.test.ts](../web/src/agentUi/agentPanel.test.ts) measures both). It is painted only when what it shows changed.

## Why this way

The idea is that of [baby-menu](https://github.com/kunchenguid/baby-menu) (MIT), a menu-bar app whose agent writes its own
widgets: edits that show at once, Keep and Undo from the real difference, a host that owns time and state, recipes as
worked examples, and an agent that checks its work by looking at it.

| Instead of | Why not |
|---|---|
| The agent writes HTML, React or JavaScript | Code of an agent would run in the page; text in the room could reach it. `Html` in a window is a still picture for that reason |
| The interface made of world objects and rules | Works, but every button is a physical thing and laying out text is painful. Good for things in the room |
| ACP's own forms (elicitation) | They come and go with the conversation; a panel stays |
| The panel's format replaced by the windows' language | Its timers and actions run without the agent. Open: [UI-COMPONENTS.md](UI-COMPONENTS.md#why-it-is-built-this-way) |

## Known about real agents

Tried 2026-12-27 in a Linux container, with no account given to them. All speak version 1.

| Agent, version | MCP over HTTP | `loadSession` | Without an account |
|---|---|---|---|
| `@agentclientprotocol/claude-agent-acp` 0.120.1 | yes | yes | Not seen: it found an account in the container all the same |
| `@agentclientprotocol/codex-acp` 2.18.0 | yes | yes | `session/new` fails with -32000, `auth_required` |
| `opencode-ai` 1.19.6 | yes | yes | `session/new` works, with its maker's free models |
| `pi-acp` 0.0.36 | no (stdio) | yes | Needs the program `pi` |

- An empty home folder and environment do not keep the Claude adapter from an account. Do not take them for isolation.
- The packages `claude-code-acp`, `claude-agent-acp` and `codex-acp` of `@zed-industries` are deprecated.
- Pi asks for no permission at all and has no mode in which it would. The modes of Copilot and Cursor are not known.
- Codex in `read-only` may ask about every edit.

Not built: signing in to an agent from the page (done in a terminal), text fields in a panel, actions that reach the
computer.
