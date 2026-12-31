# Personas

> **Which bridge (2026-12-29).** What follows describes the legacy `bridge/` (v2), which owns personas and approvals.
> Under [Minimal Bridge](MINIMAL-BRIDGE-PLAN.md) the page owns them (`web/src/minimalBridge/`), and what the friend
> may use is what its owner shares under **Services** ([SERVICES.md](SERVICES.md)), in place of `lend` and offers.

Custom agents the players put together in VR. A new persona needs no code change and no rebuild: an owner declares once
what their bridge may lend, and the rest is picked in the room.

Status: built 2026-12-29 (all three stages below). Stages 1 and 2 were tried end to end in a headless browser on one
computer, with a real bridge, the stand-in agent and two tabs (the friend's without a bridge). Several at once came after that. Of stage 3 only each
bridge's side is tested, not a voice or tool borrowed across two pages. Not yet tried in a headset, on two computers,
or with a real agent.

## 1. Three things

| | What it is | Where it lives |
|---|---|---|
| **Offer** | What an owner's bridge is willing to lend: an agent (with its subscription or login), a voice and where it is made, tools of an MCP server | The owner's `config.toml` |
| **Persona** | A shared recipe either player can edit: name, instructions, agent, model, voice, room tools, MCP tools, auto-approve | Both players' pages (browser storage), kept in step over the control channel |
| **Approval** | An owner's yes for one version of one persona to use their offers, for one person | `approvals.json` beside the owner's `config.toml` |

A persona only **refers** to offers. It can never hold a command, an environment variable or a secret, and none of those
ever leaves the owner's computer: only ids, names, model and voice names and tool lists travel.

### Declaring offers

An agent of `[[providers]]` and the voice of `[tts]` can be lent from the wrist menu, **Bridge ▸ Configure**, which
writes the entries below. An entry with its own `models` or `voices`, and every `[[offers.mcp]]`, is edited in the file.

```toml
[[offers.agents]]
id = "oc-mac"
name = "OpenCode Go on my MacBook"
provider = "mac-opencode"          # a [[providers]] entry
models = ["opencode-go/glm-5", "opencode-go/kimi-k3"]   # default: the provider's `models`

[[offers.voices]]
id = "kokoro"
name = "Kokoro on my MacBook"
voices = ["af_heart", "am_puck"]   # default: the [tts] voices
# tts = { protocol = "openai", url = "http://mac.local:8880/v1/audio/speech" }   # default: [tts]

[[offers.mcp]]
id = "home"
name = "Home Assistant"
url = "http://homeassistant.local:8123/mcp"   # or command = "…", args = […], env = { … }
secret_ref = "keyring:home_assistant"         # sent as a bearer token; url only
tools = ["HassTurnOn", "HassTurnOff"]         # default: all the server lists
unasked = ["HassTurnOn"]                       # lent to a friend's persona, these run without asking
```

The command of an `[[offers.mcp]]` entry runs on the bridge's own computer. OpenCode runs isolated and does not see the
MCP servers of the owner's own OpenCode setup, so they are declared here. The room's tools need no offer.

## 2. Who holds what

- The **agent owner** is whoever offered the persona's agent. The persona runs on their bridge, beside their usual
  hosted agent, as one more of its open conversations: with its own agent process, body in the room, chat window, panel,
  tools and workspace (`<workspace>/personas/<id>`, no project folders). Up to **four** personas run at once on one
  bridge. Stopping one takes only that one away; starting a changed version replaces the one that runs.
- The other player's words go to the owner's **page**, from there to the owner's **bridge**, never to the agent. On the
  Minimal Bridge every persona in the room hears both players, with nothing to allow first.
- **A persona knows who it belongs to and who speaks to it** (Minimal Bridge). Its owner is named in its
  introduction, and every request ends with a line from the lobby: `From <name>, your owner.` or `From <name>, the
  other player, not your owner.`, by the names the players gave themselves. The same holds for a press on a button,
  for a rule set's wake (who last acted in the game) and for a timer (who started it). The page states it, so it
  does not rest on what the words say. What to do about a request of the other player is the persona's to decide: it
  may do it, or say that it would rather its owner asked.
- A voice or MCP server offered by the *other* player stays on their computer. The agent owner's bridge asks for each
  sentence or tool call through both pages; the lender's bridge checks its own approval every time.

## 3. Approval

- A bridge refuses everything it has no approval for, whatever the shared panel says.
- An approval is bound to the persona's **digest** (SHA-256 of everything in it but its revision number) and to the
  person it is for (their key, or "self"). Any change to instructions, model, agent, voice, tools or name asks again.
- It lasts until revoked (in the persona panel). "This session" ends when the other player leaves or the bridge stops.
- The prompt is made by the owner's bridge from the persona itself, not from anything the other player wrote about it,
  and shows the instructions in full.
- **Only the owner's own hand.** The prompt is a window of its own set: agents' `window_*` tools cannot reach, restyle
  or close it, it stands straight ahead and takes the pointer before anything it covers, it has a frame no other window can have, it is left out of pictures agents take, its buttons wait a
  moment before they work, and puppets cannot press windows at all.
- A permission prompt for a risky action goes to the owner, also when the other player's words caused it.
- **Auto-approve is part of the recipe.** With `auto_approve` on, the owner's bridge answers the agent's permission
  questions itself (`allow_once`), also for requests of a friend who may talk to it. Either player can set it, but it
  takes effect only with the owner's approval of that version, whose prompt says what it means. The owner's
  auto-approve switch for their usual agent does not reach personas, and a persona's cannot be switched on by hand or
  by voice; switching it off holds until the persona starts again.

### What this can and cannot hold back

- **Room tools** and **offered MCP tools** are enforced by the bridge: a tool that was not picked is not listed and is
  refused.
- An agent's **built-in shell and file tools** are held back only as far as the agent asks permission. An agent that can
  run commands on the owner's computer can do what the owner can do there, including reaching the bridge itself. The
  panel and the prompt say so. Give personas that a friend talks to an agent you trust to ask.
- Some agent programs load their owner's own setup (Claude Code reads the user's settings and MCP servers); those tools
  are outside the persona's list. OpenCode from the catalog is isolated from them.

