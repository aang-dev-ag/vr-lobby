# Agents, personas and puppets: clean layers (proposal)

*2026-12-29. Design agreed with the player; steps 1 to 7 of §8 are built. It describes the
[Minimal Bridge](MINIMAL-BRIDGE-PLAN.md) page code. The legacy bridge it is compared with was removed on 2026-12-30.*

## 1. Short answer

Agents, personas and puppets are the right layers, and they should only depend downwards.

- **A persona is a template.** It spawns **instances**: each is one conversation with its own body and its own memory.
  An instance is never changed by an edit of the template: it is marked outdated and can be refreshed (§6). Decided by
  the player, 2026-12-29.
- **An agent may move other puppets**, other instances' bodies too, behind an approval of its own (§5). Decided by the
  player, 2026-12-29.
- **Puppets need not be anyone's body.** Games and scripts use spare ones.
- **Tools are split, not only in the agent.** The agent says what *can* be used, the persona what it *uses*, the owner
  what is *allowed*. Auto-approve is part of the owner's approval, not of the persona.
- **How to use the room's tools belongs to the tools**, not to each agent. Then agents that connect by themselves get
  it too.

One rename: **"behaviors" is taken**. In the code it means saved puppet scripts (`follow`, `keeper`). This document
calls snarky, funny and so on a persona's **character**.

## 2. What was tangled at the start

As found by reading the code before step 1.

The root problem: **there are three kinds of "someone you talk to", each with its own rules.**

| | Hosted agent | Persona | Self-connected (MCP) agent |
|---|---|---|---|
| Name over the body | conversation title | persona name | `agent_set_name` |
| Character, instructions | none | persona | whatever it was started with |
| Agent, model, effort | player preferences | recipe: agent, model (no effort) | its own |
| Voice | player preference | recipe, else preference | player preference |
| Tools | all room tools | picked groups | all room tools |
| Auto-approve | one switch for all | per recipe, owner approves | its own harness |
| Conversation kept | yes, listed, resumable | **no** | its own harness |
| Panel | per conversation | per conversation, gone with it | none (no `panel_*` tools) |
| How many | 4 conversations | 4 personas, one of each | any (12 bodies in all) |

What follows from it (Minimal Bridge code):

- **One thing, many words.** "Agent" is an ACP program, a conversation, an MCP session and a body's `agent: true`.
  "Provider", "source", "offer" and "executable" name the same ACP program. A puppet is "actor" in code and wire.
- **Voice has three owners:** the player's preference, a persona's recipe, and a per-*puppet* map
  (`puppet_voices`). The last is dead code: nothing passes `voices` to the room's MCP server
  ([hosts.ts](../web/src/agents/host/hosts.ts)), so `puppet_voice` is never offered and the map is never written.
- **Name has no owner.** A persona's conversation takes the persona's name, but a later `title` from its agent replaces
  it ([slots.ts](../web/src/agents/host/acp/slots.ts), `case 'title'`), which renames the body. Not reproduced.
- **A persona does not stay itself.** Its conversation is not saved, and a body's place is remembered by conversation
  id ([agentBodies.ts](../web/src/agents/body/agentBodies.ts), `home`), so each start is a stranger in a new spot. The legacy
  bridge kept both, and gave each persona a workspace; here all share the program's folder.
- **A persona can pick very little:** only the model you already use for your current agent, the one voice you set
  up, and no MCP tools ([personaStage.ts](../web/src/persona/host/personaStage.ts)).
- **Instructions are written twice:** the MCP server's ([instructions.ts](../web/src/agents/host/mcp/instructions.ts))
  and the first prompt's ([prompts.ts](../web/src/agents/host/acp/prompts.ts)) repeat each other.
- **Changing your agent** closes every conversation and body that is not a persona's.

## 3. The layers

```text
  Player ── talks to, approves
     │
  INSTANCE   one conversation of a persona: history, process, queue, body
     │ made from                                                │ has one, while in the room
  PERSONA    the template: character, voice, model, tool picks  │
     │ runs on                                                  ▼
  AGENT      what thinks: how to reach it, what it can do     PUPPET   a body: pose, hands, label, state
     │ uses                                                     ▲
  HOST       one computer's programs, endpoints, secrets        └── also moved by others, scripts, the player
```

