# Embodied agents and puppets — design

*Started 2026-12-28. Steps 1 to 4 are built.*

A **puppet** is a head, a tapering body and two hands in the room that both players see. It is moved by an agent
through tools, or by a script every tick; it picks things up, carries and throws them; and a picture can be taken from
its eyes. A puppet knows nothing of who moves it.

A player can make one puppet the **body** of an agent's conversation. Then it is spoken to like a person in the room
(point at it, hold the talk control, speak), what the agent says appears over its head, and its eyes show what the
agent is doing. Puppets are additional actors: none takes the second player's place.

It builds on what exists: the agent world ([AGENT-WORLD.md](AGENT-WORLD.md)), the bridge and its tools
([tools/lobby-bridge/README.md](../tools/lobby-bridge/README.md)), and the hosted agent with a window per conversation
([ACP-AGENT-UI.md](ACP-AGENT-UI.md)).

## Status

| Step | What | State |
|---|---|---|
| 1 | A body per conversation, seen by both players; move, look, see from its eyes; say things over its head; point at it to talk to it | Built 2026-12-28 |
| 1.5 | Puppets apart from conversations: agents spawn and move any number of them, scripts steer them every tick, a conversation may be attached to one | Built 2026-12-28 |
| 2 | Hands: grab, carry, put down, throw, hold out, and catching what is thrown to it; `grab` and `release` events say which puppet did it. A collar in the colour of the player a puppet belongs to | Built 2026-12-28 |
| 3 | Wake-ups: a rule script prompts the agent whose body a puppet is, a few times a minute at most. A game with seats that a puppet can play, as a worked example. Agent against agent on one player's page | Built 2026-12-28 |
| 4 | Senses (`puppet_sense`): what is around a puppet, how it moves, what flies towards it. Behaviors: scripts kept by name, two built in. A voice: what an agent says is spoken from where its body is, by a program or server the player names | Built 2026-12-28 |
| | Eye contact: while its player holds the talk control and speaks to it, an agent's body looks at that player's head, and turns back to what it did when they let go. The page does it; agents and scripts do nothing for it | Built 2026-12-28 |