## 4. Who a person is

A lasting **person key**: an ECDSA P-256 pair each browser makes once and keeps (IndexedDB, not extractable where the
browser allows). The id is the base64url of the first 16 bytes of SHA-256 of the public key. A peer proves it holds its
key by signing the other side's random challenge together with both DTLS fingerprints of this very connection, so a
proof cannot be passed on from another one. A different browser is a different person, and is asked about again.

## 5. Page to page

One control message, which builds without personas drop:

```json
{ "type": "persona", "id": 7, "part": 0, "parts": 3, "data": "…" }
```

`data` joined over the parts is one JSON message `m` (at most 8 MiB in all). This protocol has its own version,
**1**, in the first message, `hello`; both sides use the lower one. Personas add nothing to the peer protocol's own
version number.

| `m.t` | Fields | Meaning |
|---|---|---|
| `hello` | `v`, `key` (public, base64url), `nonce` | First, after `peer_info` |
| `proof` | `sig` | Signs `vr-lobby-person-1`, the other's nonce, both fingerprints and the signer's key |
| | | Everything below is ignored until the proof holds |
| `offers` | `offers` | What the sender's bridge offers (null: none) |
| `def` | `persona` | A persona, or its tombstone (`deleted`); the higher `rev` wins |
| `state` | `running`, `granted`, `yours?` | What the sender's bridge runs, which `(persona, digest)` the receiver may use, and which instances there are the receiver's own |
| `ask` | `persona` | "May I talk to this?" The receiver's bridge prompts its player |
| `say` | `id`, `text`, `own?`, `instance?` | Words for a persona that runs on the receiver's bridge. They are the sender's, unless `own`: the receiver pressed **Send** themselves, on their picture of the sender's window. A build without it takes them for the sender's |
| `voice` | `req`, `id`, `body`, `audio` | The same, spoken: 16 kHz mono 16-bit sound, base64, at most 2 minutes, said to the puppet `body` |
| `heard` | `req`, `text` or `error` | What the receiver's bridge wrote it down as and gave to the persona, or why not |
| `line` | `id`, `name`, `text` | An answer of the persona, for the other player |
| `borrow` | `req`, `persona`, `call` | Use the receiver's voice or tool for one sentence or call |
| `lent` | `req`, `ok`, `audio`, `mime`, `text`, `error` | The answer to `borrow`, sent in paced pieces |
| `services` | `stt` | The speech to text the sender shares ([SERVICES.md](SERVICES.md)) |
| `instance` | `op` (`add`, `back`, `away`, `delete`, `read`), `persona?`, `convo?` | What the sender wants done with their own instances on the receiver's computer. Only where `state` carried `yours` |
| `chat` | `convo`, `lines`, `state?` | The answer to `instance` `read` |