| Layer | Owns | Never holds | Kept where |
|---|---|---|---|
| **Host** | Allowlisted programs and URLs, secrets, speech engines | Names, voices chosen, instructions | Bridge `config.toml` |
| **Agent** | How to launch or connect, its quirks (asking mode, isolation), models and efforts, tools it can be given | Name, voice, character | Host entry plus the page's adapter |
| **Persona** | Id, name, character, task instructions, agent + model + effort, voice, tool picks, colour | Commands, secrets, permissions, memories | Page storage, shared by both players |
| **Instance** | Its name, the persona version it was made from, conversation and history, memory, live process, pause, queue, panel, place in the room | Character, voice, tools of its own: they come from that version | The owner's page storage |
| **Puppet** | Position, hands, what is shown over it, eye state | Anything about agents (already true of `Puppets`) | World state |

### Rules

1. **Every conversation is an instance of exactly one persona.** There is no separate "hosted agent", and players are
   never shown agents: what they make, put in the room and talk to is personas and their instances. Conversations from
   before this became instances of an ordinary persona, **Helper**, which is renamed or deleted like any other. A
   program that connects by itself is a **guest**: listed under the name it gave for as long as it is connected, to
   talk to or put away, not to edit. It takes a puppet only by joining (it names itself, speaks or asks for the
   player), and is told to only for work that is seen or tried in the room. A guest that gives its **T3 Code thread**
   is called by the thread's title (cut to 24 characters, and followed when the thread is retitled) and keeps its
   puppet until that thread is settled; what a player says to it is sent to the thread, and putting it away
   settles the thread. The friend speaks to a thread's puppet as to a persona's body, without being asked for leave
   first.
2. **A persona has any number of instances.** Each is **in the room** (one body) or **put away** (in the persona's
   history, to be brought back). **+ Add** spawns an instance. One limit counts all instances in the room.
3. **Instances are told apart by name and place:** "Scout", "Scout 2", or a name you give. The title the agent makes up
   labels the conversation in the list, and never renames the body.
4. **An instance keeps the persona as it was spawned.** Editing the persona changes the next ones, and marks the
   older instances outdated. So removing a tool from a persona does not reach them; taking back the approval does, and
   stops them.
5. **A puppet is at most one instance's body.** Other puppets are props.
6. **Nothing is keyed by puppet id.** Character, voice, tools and approvals go by persona; name, place, history,
   memory and panel by instance.