How steps 1 to 3 were checked: unit tests in `web/` and the bridge; `web/scripts/check-rules-sandbox.mjs` after the
script API changed; and runs in headless Chromium (software rendering, flat page, one player) against the real bridge
with an MCP client, which spawned a puppet and took a picture from it, moved and turned its own body, and loaded a
script that steered two puppets by itself. For step 2: an agent's body took a box from the floor, carried it, put it
down at a point, took it again and threw it at a point 3.2 m away, where it first touched the floor about 0.1 m short;
and a script had two puppets throw a box to each other six times in 14 seconds, with nobody prompting. Catching: two
puppets 4.8 m apart, each told to catch the ball, threw it to each other by tool calls and caught it seven times out of
seven. Step 3: a whole game of noughts and crosses ([example 9](AGENT-WORLD-GUIDE.md#9-noughts-and-crosses-that-a-puppet-can-play))
in which one puppet was moved by tool calls and the other was an agent's body; the script woke that agent for each of
its turns, the wake arrived through `lobby_next_request` marked with the rule set's name, and the moves it named were
made with `puppet_grab` and `puppet_release`. First with a test client that did what the wake said; then with a
language model: Claude Code, started with the bridge as its only MCP server and told once that it plays O with its
body and that the game says when. It won in three moves of its own, each 6 to 8 seconds after the wake, with 15 tool
calls in all and none refused; the other side was a fixed order of moves, so this shows that the prompt is enough to
move from, not how well it plays. Senses (step 4): a script that only asks `world.puppet.sense` each tick moved a
keeper along a line to where a thrown box would pass, twice out of two clean throws, in a test browser that drew 13
frames a second; the box was then caught once. Behaviors: the built-in `follow`, loaded by name through the real
bridge, brought a puppet from 3.5 m away to 1.00 m from the player's head and facing it. Voice: with a stand-in program
that writes a tone, what an agent said reached the page as sound and was played to its end, with and without a body,
in a browser without loudspeakers; muted, which it is at first, it played nothing, and muting stopped it in the
middle. That the friend hears it rests on unit tests of two made-up pages: two real players were not tried. No real
voice was tried and nobody listened to where it comes from. A wake for a
conversation of the hosted agent that is not in front is covered by the bridge's tests with its mock agent. **Not** checked:
how a friend's puppets look (their colour and their hands rest on unit tests of what is sent), in a headset, the `body` button of a window in VR, pointing
at a body while talking, two players (what the friend sees rests on unit tests alone), a hosted (ACP) agent with
several conversations, and a live update.

Eye contact was checked on 2026-12-28 with unit tests (`eyeContact.test.ts`) and with two connected pages in headless
Chromium, both in VR through the IWER WebXR emulator, the bridge played by a stand-in: the body had been told by
`puppet_look_at` to look elsewhere; holding X on the left controller turned it to the talking player's head (97° off
before, under 1° while held), it followed the head to the other side of the room, and letting go left it turned exactly
as before; the friend's page showed the same turns. A press let go in the middle of the turn, and the body taken away
while the button was down, were tried too. **Not seen in a real headset**: how fast the turn feels, and whether the
eyes meet the player's, are untried.

Not in `frame/`, on purpose ([AGENTS.md](../AGENTS.md)): the native client drops the two messages as unknown types, and
its copy of a shared script has no `world.puppet`. It does see what a puppet holds move, and hears the `grab` and
`release` events, as those are the world's own.

## 1. Principles

- **A puppet belongs to a player's page, not to the session.** It rides on its owner's connection, as that player's
  entities do. The two-peer rule of the lobby and of the world protocol stays as it is.
- **Three things are kept apart.** The *puppet* (a thing in the room), its *controller* (a tool call, or a script;
  the last command counts), and the *attachment* of a conversation to a puppet, which makes it that agent's body.
- **Anyone on the page may move any of its puppets**, as any agent may change any entity. Agents and scripts make and
  remove puppets freely.
- **Only the player attaches.** An agent cannot make a puppet its body, nor take its body away. `puppet_list` tells it
  which one is its own.
- **Only its owner talks to a body.** The friend sees it, and sees what it attends to. Lending is a later decision (§7).
- **It looks like a machine.** Nobody should take a puppet for a player. A body is full size and light; a puppet that
  is nobody's body is smaller and grey.
- **Whose it is shows.** A collar and the lid of the body, and the name, are in the colour of its player: blue for
  one's own, violet for the friend's.
- **Hands are a player's hands.** A puppet takes things by the same claim and with the same `grab` and `release` events
  as a player, so rule sets need no special case; the event names the puppet. A player's hand wins: they can take a
  thing out of a puppet's hand, and a puppet cannot take one out of theirs.
- **What is attended to is visible.** A head turns to what it looks at; the eyes light up for a moment when a picture
  is taken from them, on both sides.
- **Private things stay private.** What an agent says appears over its body's head for its owner only. Shared screens
  are blank in every picture.
- **Puppets stay**, like entities: until an agent or a script removes them, or the player clears the world. They are
  not tied to a game or to the agent that made them. A body goes when its conversation is closed.

## 2. What a puppet is

A puppet is **not an entity**. An entity is shared state that either side may change, and the store has rules for
changes that cross. A puppet is changed by one side only, so it needs none of that, and keeping it out of the store
keeps the store's convergence untouched.

| Field | |
|---|---|
| `id` | Unique among its side's: given by whoever made it, or `p1`, `p2`, … |
| `name` | Shown over its head. For a body: the conversation's title, or the agent's name |
| `pos` | Its eyes, in the room frame. Height is kept between 0.3 and 2.5 m |
| `rot` | Where it looks: -Z of this rotation |
| `state` | `idle`; for a body also `working` (its agent is in a turn) and `asking` (it waits for its player's answer); `looking` while a picture is taken from its eyes |
| `agent` | `true` on a body |
| `hands` | Where its left and right hand are, while either is away from its side |

At most **32** a side: a limit against runaway scripts, not a design number. Wire format: `world_actor` and
`world_actor_gone` on the `world` channel, [protocol/world.md §8](../protocol/world.md#puppets). The owner sends the
whole puppet on every change, at most ten times a second while it moves; the other side eases what it shows towards
what it last heard.

A puppet has **no collider**: it passes through things and things through it, and so do its hands. A hand takes hold
of a thing only when it is told to (`puppet_grab`). It reaches 0.7 m from the shoulders, which are 0.2 m below the
eyes, and goes at 1.6 m/s. What it holds is held as a player holds it: not simulated until it is let go of.

## 3. For the player

- **In VR:** each conversation window has a `body` button in its bar. Pressing it puts a body where the window stands,
  facing the player, and puts the window away. Pressing the body with the pointer makes it the one that is talked to and
  brings its window back beside it; the window's button, now lit, takes the body away again.
- **On the page:** `Give it a body` in the agent's drawer does the same for the conversation that is talked to, a step
  in front of the player.
- **Talking:** hold the talk control while the pointer is on a body, and what is said goes to that conversation.
  Otherwise it goes where it went before. Puppets that are nobody's body cannot be pointed at.
- **Eye contact:** for as long as the talk control is held (the A or X button, `V` or the button on the page, or
  listening started from the wrist menu), the body of the agent that the words go to turns its head to the player's
  head and follows it. When the control is let go it turns back to how it was, or to where it was told to look
  meanwhile. It happens at no other time, the body does not leave its place, and the friend sees it. An agent without
  a body does nothing, and neither does a body whose agent is not the one spoken to. It is laid over what agents and
  scripts tell the puppet (`setGaze` in `actors.ts`): a look, a move or a script's `pose` during it is carried out
  underneath and none of it is lost; only the way the head is turned waits for the control to be let go. A body is
  one player's and only that player speaks to its agent, so two players never hold the control to the same body.
- **Hearing:** what the agent says with `lobby_say`, and the answer of a turn, appear over its body's head for 8
  seconds. In VR that replaces the caption in front of the player.
- **Clearing:** `Clear world` also takes away the puppets that are nobody's body.
- A body goes when its conversation is closed, when the agent is turned off, and when the page is reloaded.

## 4. For the agent

| Tool | Does |
|---|---|
| `puppet_list` | `{ puppets, yours }`: this player's puppets, and the id of the caller's own body or `null` |
| `puppet_spawn` | Makes one: `pos`, and optionally `id`, `name`, `look_at` |
| `puppet_move_to` | Glides one to `pos` at `speed` (0.1–3 m/s, default 1), turned the way it goes. Answers on arrival, after 12 s on the way (`arrived: false`, `eta_s`), or when sent elsewhere meanwhile |
| `puppet_look_at` | Turns a head to exactly one of `at` (a point), `entity` (an id), `player` (`mine` or `friend`) |
| `puppet_remove` | Takes one away. Not a body |
| `puppet_grab` | Takes a grabbable `entity` into a `hand`: goes to it if it is out of reach, holds the hand out, takes it. Answers when it has it, or says why not |
| `puppet_release` | Lets go where the hand is; with `at`, puts the thing down there, going there first |
| `puppet_throw` | Throws what a hand holds to come down at exactly one of `at`, `entity`, `player`. The page works out the arc; `speed` up to 10 m/s. `reaches: false` when that is not enough |
| `puppet_reach` | Holds a hand out to a point, with what it holds; `at: null` takes it back |
| `puppet_catch` | A standing order: which `entities`, or which `tag`, it catches by itself; `move: true` lets it go to where one comes down, at up to `speed`. `stop: true` ends it |
| `puppet_sense` | What it perceives within `radius`: things, players and puppets with `dist` and `bearing`, speeds, and where a flying thing comes nearest. Reads only |
| `lobby_screenshot` with `view: "puppet"` | The room from a puppet's eyes (`puppet`: its id). That puppet is left out; its eyes light up |
| `world_get` | `players.puppets` lists the puppets of both players, with `peer_id` |

Where a tool takes an `id` and none is given, it means the caller's own body. Which body that is: the bridge adds
`convo`, the key of the hosted agent's open conversation, to these ops
([page protocol](../tools/lobby-bridge/src/protocol.js)), and the page knows which puppet is attached to it. Agents
that connect over MCP by themselves have no conversations of their own, so they share the body of the page's one
window: a known simplification.

In a rule script ([AGENT-WORLD-GUIDE.md](AGENT-WORLD-GUIDE.md#rules-that-run-in-the-room)):

| Call | Does |
|---|---|
| `world.puppets()` | The puppets of both players, as in `world.players().puppets` |
| `world.puppet.spawn({ id, name, pos, look_at })` | Makes one; a promise of it |
| `world.puppet.move(id, pos, speed)` | Sets it gliding and answers at once |
| `world.puppet.look(id, at)` | Turns its head to a point |
| `world.puppet.pose(id, pos, rot)` | Puts it there now, for steering it every tick |
| `world.puppet.remove(id)` | Takes it away |
| `world.puppet.grab(id, entity, hand)` | As `puppet_grab`; the promise is kept when the hand has it |
| `world.puppet.release(id, { hand, at })` | As `puppet_release` |
| `world.puppet.throw(id, at, { hand, speed })` | As `puppet_throw`, at a point |
| `world.puppet.reach(id, at, hand)` | Holds a hand out, for steering it every tick with what it holds |
| `world.puppet.catch(id, { entities, tag, hand, move, speed })` | As `puppet_catch`; `null` ends it |
| `world.puppet.sense(id, { radius, tag, max })` | As `puppet_sense` |

Each counts against the 200 calls a second of a rule set, so a script steers about six puppets at 30 Hz with `pose`;
with `move` it needs a call only when the goal changes.

## 5. Two systems, and the latency problem

A turn of an agent takes seconds. A ball in the air takes half of one. The room therefore has a slow side and a fast
side, and what matters is not who gives an order but whether the thing that carries it out can react before the next
turn.

- **The slow side** is the agent. It decides what should happen and writes it down: as a tool call, or as a script.
- **The fast side** is the page. A `puppet_move_to` is carried out over time by the page, which is a fast side that
  cannot react: the puppet goes where it was sent, whatever happens meanwhile. A **script** is a fast side that can:
  it runs every tick in the rule sandbox ([AGENT-WORLD.md §8](AGENT-WORLD.md)), sees entities, players and puppets,
  and steers puppets with `world.puppet`. The agent thinks between turns and rewrites the script.

**Catching is the first reflex that is built in**, because neither an agent nor a script is fast enough for it: an
agent by seconds, a script by the frame or two its worker is behind. The order is given once (`puppet_catch`), and the
page does the rest every frame: for each thing named that flies, it works out the arc under the room's gravity for the
next 1.5 s, finds the first moment it is within reach of a free hand that can be there by then, and sends that hand
(at 12 m/s, where it reaches at 6). A thing within 0.12 m of the hand is taken, as by `puppet_grab`, and the `grab`
event has `data.caught`. With `move`, a puppet that stands nowhere in particular goes to where the thing comes down, if
it gets there in time at the speed it was allowed; one that was sent somewhere keeps going there. It does not catch
with full hands, out of a hand, what moves slower than 0.5 m/s, what a script moves, or what it has itself let go of
in the last 0.6 s. A bounce is not foreseen: after one the arc is worked out anew, which is in time for a lob and not
for a ricochet. How fast a thing goes is taken from where it was a frame ago, so that the friend's throws count too;
those arrive a little late, and are missed more often. Whether they are was not measured.

**Wake-ups are how the fast side calls the slow one.** A script calls `world.wake(puppet, text)`, and the agent whose
body that puppet is gets `text` as a prompt: "your turn", with what it needs to know to move. The agent no longer has
to poll, and two agents play each other without a player prompting them. Rules of it:

- Only a puppet that the player made a body can be woken; the script names the puppet, not the conversation.
- At most 6 a minute for one conversation (`WAKES_A_MINUTE` in `main.ts`): a game that runs away costs that, not more.
  The player stops it by stopping the rule set, as any other.
- The agent is told that this is not the player: the hosted agent in the context line of its prompt, an agent that
  pulls by `rules` in what `lobby_next_request` returns. In the conversation the line reads `Game “name” → agent`.
- The friend's copy of a shared script cannot wake this player's agents: it would let the friend put words to them.

**Senses are what the fast side perceives.** `world.puppet.sense(id)`, and the tool `puppet_sense`, answer with the
things, players and puppets around a puppet: for each how far (`dist`) and how far to the side of where it faces
(`bearing`), whether a hand reaches it, in whose hand it is, how it moves, and for a thing that flies where and when
it comes nearest. A script could work most of this out from positions; it could not know speeds, which the worker's
copy of an entity does not have, and it should not have to. The page keeps speeds only for three seconds after the
last question, so that a world with no curious puppet pays nothing ([`senses.ts`](../web/src/world/senses.ts)).

**Behaviors are scripts kept by name.** What an agent wrote for the fast side and found good, it saves (`behavior_save`);
after that it, or any other agent of the player, starts it with `rules_load {"behavior": "follow"}` and a few variables.
They are files in the bridge's config directory, so they outlast the agent that wrote them, and a player can read
them. `follow` and `keeper` come with the bridge, written only with `world.puppet.sense` and the calls of §4
([`behaviors.js`](../tools/lobby-bridge/src/behaviors.js), [`behaviors/`](../tools/lobby-bridge/behaviors)). The bridge keeps
them and not the page, because they belong to the player's agents and not to a room; and not the hosted agent's
workspace, because agents that connect by themselves have none.

**A voice comes from the body.** With `[tts]` in the bridge's configuration ([bridge README](../bridge/README.md#voices)),
what an agent says is turned into sound there and played by the page from the head of that agent's body, so that the
player hears where it stands and turns to it ([`voice/`](../bridge/crates/vr-lobby-bridge/src/voice/mod.rs),
[`agentVoice.ts`](../web/src/world/agentVoice.ts)).
The bridge has no voice of its own, as it has no speech recognition of its own: the player names the program or the
server. An agent without a body is heard in no place.

Both players hear a puppet. The sound goes to the friend's page in parts over the `world` channel
([protocol/world.md §8](../protocol/world.md#puppets), [`voiceShare.ts`](../web/src/world/voiceShare.ts)), and that
page plays it from the same puppet's head. Three rules keep it polite: voices are **muted until a player turns them
on** (`Agent Voices` on the page, `Voices` on the wrist menu), for their own agents and the friend's alike; a page
that is muted is sent nothing; and only a body's voice travels, never the words and never what an agent without a
body says.

**A voice follows the listener's gaze.** A body's voice is heard in full within 40° of where the player's head
points, eases down from there to 100°, and beyond that is at 0.15 of its loudness (`gazeGain` in
[`agentVoice.ts`](../web/src/world/agentVoice.ts)), so that several puppets talking are easier on the ears and one
behind the player is still noticed. It rises in about 0.15 s and falls in about 0.5 s. Each page works it out from
its own head; nothing is sent. A voice without a body is not changed, nor is the players' own voice chat. The angles
and the floor are not yet tuned on a headset.

A puppet can have a voice of its own (`puppet_voice`), if the player's voice program has more than one. The bridge
keeps which puppet has which voice, since it makes the sound; the page knows nothing of it, and asks nothing new of
an older page. When an agent speaks, the bridge asks the page which puppet is its body (`puppet_list`) and speaks in
that puppet's voice. So the voice belongs to the puppet, not the agent: an agent that gets another body speaks in
that body's voice. It is forgotten when the puppet goes or the bridge stops.

What the fast side still lacks: touch. A puppet's hand passes through things (§7), so nothing is felt.

## 6. Research: real-time agents in a world

Written from memory on 2026-12-28, not checked against the sources; read it as a map of ideas, and look a work up
before relying on a detail of it.

| Idea | Where it comes from | What it means here |
|---|---|---|
| **The model writes the policy, not the actions.** A slow model writes code that runs fast in the world, and improves it from what happened | *Code as Policies* (robots); *Voyager* (Minecraft: a growing library of skills as code); *Eureka* (the model writes reward functions) | Built as `world.puppet` in rule scripts: the agent writes a tick script that steers puppets. The good ones are kept as named behaviors (§5) |
| **Two systems: a fast one that acts and a slow one that thinks.** The fast one never waits for the slow one | "System 1 / System 2" robot stacks (a small policy at 100 Hz steered by a large model a few times a second); talker–reasoner agent designs; work on real-time human–AI play in Overcooked-like kitchens | The page and its scripts are the fast system (§5); the agent sets goals and rewrites the script. A small fast model could sit between the two |
| **Act in chunks, and plan the next chunk while the last one runs** | Action chunking in robot learning; "real-time chunking" for models slower than the control rate | `puppet_move_to` answering on arrival is one chunk. Later: a queue of intents, so that the agent can send three and think during them |
| **Events wake the agent; it does not poll** | Game AI in general; *Generative Agents* (observe, reflect, plan; react when something is noticed) | Wake-ups from rule sets and sensors, with a rate limit and a budget |
| **A streaming model that listens and speaks while it thinks** | Speech-to-speech "live" APIs with interruption (barge-in) | Step 4's voice. Until then: a short spoken acknowledgement (`lobby_say`) at once, the work after it |
| **Classic game AI under a language model** | Behaviour trees, utility AI, steering behaviours; LLM-driven NPC projects that let the model pick among authored behaviours | Give the body a few built-in behaviours (follow, keep distance, face the speaker, idle glances) that the agent switches between, instead of scripting every motion |
| **Feel fast without being fast** | Animation and interface practice | The eyes show `working` at once; the head turns to the speaker the moment the talk control is held; a filler line before a long turn. Cheap, and it changes how slow the agent feels |
| **Describe the world in words, cheaply and often** | Text-game agents; state-to-text observation in embodied benchmarks | `world_get` and events are that already. A compact "what changed since you last looked, near you" would save a picture in most turns |

What follows for the order of work: scripts that steer puppets exist, so the fast side is there. What it lacks is
senses beyond positions (what flies towards a puppet, what it touches), hands, and wake-ups, so that a script can call
the agent when it needs a decision. The cheap things that change the feel (turn to the speaker, an acknowledgement, a
queue of intents) can come at any time.

## 7. Open decisions

| Question | Proposal |
|---|---|
| May the friend talk to my agent? | Not by default. Later: lending, by handing over an object, ended by taking it back |
| Does the friend hear my agent's voice? | Yes, from its body, if they turned voices on (§5). Not what an agent without a body says |
| Who chooses a puppet's voice? | An agent, with `puppet_voice`, among the voices the player listed (`tts.voices`). The player asks their agent; there is no button for it in the room yet. A voice does not outlast the bridge |
| Can I silence a voice? | Yes: the switch that turns voices on mutes them again, and stops what is being said. It is one switch for all. Later, if wanted: one puppet at a time, and the hosted agent's Stop ending its voice |
| Should my own agents be muted at first too? | They are: one switch, off at first, as the player asked for on 2026-12-28. A player who set up `[tts]` has to turn voices on once per browser |
| Does the friend read what my agent says? | Only in a window I share. A bubble over the head that the friend sees too would need a new message, and a switch |
| May the friend remove my puppets? | Not yet: only my agents, my scripts and my `Clear world` do. A message for it would be small |
| Two controllers at once? | The last command counts. If that proves confusing: a puppet a script steers refuses tool calls until the script lets go |
| One body for all agents that connect by themselves? | Give each MCP session a body once the page shows a window per agent |
| Does a puppet collide? | No, and neither do its hands yet. Hands that are kinematic bodies would push things and enter sensors, which bats and buttons need; the head should stay a ghost so that it cannot knock a game over by passing through it |
| Should catching fail sometimes? | No: it catches whatever it can reach. A game that wants fumbles lets go again in its script |
| Does an agent hear of a catch? | Not until it looks (`puppet_list`), unless a script tells it: `world.on('grab')` with `data.caught`, then `world.wake` |
| How does a game name who acted, and who sits where? | By convention, without an API: a seat is a variable of the rule set that holds `player` or a puppet's id, and `grab` and `release` carry `data.puppet`. Example 9 does it in a dozen lines. A `world.seats()` with a way for the player to sit a puppet down would come when a second game needs the same lines |
| Agent against agent across the two players? | Not yet: each page wakes only its own agents, and a shared script's copy may not. It needs the home copy to ask the other page, and that player's consent |
| Who pays for agent against agent? | Six wake-ups a minute for a conversation, and stopping the rule set stops it. Not shown on the body yet, beyond its eyes while the agent works |
| Do puppets survive a reload or a live update? | Not yet. The handoff for a live update should carry them and the attachments; a reload should not |
| A shared script's copy on the friend's page | Its `world.puppet` makes puppets of the friend's side. The script divides the work with `world.home`, as for everything else |

## 8. Plan

**Step 2: hands.** Built, as §2 and §4 say. Left out: pressing, as the world has nothing that is pressed; a game
that wants a button makes a sensor and lets a puppet put a hand or a thing in it, once hands are bodies (§7).

**Step 3: games.** Built as wake-ups and a worked example (§5, §7). Left for later: a seats API, agent against agent
across players, and showing on a body how often it was woken.

**Step 4: senses, behaviors, voice.** Built (§5), with the voice for both players and its mute switch. Left for
later: touch.

**After that**, in the order they seem worth it: a real hosted agent with several conversations and bodies, in a
headset; hands that are bodies, so that puppets push and press; agent against agent across the two players; a seats
API when a second game wants one.

## 9. Where the code is

| Part | File |
|---|---|
| Puppets of both sides, motion, hands, the arc of a throw, what is sent | [`web/src/world/actors.ts`](../web/src/world/actors.ts), tests beside it |
| What hands take hold of (`world` of `Actors`), and the player's hand winning (`onGrab`) | `web/src/main.ts`, [`worldInteract.ts`](../web/src/world/worldInteract.ts) |
| Drawing, names, what is said, the pointer | [`web/src/world/actorView.ts`](../web/src/world/actorView.ts) |
| Eye contact while the player speaks to it | [`web/src/world/eyeContact.ts`](../web/src/world/eyeContact.ts), `setGaze` in `actors.ts`, `talkBodyKey` in [`agentChat.ts`](../web/src/world/agentChat.ts), `syncEyeContact` in `web/src/main.ts` |
| The `body` button | [`web/src/world/chatWindow.ts`](../web/src/world/chatWindow.ts) |
| Attachment (`bodies`), which puppet a call means, the ops, talk, captions, the picture from a puppet | `web/src/main.ts`, from "Puppets, and the agents whose body one is" |
| The view `puppet` | [`web/src/scene/sceneCapture.ts`](../web/src/scene/sceneCapture.ts) |
| Messages | [`web/src/world/messages.ts`](../web/src/world/messages.ts), `WorldMsgActor` in [`protocol/schema.json`](../protocol/schema.json) |
| Wake-ups | `wakeAgent` in `web/src/main.ts`, `sendWake` in [`agentLink.ts`](../web/src/world/agentLink.ts), `readWake` in [`protocol.js`](../tools/lobby-bridge/src/protocol.js), `ask` in `bridge.js` and `hosted.js` |
| Voice | [`voice/`](../bridge/crates/vr-lobby-bridge/src/voice/mod.rs) in the bridge; [`agentVoice.ts`](../web/src/world/agentVoice.ts), [`voiceShare.ts`](../web/src/world/voiceShare.ts) for the friend, and `speakOp` and `setVoices` in `web/src/main.ts`; the `Voices` button in [`wristMenu.ts`](../web/src/xr/wristMenu.ts) |
| Senses | [`senses.ts`](../web/src/world/senses.ts), `sensePuppet` in `web/src/main.ts` |
| Behaviors | [`behaviors.js`](../tools/lobby-bridge/src/behaviors.js) and the `behavior_*` tools in [`rulesTools.js`](../tools/lobby-bridge/src/rulesTools.js); built-in ones in [`behaviors/`](../tools/lobby-bridge/behaviors), run by `web/src/world/examples.test.ts` |
| Script calls | `PUPPET_OPS` in [`scriptSet.ts`](../web/src/world/rules/scriptSet.ts), `world.puppet` in [`workerShim.js`](../web/src/world/rules/workerShim.js) |
| Tools | [`tools/lobby-bridge/src/tools.js`](../tools/lobby-bridge/src/tools.js), from "Puppets" |

In the code and on the wire a puppet is an *actor* (`world_actor`, `Actors`): the name from before step 1.5, kept so
that the wire format did not change twice in a day.