**Speaking to a body.** A player allowed to talk to the other's persona may face its puppet and hold the talk control,
as with their own; they need no agent and no bridge for it. Each entry of `state.running` carries `bodies`, the puppet
ids of its instances. A page from before `bodies` sends none and is never sent `voice`, and it ignores the field, so
the number stays. The owner's page writes down only what is for a persona it has allowed.

**Sending a recording.** It can be 5 MB, and it shares the control channel, and with the poses and voices one path,
so it goes in paced pieces ([paced.ts](../web/src/persona/paced.ts)): 20 KiB each, at most about 40 KiB queued, at
most 64 KiB a second (the longest takes 80 s), slower when the queue backs up, and given up with a message to the
speaker after 150 s, when nothing moves for 15 s, or when the connection goes. The wire format is the same as before,
so no number changes: a receiver of any build joins the pieces, and an older sender's burst is still taken. Who gives
up sends the remaining parts with empty `data`, so that the receiver reads nothing and keeps nothing.

## 6. Page to bridge

New frames of [protocol v2](../protocol/bridge-v2.md). A bridge that has them says `personas` in its capabilities, and
a page that understands them says so in `sys.hello`; neither sends them to an end that did not, so the number stays.

| Client → bridge | |
|---|---|
| `persona.people { self, peer? }` | The player's key id, and the proved friend (`{ key, name }`) |
| `persona.ask { persona, for_friend }` | Prompt my player for this |
| `persona.answer { id, allow, session }` | My player pressed a button of the prompt |
| `persona.revoke { persona_id, digest, peer }` | |
| `persona.start { persona }` | |
| `persona.stop { persona_id }` | |
| `persona.say { persona_id, text, instance?, own? }` | Words from the friend's page; `instance`, sent only where instances are known of, is the one spoken to. `own`: this player said them there. The legacy bridge ignores it |
| `persona.lend { req, persona, call }` | The friend asks for a voice or tool of ours |
| `persona.borrowed { req, ok, … }` | What the friend answered to `persona.borrow` |

| Bridge → client | |
|---|---|
| `persona.offers { offers }` | What this bridge offers; on connect and when it changes |
| `persona.state { running, approvals }` | `running` is a list; each entry's `convo` is the key of its conversation, once that is open |
| `persona.prompt { prompt? }` | Ask the player; none: take the prompt away |
| `persona.borrow { req, persona, call }` | Get this from the friend |
| `persona.lent { req, ok, … }` | The answer to `persona.lend` |
| `persona.notice { text }` | Something refused or failed, in words for the player |

## 7. In the room

The **Personas** window (wrist menu → Personas → **Edit**, or the AI Agent section of the page) is built from the
[reusable components](UI-COMPONENTS.md). Text is typed with a keyboard or dictated: press a field, then type, or hold
push-to-talk. Talking to a persona on the other player's bridge is a field with Send in the same window.

A running persona stands in the room with its name over it. **Whom you talk to is whom you face**, or whose window you
pick, as with the hosted agent's other conversations. Starting your own brings it to the front; one started because your
friend asked leaves you with whom you were.

- Changing the model or provider of the usual agent leaves the personas as they are. A persona's own model and settings are
  not changed from its conversation.
- A persona keeps its conversation from one start to the next until it is changed. On the legacy bridge its chat lines
  are listed with the usual agent's current provider, so changing that hides earlier ones from the chat window.
- On the Minimal Bridge a persona has **instances** ([AGENT-LAYERS.md](AGENT-LAYERS.md)), each a conversation of its own
  with its chat lines, panel, pictures and place in the room. **+ Add** in the Personas window makes one;
  adding again makes another, called "Scout 2" and so on. **Put away** takes one out of the room, and it is listed
  under the persona's **In the room** tab to be brought back as it was spawned, also after the persona was changed. What the other
  player says to a persona goes to the instance that has stood longest.