7. **Tools in force = what the agent can ∩ what the persona picks ∩ what the owner allows.**
8. **Instructions are put together from three places, each written once:** the room manual (the MCP server's), the
   agent's quirks, the persona's character and task.

## 4. Where each feature goes

| Feature | Layer |
|---|---|
| Launch command, ACP transport, asking mode, OpenCode isolation, sign-in hints | Agent |
| Model and effort: what there is / which one | Agent / Persona |
| Voice: how sound is made / which voice | Host / Persona |
| Voices on or off, gaze loudness, talk-button choice | Player preference, outside these layers |
| Character, instructions, colour | Persona |
| Room tool groups, MCP tool picks | Persona |
| Auto-approve, permission answers, moving others, lending to the friend | Owner's approval of a persona, for a person |
| Stop, resume, queue, traces, chat window, panel with Keep/Undo | Instance |
| Memory, history, refresh, put away | Instance |
| Talking to it, eye contact, gizmo, its place, words over the head | Instance, through its body |
| Move, look, grab, throw, catch, sense, see from its eyes | Puppet |
| Wake-ups from a game | Script → puppet → the instance whose body it is |
| Saved scripts (`behavior_*`) | Room, per player. Not part of a persona |

`puppet_voice` goes away: a voice is a persona's. `puppet_spawn` stays for props.

One exception (user's decision, 2026-12-30): an agent may choose its own voice with `voice_set`
([agentVoices.ts](../web/src/persona/host/agentVoices.ts)). The choice goes by instance (a guest's by its
session), takes the place of the persona's voice, changes no persona or approval, and is gone when the page reloads.
A persona's voice borrowed from the friend cannot be swapped there, so the choice is made from the player's own.

The Voices window (2026-12-29, [EMBODIED-AGENTS.md §5](EMBODIED-AGENTS.md)) chose a voice per agent body with the
legacy bridge. Here it says that a voice is a persona's. Its parts are the page's
([`voices/`](../web/src/agents/voices/voicePicker.ts)): the list by accent and gender, the samples from the puppet
and the kept choices ask only a `VoiceLink` of the bridge's link, so a persona's or an instance's voice can be
chosen and sampled with them once the adapter gives one.

## 5. Moving another puppet

Before step 5 any agent could move or remove any of its player's puppets, bodies too.

| What an instance moves | Needs |
|---|---|
| Its own body | Nothing: it comes with being in the room |
| A spare puppet | The persona's puppet tools |
| **Another instance's body**, a sibling's too | The puppet tools **and the owner's yes** |

- **The question** is put when it first tries: "Scout wants to move Builder". `Allow once` or `Always for this persona`.
  A guest's "always" lasts while it is connected.
- **Auto-approve does not answer it.** It is a gate of its own.
- **It covers move, look, reach, grab, release, throw, catch and remove.** Listing and sensing stay free.
- **Scripts go through the same gate**, or it is hollow: an agent could load a script that moves the body instead. A
  rule set records which instance loaded it, also one its panel's button loads. A game the player starts from the wrist
  menu is the player's own act.
- **The friend's puppets** stay out of reach of this player's agents, as now.

Puppets are not world objects: `world_update` does not reach them. So this sits on the `puppet_*` tools and
`world.puppet`, not on the tools that change the room.

As built: the question is [moveGate.ts](../web/src/agents/host/moveGate.ts), whose body a puppet is
[agentBodies.ts](../web/src/agents/body/agentBodies.ts). A tool call waits for the answer. A script cannot: its move fails
while the question stands, and one that goes on trying gets through on a yes. After a no it is not asked again for a
minute. The question keeps agents out of each other's way: a player moves any of their page's bodies, and so does a copy of the friend's shared script.

## 6. Refreshing and memory

### Outdated instances

An instance is **outdated** when its persona has been edited since it was made. It goes on working as it is, and shows
a mark on its body and in the list.

**Refresh** makes a successor from the persona as it is now. It takes the old one's name and place, and the old one is
put away, not deleted, so a refresh can be taken back. A new version the owner has not allowed yet is asked about
first. The player chooses what the successor brings along:

| Bring | Default | How |
|---|---|---|
| Memory | yes | The notes are copied. The old instance keeps its own |
| History | no | The successor can read the old conversation with a tool, and its window shows it above a divider |

History is what was said, not the agent's thoughts and tool calls. It is **read, not replayed**: loading the old
conversation itself would bring the old character and instructions with it, and would not work after a change of agent.
The successor gets a copy of the last 100 lines, so it has them whatever becomes of the old one
([chat.ts](../web/src/agents/host/mcp/chat.ts)). All lines of one agent program still share one limit of 1000.

As built: the mark is on the bodies of your own instances only, and the choice is made in a window that
**Refresh** in the persona editor opens. Where the successor cannot be made, the old one stands again.

### Memory

Each instance has notes of its own, which it keeps with tools: `memory_list`, `memory_read`, `memory_save` and
`memory_remove`, shaped like the `behavior_*` tools.

- **Only its own.** No instance reads another's. What every instance should know goes into the persona.
- **Every instance has it**, without a tool pick. The names of its notes are in its introduction, so it knows what to
  look up after a refresh or a restart.
- **The page keeps it** (a new store in [storage.ts](../web/src/minimalBridge/storage.ts)), not the agent's working
  folder, so it is the same for every agent. Clearing the browser's site data loses it.
- **The players read and delete it** from the instance: the owner, and the friend who is shown that window. Notes are handed back to the agent as notes, not as instructions.
- **Put away keeps it; deleting the instance deletes it.** Guests have none: they end when they disconnect, and their
  own program may have a memory.

As built ([memory.ts](../web/src/agents/host/mcp/memory.ts),
[toolsMemory.ts](../web/src/agents/host/mcp/toolsMemory.ts)): at most 40 notes of 4000 characters each, and
`history_read` for one that was refreshed with its history. The owner reads and deletes notes under **What they
remember** in the Personas window. An instance is
deleted for good under its persona's **Copies** tab or on its own screen, and **Clean up ▸ Start from scratch**
deletes every instance and conversation ([forget.ts](../web/src/agents/host/forget.ts)). What was built in the room,
saved behaviors, approvals, the player's settings for agents and the agent programs' own transcripts stay.

## 7. Two players

- **Host and agent are private** to the computer they are on. Only offers (ids, names, model and voice lists, tool
  lists) travel, as now.
- **A persona is shared** and either player may edit it. It refers to offers and can never carry a command or secret.
- **Instances run on the owner's computer**, so the owner allows a persona to run there. Both players talk to them.
- **An approval is the owner's alone:** (persona digest, person, tools, auto-approve, moving others). One covers every
  instance of that version. Moving auto-approve here means a friend can no longer switch it on in the recipe, even
  pending approval.
- **The friend sees** the puppet and hears its voice, and knows nothing of agents, as now.

## 8. Order of work

Each step ships alone. New product code goes in `web/`, per [AGENTS.md](../AGENTS.md).

| Step | What | Protocol |
|---|---|---|
| 1 | **Done 2026-12-29.** A persona keeps its name; `puppet_voice` and `puppet_voices` are gone; one room manual ([instructions.ts](../web/src/agents/host/mcp/instructions.ts)) | none |
| 2 | **Done 2026-12-29.** **Character** in the persona editor, as presets and free text that are written into `instructions` ([character.ts](../web/src/persona/character.ts)) | none |
| 3 | **Done 2026-12-29.** Every conversation's id is its own for good, and says which persona it is an instance of ([records.ts](../web/src/agents/host/acp/records.ts); none named: one from before every conversation had a persona). Persona conversations are saved and taken up again; place, lines, panel and pictures go by instance | none |
| 4 | **Done 2026-12-29.** A conversation in the room is an instance of a persona, and several of one persona can stand. Instances are numbered ("Scout 2") and keep their names whatever the conversation is called; one limit of 8 counts them all; changing your agent closes nothing ([slots.ts](../web/src/agents/host/acp/slots.ts), [instances.ts](../web/src/persona/instances.ts)). An instance is named by hand on its page | none |
| 5 | **Done 2026-12-29.** The gate of §5, for tools and for rule sets ([moveGate.ts](../web/src/agents/host/moveGate.ts)) | none |
| 6 | **Done 2026-12-29.** §6: memory tools; outdated mark and refresh, bringing memory and history ([memory.ts](../web/src/agents/host/mcp/memory.ts), [slots.ts](../web/src/agents/host/acp/slots.ts)) | none |
| 7 | **Done 2026-12-29.** Persona editor offers every agent's models/efforts, multiple voice sources, and opted-in HTTP MCP tools; effort; body colour; auto-approve moved into owner approvals with N-1 downgrade for v1 peers and legacy bridges ([offerCatalog.ts](../web/src/persona/host/offerCatalog.ts), [mcpClient.ts](../web/src/minimalBridge/mcpClient.ts), [colors.ts](../web/src/persona/colors.ts), [peer.ts](../web/src/persona/peer.ts), [personas.ts](../web/src/persona/host/personas.ts)) | persona protocol 2 (v1 compatible) |

Step 7 uses persona protocol 2 because v1 readers drop unknown fields ([messages.ts](../web/src/persona/messages.ts)), which
would produce different digests between players ([versioning](../protocol/README.md#versioning)). Connections negotiate
down to `min(local, peer)` (`1` with a v1 page, stripping `agent.effort`, `color`, and `offers.agents[].efforts`).
`slots.ts` was split with
[slotLifecycle.ts](../web/src/agents/host/acp/slotLifecycle.ts) to stay comfortably under the file length limit, and on
2027-01-02 by subject: what the page may ask of it ([hostContract.ts](../web/src/agents/host/acp/hostContract.ts)), how
the processes are started ([processes.ts](../web/src/agents/host/acp/processes.ts)), the requests that wait
([requests.ts](../web/src/agents/host/acp/requests.ts)), the permission modes of the agents that are open
([modeControl.ts](../web/src/agents/host/acp/modeControl.ts)) and the list of conversations
([sessionList.ts](../web/src/agents/host/acp/sessionList.ts)).
