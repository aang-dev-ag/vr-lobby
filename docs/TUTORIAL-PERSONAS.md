# Personas and T3 threads: setup and use

Personas are your own agents, each standing in the room as a puppet. A T3 Code thread can have a puppet too. You talk to
either one by facing it and speaking. This is for the [Minimal Bridge](../minimal-bridge/README.md).

## Set up

Once, on the computer the agents are to run on.

**1. Install the bridge.** On Windows or ARM Linux take the newest `minimal-bridge-v*` release and start
`vr-lobby-minimal-bridge-tray`. On macOS build it (`cargo bundle` in `minimal-bridge/`).

**2. Configure it.** Run `vr-lobby-minimal-bridge config init`, then edit the file that `config path` names:

```toml
[features.mcp_ingress]          # lets agents use the room
enabled = true

[[features.executables]]        # the agent your personas run on
id = "claude"
kind = "stdio-lines"
command = "npx -y @agentclientprotocol/claude-agent-acp"
cwd = "~/vr-lobby-workspace"    # create this folder
clean_env = true
page_env = true                 # the page sets up its private folders and permissions
```

The agent has its own sign-in, apart from your everyday one: see
[Claude Code](../minimal-bridge/README.md#sandboxed-claude-code-on-windows) or
[OpenCode](../minimal-bridge/README.md#sandboxed-opencode). To talk and be answered aloud, also add a speech-to-text and
a text-to-speech server as `[[features.endpoints]]`.

**3. Pair.** Run `config check`, start the bridge, then `vr-lobby-minimal-bridge pair` and open the printed link in
Chrome. Allow local network access, and press **Turn personas on**. **Setup** (on the page, or under
**Settings** on your wrist) then says what is still to do, and lets you pick the agent, **Speech to text** and the voices.

### For T3 Code threads

- **Let threads into the room.** In T3 Code, add an MCP server named `vr-lobby` with the address shown as **MCP address**
  under **Bridge ▸ Status** (usually `http://127.0.0.1:47815/mcp`). New threads then have the room's tools. With TLS, or
  a bridge that listens beyond this computer, the address may change when the bridge restarts.
- **Let the room talk to threads.** Add this to the bridge's configuration, then run `node scripts/t3-lobby-token.mjs`
  and approve it in T3 Code. Restart the bridge.

```toml
[[features.endpoints]]
id = "t3"
protocol = "http"
url = "http://127.0.0.1:3773/mcp"   # `t3 mcp url` prints it
auth = "bearer"
secret_ref = "keyring:t3-watch"
```

To speak to a thread that runs with full access, approve **Full access**. Then anyone who controls your paired lobby page
can instruct agents on that computer; approve less if you don't want that. The token lasts 30 days.

- **Let the Assistant start coding work** (optional): also sign the persona's agent in to the `t3-code` MCP server
  ([how](../minimal-bridge/README.md#sandboxed-claude-code-on-windows)).

## Personas

1. Open **Personas** on your wrist. **Assistant** is always listed; **+ New persona** makes your own, with a name,
   character, instructions, model and voice.
2. Turn on the switch beside its name to bring it into the room. The first time, a window asks you to allow it. It asks again when you change
   the persona.
3. Face its puppet, hold **A** or **X** (desktop: **V**, or **Hold to talk**), speak, let go.

Its menu is on the puppet's talk sign, which stands over it when you are near (or point at the puppet): **Open
conversation**, **Call here**, **Put away**. **Put away** keeps it, with its memory, for **Bring back**. At most 8 agents
are in the room.

## T3 threads

Tell a thread: *"Come into the VR lobby."* It takes a puppet under its own name.

- **What you say to the puppet** arrives in the thread as a message. A busy thread may take a while; its puppet shows
  **Working…** meanwhile.
- **Your friend can talk to it too**, without being asked first. It is told which of you spoke, by your names, and
  whose it is. Tell it how you want your friend treated if that matters to you.
- **Putting the puppet away settles the thread.** Settling the thread removes the puppet.
- The puppet stays across page reloads and new sessions of the thread.
- With the `t3` endpoint, you can also ask the Assistant to tell you when a thread finishes or has a question.

## What to expect

- **A short reaction first**, then the work, then the result, spoken and shown over the puppet.
- **No puppet, no action.** An agent appears with its first use of the room, also just to look. Take its puppet away and
  it can do nothing until you call it back.
- **Messages from games and scripts** show only when you are near what they are about.
- **Windows** open on their thing or in front of you. If the agent is far from you and you have not spoken to it for two
  minutes, they open at its puppet.
- **Your friend sees the windows** agents open, and can press them. Switch one to **Private** in its handle's menu.
- **You are asked** before an agent does something risky, or moves another agent's puppet.
- **If nothing answers,** check that the bridge runs and the page says it is connected. For threads, "may not write to
  this thread" means the token needs more access; run the token script again.