- An instance made before the persona was changed is marked outdated, and **Update to today's …** on its page puts a successor in its
  place,
  with its memory and, if picked, what was said ([AGENT-LAYERS.md §6](AGENT-LAYERS.md#6-refreshing-and-memory)). Each
  instance keeps notes of its own, which you read and delete on its page. **Clean up** in the Personas window puts all
  away, deletes personas (those made from a template can be kept) or takes back everything allowed.
- At most 8 agents stand in the room, personas and conversations of your agents together. A blank or idle conversation
  of an agent makes way by itself; a persona stays until you put it away.

**Character** is how a persona talks and behaves: ready-made traits and words of one's own, above its instructions in
the window. It has no field of its own: it is the first paragraph of `instructions`
([character.ts](../web/src/persona/character.ts)), so bridges, the other player and the approval question need not know
of it. Both bridges take it.

**Inspect**, on a persona of yours and on each of its instances, shows everything it is given: what it is told part
by part, its tools and which run unasked, and every setting. There you also write your own instructions for all
your agents or for one program, and set the variables a program is started with. These are kept in your browser
alone ([STORAGE.md](STORAGE.md)); the value of a variable that authenticates is never shown again. **Activity log**
lists what every agent was asked, said, did and asked leave for, and the raw ACP messages since the page was
loaded.

**The Personas tab of the wrist menu** has two lists ([rosterPage.ts](../web/src/xr/menu/rosterPage.ts)).
**Instances**, shown first, are those in the room (press a name to talk to it; **Put away**, **Edit**, **Delete**),
those put away (**Bring back**), and those the other player shares (talk only). **Personas** are the templates: **+ Add**
puts a new instance in the room, **Edit** and **Delete** change the template, **+ New persona** starts an empty one or a
GUPPI. **Select…** in either list puts away, brings back or deletes several at once; deleting asks first. There is no
talking to anything that is no persona's instance: with nobody in the room, the owner's own words call their
Assistant ([below](#the-default-assistant)).

## The default assistant

Every player on the Minimal Bridge has one persona they did not make: **Assistant**, listed first. It has no character
(neutral and direct), has all the room's tools, and also changes settings for them so that nothing is typed in the
headset. It is added to the room and handled like any instance, but its persona is not edited or deleted. **Bridge ▸ Configure ▸ Change by talking** on the wrist menu calls it (the
Personas window lists it too); it stands in the room and asks what to change.

- It runs on the agent in use, speaks in the usual voice and never approves by itself. The owner allows it once, as any
  persona, and again when the agent in use or its instructions change.
- **It comes when its owner speaks to an empty room.** With no instance and no guest in the room, what the owner
  says into their microphone or types into the page's request box, to nobody by name, stands the Assistant up, and
  those words are the first it is asked; it is not told to greet. What they say while it starts waits and follows in
  order. There is no "start this persona?" question for it: speaking to it is the owner's yes, which is kept and
  listed under **Allowed** like one they pressed, and is theirs to take back. That yes is to the Assistant only: what
  it does with commands and files is asked about as ever, unless its **Permissions** or those of its agent
  (**Bridge ▸ Configure ▸ Permissions**) are set to a mode that asks less. Where it was allowed before as something else (its instructions or its agent changed
  since), or its instructions are not the page's own, the usual question is shown and the words are listed as not
  heard.
  - Only the owner's own words call it. The page marks a request as such in one place, where its request box and its
    talk control send (`asOwnWords` in [guest.ts](../web/src/ui/guest.ts), from
    [requestPicture.ts](../web/src/world/requestPicture.ts)); the mark is not sent to anyone. The friend's words, a
    window's or a script's text, a press, a rule set's wake, a timer, a watched thread, another agent and whatever
    arrives over a connection do not carry it, and do not pass where it is looked at
    ([summon.ts](../web/src/minimalBridge/assistant/summon.ts), asked from `takeRequest` in
    [hosts.ts](../web/src/minimalBridge/hosts.ts)).
  - After a reload, the words wait for those that stood in the room and go to the one that was in front; no second
    Assistant is called while they come back ([comeback.ts](../web/src/minimalBridge/acp/comeback.ts)).
  - Where it cannot come (the bridge offers no agent, it could not be started), the words are listed as not
    delivered with a "Lobby" line that says why, which is also shown as a caption. With the bridge away or personas
    off, the request is not sent at all and the page says so, as before.
- **What it runs on** is chosen on a page of its own: press it in the Personas window, or **Runs on** beside it on the
  wrist menu's Personas tab. There are its agent (the same choice as **Bridge ▸ Configure ▸ Agent**), a model and an
  effort of that agent, and **Permissions** (the modes that agent offers), which is asked about in the owner's window as for
  any persona and, where the Assistant was not allowed yet, allows it too. All four are its owner's alone to press
  and are kept in their browser ([runsOn.ts](../web/src/minimalBridge/assistant/runsOn.ts)). The next Assistant
  starts on them; one in the room on the same agent takes a new model or effort at once where its agent can change
  them as it runs, and else when it next starts. Its model and effort are no part of what the owner allowed
  (`versionOf` in [personas.ts](../web/src/minimalBridge/personas.ts)), as its voice is not: changing them does not
  ask again. Another agent does.
- The page's own settings it changes with `settings_get` and `settings_set`, which no other conversation has
  ([settingsTools.ts](../web/src/minimalBridge/assistant/settingsTools.ts)). Which agent is used, its permissions, lending
  and other bridges stay the player's own presses, and speech to text is not turned off by talking.
- Everything else, `config.toml` too, it hands to a coding agent through the T3 Code MCP server, which the agent it
  runs on has to be signed in to ([setup](../minimal-bridge/README.md)). The thread outlives a restart of the bridge.
- It is its owner's: it is not stored with the shared personas, the other player is not lent it, and a copy of it from
  their page is ignored. They can speak to it where it stands, as to any persona, and a rule set can wake it; it is
  told who did. What it says aloud is heard in the room like any agent's answer.
- On the Minimal Bridge, persona protocol 2 adds discovered models and efforts across all agents, multiple voice
  sources (including Wyoming `describe` and HTTP `/voices` discovery), opted-in HTTP MCP tool offers (toggled under
  **Bridge ▸ Configure**), per-persona **Effort**, and per-persona body **Colour** (the collar keeps the owner's hue).
  Peers still on v1 and legacy bridges receive downgraded v1 payloads.
- On the Minimal Bridge, **Permissions** belong to the owner's approval rather than the shared recipe (changed
  2026-12-31; it was an Auto-approve switch that answered every question with yes). The choice is one of the
  permission modes the persona's agent itself offers, by the agent's names: for Claude Code "Manual" (asks every
  time), "Accept edits", "Plan" and "Auto", in which Claude decides routine things itself with its safety check and
  asks about the rest. It is picked in the armed approval window or on the persona's **Allowed** tab; a mode that asks
  less than every time is confirmed first, going back to asking applies at once. The page never answers a permission
  question for the player in any mode: what the agent still asks reaches its owner.
- A friend-triggered turn uses the mode only when both the owner's and the friend's grants name one; otherwise the
  agent asks every time for it. That covers what the friend says, what they press and the wakes that follow from it,
  also one that waited behind a turn of the owner's.
- The owner's choice for an agent (**Bridge ▸ Configure ▸ Permissions**, the **Permissions** chip on its panel, or
  "auto approve on" by their own voice for the mode `auto`, each confirmed on the agent's window) holds for every
  conversation of that agent on this page that has no mode of its own. It never holds in a turn of the friend's. It is
  kept in this browser, per agent, and taken up again at the next start. An agent that does not offer the chosen mode,
  refuses it or lands in another is put back to asking, and its panel says so. An old "on" becomes `auto` where the
  agent offers that, and asking where it does not.
- Its instructions are [template.ts](../web/src/minimalBridge/assistant/template.ts), and only the page words them.

## 8. Built in three stages

1. Own offers only: panel, instructions, model, voice, room and MCP tools.
2. The friend sees, edits and talks. What runs on the owner's computer at their word is the owner's to approve.
3. Mixed owners: one player's agent with the other's voice or MCP tools.
