# Embodied agents and puppets — design

*Started 2026-12-28. Steps 1 to 5 are built.*

A **puppet** is a head, a tapering body and two hands in the room that both players see. It is moved by an agent
through tools, or by a script every tick; it picks things up, carries and throws them; and a picture can be taken from
its eyes. A puppet knows nothing of who moves it.

Every agent a player can talk to has a puppet that is its **body**, which the page makes when the agent's session
appears (§3a). It is spoken to like a person in the room (face it, hold the talk control, speak), what the agent says
appears over its head, and its eyes show what the agent is doing. Puppets are additional actors: none takes the second
player's place.

It builds on what exists: the agent world ([AGENT-WORLD.md](AGENT-WORLD.md)), the bridge and the room's tools
([minimal-bridge/README.md](../minimal-bridge/README.md)), and the hosted agent with a window per conversation
([ACP-AGENT-UI.md](ACP-AGENT-UI.md)).

## Status

| Step | What | State |
|---|---|---|
| 1 | A body per conversation, seen by both players; move, look, see from its eyes; say things over its head; point at it to talk to it | Built 2026-12-28 |
| 1.5 | Puppets apart from conversations: agents spawn and move any number of them, scripts steer them every tick, a conversation may be attached to one | Built 2026-12-28 |
| 2 | Hands: grab, carry, put down, throw, hold out, and catching what is thrown to it; `grab` and `release` events say which puppet did it. A collar in the colour of the player a puppet belongs to | Built 2026-12-28 |
| 3 | Wake-ups: a rule script prompts the agent whose body a puppet is, a few times a minute at most. A game with seats that a puppet can play, as a worked example. Agent against agent on one player's page | Built 2026-12-28 |
| 4 | Senses (`puppet_sense`): what is around a puppet, how it moves, what flies towards it. Behaviors: scripts kept by name, two built in. A voice: what an agent says is spoken from where its body is, by a program or server the player names | Built 2026-12-28 |
| 5 | Every agent is a puppet: a body for each agent session and each open conversation, made and taken away by the page; the talk button is for the puppet the player faces; the wrist list is the way back | Built 2026-12-28 |
| | Eye contact: while its player holds the talk control and speaks to it, an agent's body looks at that player's head, and turns back to what it did when they let go. The page does it; agents and scripts do nothing for it | Built 2026-12-28 |

Step 5 was checked with unit tests and with a script removed since (`web/scripts/check-agent-puppets.mjs`, which played the legacy bridge):
two connected pages in headless Chromium, each in an emulated headset (IWER), each with a stand-in for its bridge.
It showed a puppet per agent on both pages, the name following a rename, facing one of two puppets and the request
going to that agent, nobody faced, the friend's agent refused, the wrist list, the puppet tools meaning the caller's
own body, a voice coming from the body and going to the friend, a session leaving and coming back, a live update
that leaves every body where it was for both, the same with the friend on the build before, and both pages on the
build before updating themselves to this one in the room. No sound was listened to: the run shows which body a voice
is played from, not how it sounds.
**Nobody has seen it in a headset:** whether turning the head chooses the right puppet there, whether the cone is too
wide or too narrow, and whether the places for new bodies are good ones is untried.

How steps 1 to 3 were checked: unit tests in `web/` and the bridge; `web/scripts/check-rules-sandbox.mjs` after the
script API changed; and runs in headless Chromium (software rendering, flat page, one player) against the real bridge
with an MCP client, which spawned a puppet and took a picture from it, moved and turned its own body, and loaded a
script that steered two puppets by itself. For step 2: an agent's body took a box from the floor, carried it, put it
down at a point, took it again and threw it at a point 3.2 m away, where it first touched the floor about 0.1 m short;
and a script had two puppets throw a box to each other six times in 14 seconds, with nobody prompting. Catching: two
puppets 4.8 m apart, each told to catch the ball, threw it to each other by tool calls and caught it seven times out of
seven. Step 3: a whole game of noughts and crosses ([example 9](AGENT-WORLD-GUIDE.md#9-noughts-and-crosses-that-a-puppet-can-play))
in which one puppet was moved by tool calls and the other was an agent's body; the script woke that agent for each of
its turns, the wake arrived through `chat_next` marked with the rule set's name, and the moves it named were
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
how a friend's puppets look (their colour and their hands rest on unit tests of what is sent), in a headset, the `call here` button of a window in VR, pointing
at a body while talking, two players (what the friend sees rests on unit tests alone), a hosted (ACP) agent with
several conversations, and a live update.

Eye contact was checked on 2026-12-28 with unit tests (`eyeContact.test.ts`) and with two connected pages in headless
Chromium, both in VR through the IWER WebXR emulator, the bridge played by a stand-in: the body had been told by
`puppet_look_at` to look elsewhere; holding X on the left controller turned it to the talking player's head (97° off
before, under 1° while held), it followed the head to the other side of the room, and letting go left it turned exactly
as before; the friend's page showed the same turns. A press let go in the middle of the turn, and the body taken away
while the button was down, were tried too. **Not seen in a real headset**: how fast the turn feels, and whether the
eyes meet the player's, are untried.


## 1. Principles

- **A puppet belongs to a player's page, not to the session.** It rides on its owner's connection, as that player's
  entities do. The two-peer rule of the lobby and of the world protocol stays as it is.
- **Three things are kept apart.** The *puppet* (a thing in the room), its *controller* (a tool call, or a script;
  the last command counts), and the *attachment* of a conversation to a puppet, which makes it that agent's body.
- **Anyone on the page may move any of its puppets**, as any agent may change any entity. Agents and scripts make and
  remove puppets freely.
- **The page attaches, to every agent.** Each agent the player can talk to gets a body from the page that owns it,
  without asking and without doing anything (§3a). An agent cannot make a puppet its body, nor take its body away.
  `puppet_list` tells it which one is its own.
- **Both players talk to a body**: its owner, and the friend, whose words the owner's page passes on (nothing to allow,
  but on the old bridge for a persona). The agent is told which of the two spoke, by name, and whose it is.
- **It looks like a machine.** Nobody should take a puppet for a player. A body is full size and light; a puppet that
  is nobody's body is smaller, and grey unless it was spawned with a `color` ("#rrggbb", since 2026-12-30: by a script's
  `world.puppet.spawn`, or by `puppet_spawn` under Minimal Bridge), a team's for example.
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
  not tied to a game or to the agent that made them. A body is the exception: it comes and goes with its agent's
  session, and one that was removed is not made again during that session unless the player asks for it.

## 2. What a puppet is

A puppet is **not an entity**. An entity is shared state that either side may change, and the store has rules for
changes that cross. A puppet is changed by one side only, so it needs none of that, and keeping it out of the store
keeps the store's convergence untouched.

| Field | |
|---|---|
| `id` | Unique among its side's: given by whoever made it, or `p1`, `p2`, … |
| `name` | Shown over its head. For a body: the agent's name (`agent_set_name`), or for the hosted agent the conversation's title |
| `pos` | Its eyes, in the room frame. Height is kept between 0.3 and 2.5 m |
| `rot` | Where it looks: -Z of this rotation |
| `state` | `idle`; for a body also `working` (its agent is in a turn) and `asking` (it waits for its player's answer); `looking` while a picture is taken from its eyes |
| `speaking`, `voice` | Told to agents and scripts, not sent as part of the puppet: whether it is speaking, and `silent`, `queued`, `speaking` or `paused` (§5, [`puppetSpeech.ts`](../web/src/world/puppets/puppetSpeech.ts)) |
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

- **Every agent has a puppet.** Each agent you can talk to stands in the room, with its name over its head. It
  appears when the agent joins and leaves when the agent has gone (§3a).
- **No puppet, no doing.** An agent joins with its first call of a room tool, and every call asks the page whether
  it has its body (`agent_body`). One whose body the player took away, or for which there is no room, is refused
  everything until it has one; `agent_set_name` alone goes through, as a thread names itself to get its own puppet
  back.
- **Talking:** face the puppet you mean and hold the talk control. It lights up, and the strip in view names it. With
  no puppet faced, what is said goes where it went before, and the strip says that. Pointing at a body with a
  controller while pressing also chooses it. Puppets that are nobody's body cannot be talked to.
- **In VR:** a body owns its conversation; how to open it is §3b.
- **On the page:** the list under **To** chooses, as before. `Call its puppet here` brings the body of the agent that
  is talked to a step in front of the player.
- **Eye contact:** for as long as the talk control is held (the A or X button, `V` or the button on the page, or
  listening started from the wrist menu), the body of the agent that the words go to turns its head to the player's
  head and follows it. When the control is let go it turns back to how it was, or to where it was told to look
  meanwhile. It happens at no other time, the body does not leave its place, and the friend sees it. An agent without
  a body does nothing, and neither does a body whose agent is not the one spoken to. It is laid over what agents and
  scripts tell the puppet (`setGaze` in `puppets.ts`): a look, a move or a script's `pose` during it is carried out
  underneath and none of it is lost; only the way the head is turned waits for the control to be let go. A body is
  one player's and only that player speaks to its agent, so two players never hold the control to the same body.
- **Hearing:** what the agent says with `chat_say`, and the answer of a turn, appear over its body's head for 8
  seconds. In VR that replaces the caption in front of the player.
- **Clearing:** `Clear world` takes away the puppets that are nobody's body. Bodies stay.
- Bodies go when the agent is turned off. They stay where they are through a live update of the page, and are made
  anew, at their first places, after a reload.

## 3b. A body owns its conversation

Asked for by the player on 2026-12-29: agent bodies are the main way to start something to interact with, each owns
its conversation panel, and one walks up to it and interacts with what is over it to see the history and, if wanted,
the agent's thoughts and logs. First an icon; the same day the player asked for it to be the body's gizmo, which also
carries it ([`agentGizmo.ts`](../web/src/agents/body/agentGizmo.ts), [`agentWindows.ts`](../web/src/agents/body/agentWindows.ts)).

- **The gizmo** ([UI-COMPONENTS](UI-COMPONENTS.md#moving-a-thing-and-its-settings-the-gizmo)) wears a talk sign and
  stands over a body within 1.8 m of the player's head on the floor plan, going beyond 2.2 m
  ([`bodyTouch.ts`](../web/src/agents/body/bodyTouch.ts)). One whose agent waits for an answer wears a `?` and stands at any
  distance. Further off, pointing at the body brings it.
- **Grip** on it carries the body, which goes on looking at the player; its place is kept as any body's is.
- **Trigger** on it, or the tip of an index finger or of a controller put into it, opens the agent's menu and makes
  that agent the one talked to: open or close the conversation, call it here, stop or resume the agent (for the hosted
  agent), its panel, a `Conversation` page
  (thoughts, log, sharing the window), a new agent, putting the puppet away.
- **Pointing at the body itself and pressing** opens its window over its head. It goes with the body and turns to each player
  (each page turns it to its own). Its gizmo takes it elsewhere, where it stays; closed there, it is back over the head,
  and closed there it is gone. While it hangs there, what the agent says and that it works is not drawn over the head too.
- **The window** is one agent's: its lines only. It stays where it is in the room when the body moves, and can be carried elsewhere by its handle.
  Its buttons: `Stop` and `Resume` in the title bar (for the hosted agent: `Stop` cancels the turn and holds queued
  prompts and wakes; `Resume` restarts if needed and continues where it left off or drains the held queue); `thoughts`
  and `log` show what the agent thought and did between the lines; `call here` calls the body
  over and leaves the window where it is; `panel` (hosted agent) opens the panel the agent wrote, toward the body.
- **Thoughts and logs** of the hosted agent come from the bridge for every open conversation (`acp.trace`,
  [agent-ui.md §7](../protocol/agent-ui.md)). With a bridge from before it, the page notes what it hears of the one in
  front. An agent that connected by itself does not say what it thinks; its log has the puppet ops it called and what
  it said. Thoughts and logs are never shown to the friend, also in a shared window.
- **The wrist menu** has `Call agent` (the one talked to comes over, with its window) and, with a hosted agent that
  keeps conversations, `New agent` (a new conversation, whose body comes to stand in front of the player). The
  `Conversation` and `Panel` buttons it had are gone.

Checked on 2026-12-29 in emulated headsets (`check-agent-puppets.mjs`, removed since:
the sign, touch to open and close its menu, grip to carry the body; a new agent and the trace rows once by hand with
a stand-in). **Not seen in a real headset**: the distances, the size of the sign, whether a fingertip finds it, and
where the window stands.

## 3a. Every agent is a puppet

Asked for by the player on 2026-12-28: *"instead of this whole thing where on my wrist I choose which agent I'm
speaking to, I want each entity that I can talk to to be represented as a puppet in the world. Whenever a new session
exists as a separate thing, that should be its own puppet. And I go and I talk to the puppet that I want."*

**Who gets one** ([`talkables`](../web/src/agents/body/agentBodies.ts)). Each agent session that connected to the bridge by
itself (`a1`, `a2`, …) and has named itself or used a tool, named as it named itself. One that only connected gets
none (since 2026-12-29, [§3c](#3c-one-puppet-for-each-task)): a program that has the lobby among its MCP servers
connects whether it has anything to do in the room or not. The hosted agent gets one for each of its **open** conversations,
because each of those is an agent process of its own with its own session (`hosted/` in the bridge, up to four),
named by the conversation's title; a conversation that is only listed, not open, is nobody to talk to and has none.
Where the hosted agent has no conversations to tell apart it gets one in all. A caller of the bridge's HTTP API
(`api`) is listed as an agent while it calls and gets none.

**Who makes it.** The page of the player whose agents they are, once a frame from the list the bridge sends
([`AgentBodies.sync`](../web/src/agents/body/agentBodies.ts), `syncBodies` in `main.ts`). An agent does nothing for it. It
is an ordinary puppet with `agent: true`, so the friend sees it through the messages there already were, and nothing
between the two pages changed.

**Where it stands** ([`freeSpot`](../web/src/agents/body/agentBodies.ts)). Beside its player, on the side away from the
friend's seat, at the height of the player's eyes and facing them: on an arc 1.1 m from the player's head at 60°, 90°,
120° and 35° from straight ahead, then the same at 1.7 m and 2.3 m. That keeps them out of the line to the screens,
and about 0.57 m apart. A place counts as free when no puppet of either player is within 0.45 m and no player within
0.6 m, on the floor plan. With twelve bodies every place is taken; the next would stand on the last one, which the cap
below prevents. Things in the room are not looked at: a puppet passes through them anyway.

**When the session ends.** The body waits 8 s (`BODY_GRACE_MS`) and then leaves, for both players. A session that is
back within that time finds its body where it left it. So does one that comes back under a new id with the same name,
which is what a reconnecting MCP client looks like. While the bridge itself is away for a moment nothing is known of
the sessions, so every body stays, and the 8 s start when it is back. An agent that ended without closing its session
is listed by the bridge until the stream it listened on has been closed for 20 s (`AGENT_LEFT`), or, if it never had
such a stream, for five more minutes, and keeps its body for as long. Turning the agents off takes all bodies away at
once.

## 3c. One puppet for each task

Asked for by the player on 2026-12-29: *"when I say a new task, you're to give me a puppet that is the thing that's
working on that task. And I should be able to see its conversation and its thread whenever I open it up."* What they
had instead: the agent they talk to starts each task in a session of its own, which connected to the bridge by
starting up and so stood there as "Agent 4", "working", doing nothing, while the agent they talk to renamed its own
puppet after the task.

- **No body for a session that only connected** (`Hub::appear`, `hub/tasks.rs`). It is listed from its first tool
  call on. It keeps its id and can still be named by another agent before that.
- **The task's session is its puppet.** It calls `agent_set_name` once with the task's name, and nothing else in the
  room but `agent_set_task`. The agent the player talks to keeps its own name.
- **`agent_set_task`** says how the task stands without speaking: `status` (`working`, `finished`), a `note` that
  becomes a line of that agent's conversation, and `thread`, where the task's own conversation is kept outside the
  lobby. The agent that started the task can say all of it for the task's session with `agent` (its id or its name),
  so the report arrives also when the task's session ends without a word. A line written by another starts with
  that agent's name.
- **What the player sees.** The puppet wears the task's name, and its eyes and the mark of its window follow
  `status`, whatever the session is waiting for: `working`, then `finished`, which it stays until the session ends.
  Opening it shows its lines: the thread it named, its notes, its report.
- **What is not there.** The bridge does not read the thread itself: it knows only what is said through
  `agent_set_task`. Showing what the task's agent wrote in its own program needs a way to read that program's threads,
  which is outside this repository.
- **Only the agents that lead speak unasked; a task speaks when spoken to.** The player, 2026-12-29: *"I would
  like it if an agent or a puppet would speak to me, but only if I speak to it. Aside from that, the orchestrator
  puppet should be the only one to talk to me. But if I single out one and talk to it, then that gives it
  permission to talk back to me."* The bridge holds to it (`hub/tasks.rs`), not the briefs:
  - **Who leads** is said by that agent itself, once, with `agent_set_lead`. A tool call and not a file, as a session
    has no id before it connects and a name in a file would be taken by whichever session wears it. While no
    agent leads, which is every setup with one agent or with the lobby's own, nothing below applies and all is as
    it was. The lead ends with that session, or with `{"on": false}`.
  - **More than one can lead (2026-12-29).** The owner's orchestrator is two: the lobby's assistant, which takes
    what the player says and passes it on, and the orchestrator's own session, which never asks what the player
    says and reports with `chat_say`. With one lead, whichever had it starved the other. So the leads are a set:
    every session that called `agent_set_lead`, and with them, while there is at least one, **the agent the bridge
    hosts**, which calls nothing (it has no such tool: it is what the player talks to by its nature, and already
    got what is said to nobody). One of them leaving leaves the others leading. A hosted agent alone does not
    turn the rule on, or every lobby with one would silence the other agents in it.
  - **`chat_say` of any other session is refused** (`not_allowed`, before the page is asked for anything) unless
    the player faced its puppet and spoke to it: that opens five minutes (`REPLY_FOR`), which start anew when the
    session takes what was said.
  - **What is said to nobody** goes to those that lead alone, also when a task asks first: to the hosted agent
    where there is one, as ever, and else to whichever lead asks with `chat_next`. It is addressed to
    none of them, so a lead that never asks holds nothing up.
  - **A task is told that it was spoken to with whatever it calls next**: a line is added to that tool's answer,
    upon which it calls `chat_next` once with `timeout_s: 0`. Nothing else reaches a session that does not
    wait: what an MCP server sends by itself is not shown to the model by the programs tried against.
  - **Never lost.** What a task has not taken after a minute (`HAND_OVER_AFTER`), and at once what is said to a
    task that is finished or whose session ends, goes where what is said to nobody goes: `chat_next` of
    a lead returns it with `"for_task": {"id", "name"}`, and the hosted agent gets it as a prompt whose note from
    the lobby names that agent and its id. The task may then no longer answer it. The line of the conversation
    stays the one it was, said to the task, and shows who took it.
  - **A lead that never asks** (it has not once called `chat_next`) is treated the same when the player
    faces its puppet and speaks: after the minute it goes to the hosted agent, or to a lead that has asked, with
    `for_task` naming the lead it was said to. Where no other lead takes requests it stays that lead's own, as
    with one lead. A lead that does ask keeps what is said to it however long it is busy.
  - What a rule set wakes a task with is not the player's: it opens nothing and stays that task's.

Tested in the bridge (`hub/tasks.rs`, `tests/node.rs`) and in the page's unit tests. **Not seen in a headset.**

**Whose body a tool call means.** The page's MCP server says who calls: `by`, the agent's id, beside `convo` for the hosted
agent (`callerArgs` in `web/src/agents/host/mcp/tools.ts`). The puppet tools without an `id`, the picture from a puppet's eyes
without a `puppet`, the words over the head and the place the voice comes from all go by it
([`bodyOfCaller`](../web/src/agents/body/agentBodies.ts)). With a bridge from before `by`, agents that connected by
themselves cannot be told apart: the only one is meant, or else the one the player last talked to.

**Whom the talk button addresses** ([`talkAim.ts`](../web/src/agents/talk/talkAim.ts)), settled at the moment of the press
and unchanged while it is held and after:

1. A body the controller's pointer is on, as before.
2. Else, in VR, the body the player **faces**: an agent's body within 7 m and within 25° of where the head points, or
   nearer than 0.35 m to the line of sight whatever the angle. Of several, the one most in the middle; of two within 6°
   of each other, one that is 0.25 m nearer wins. A head is turned less exactly than a hand points, and one's own
   bodies stand 30° apart, so the cone only has to say when nobody is meant.
3. If the faced body is the **friend's** agent: that one. The words are written down by the friend's bridge
   ([PERSONAS.md §5](PERSONAS.md#5-page-to-page)). Where the friend's page has no way to pass them on (an older
   lobby), nothing is recorded and the player is told. Sending it to the player's own last agent would be the one case
   where they could not know who heard them.
4. Else the agent that was talked to last, and the strip says `No puppet faced: Builder is listening…`.

**What the player sees.** The body that would be addressed is lit faintly while it is faced; while the control is
held it is lit brightly, and the strip in view names it; the chime at the start and end is the one there was. The
wrist menu's own talk button is pressed while looking at the wrist, so it mostly lands on rule 4, which the strip then
says.

**The list on the wrist is still there**, as the way back until facing has been tried in a headset. The wrist menu's
button reads `To: who you face`; pressing it goes over to the list (`List: any agent`, then each agent in turn), where
the talk button is for the listed agent whichever of their own is faced (the friend's agents are not in the list, so
facing one still counts), and after the last agent back to facing. The choice is kept
in the browser (`vr-lobby.talkPick`). On the page, outside VR, the list under **To** chooses as it always did.
To remove the list once facing has proved itself: take `TalkPick`, `nextTalkPick` and `readTalkPick` out of
`talkAim.ts` and their uses out of `main.ts` (`talkPick`, `TALK_PICK_KEY`, `cycleAiTarget`), and the `agent_target`
button with its `agentTarget` text out of `wristMenu.ts`.

**A voice always has a place.** What an agent says aloud comes from its body's head, for its player and for the
friend (§5). Since every agent has a body, that is every voice. One whose agent has no body at that moment (it joined
in this very frame, or the room is full of puppets) is played from where its body would stand, beside its player, and
a friend's voice whose puppet this page does not know from the friend's head: never from no place, which a player
hears inside their own head (`headOf` in `main.ts`). Asked for by the player on 2026-12-28: *"It needs to come from a
puppet body every time."* Such a voice without a body is not sent to the friend, as only a puppet's voice travels.

**Through a live update.** The page hands its bodies to the build that takes over, with their ids and places, and
does not tell the friend that they are gone: the new build puts them back under the same ids, so neither player sees
them move ([`snapshot` and `restore`](../web/src/agents/body/agentBodies.ts), `puppetsHanded` in `main.ts`). The friend's
puppets are handed over as well, as the friend tells of one only when it changes; and every page now tells of each
of its puppets again every 5 s ([protocol/world.md §8](../protocol/world.md#puppets)), so that a page that did
forget hears of them. Puppets that are nobody's body are still lost in an update, and the friend is told so. A page
that takes over from a build of before this (which left its puppets with the friend without a word) takes those back
by the ids `p1` to `p32` first; that line can go when no such build is left. Known gap of that one update: a page
that updates while the friend's is still of the old build does not see the friend's puppets until that page has
updated too.

**Limits.** Bodies count against the 32 puppets of a side like any other, and take at most 12 of them
(`MAX_BODIES`), so that agents and scripts keep room for theirs. An agent beyond that, or one that joins a room full
of puppets, has no body until there is room: it is still reached from the list, `puppet_list` tells it `yours: null`,
and the diagnostics name it (`actors.without`).

## 4. For the agent

| Tool | Does |
|---|---|
| `puppet_list` | `{ puppets, yours }`: this player's puppets, and the id of the caller's own body or `null` |
| `puppet_spawn` | Makes one: `pos`, and optionally `id`, `name`, `look_at`, `color` (Minimal Bridge only) |
| `puppet_move_to` | Glides one to `pos` at `speed` (0.1–3 m/s, default 1), turned the way it goes. Answers on arrival, after 12 s on the way (`arrived: false`, `eta_s`), or when sent elsewhere meanwhile |
| `puppet_look_at` | Turns a head to exactly one of `at` (a point), `entity` (an id), `player` (`mine` or `friend`) |
| `puppet_remove` | Takes one away, also an agent's body, which then stays away until the player's `body` button |
| `puppet_grab` | Takes a grabbable `entity` into a `hand`: goes to it if it is out of reach, holds the hand out, takes it. Answers when it has it, or says why not |
| `puppet_release` | Lets go where the hand is; with `at`, puts the thing down there, going there first |
| `puppet_throw` | Throws what a hand holds to come down at exactly one of `at`, `entity`, `player`. The page works out the arc; `speed` up to 10 m/s. `reaches: false` when that is not enough |
| `puppet_reach` | Holds a hand out to a point, with what it holds; `at: null` takes it back |
| `puppet_catch` | A standing order: which `entities`, or which `tag`, it catches by itself; `move: true` lets it go to where one comes down, at up to `speed`. `stop: true` ends it |
| `voice_set` | How loud the caller's own voice is (`volume`, 0 to 2), for both players, on top of what each has it at. Kept. Minimal Bridge only |
| `puppet_sense` | What it perceives within `radius`: things, players and puppets with `dist` and `bearing`, speeds, and where a flying thing comes nearest. Reads only |
| `picture_take` with `view: "puppet"` | The room from a puppet's eyes (`puppet`: its id). That puppet is left out; its eyes light up |
| `world_get` | `players.puppets` lists the puppets of both players, with `peer_id` |

Where a tool takes an `id` and none is given, it means the caller's own body. Which body that is: the page's MCP server adds
`by`, the caller's id, and for the hosted agent `convo`, the key of its open conversation, to these ops,
and the page knows which puppet is whose (§3a).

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

- Only a puppet that is an agent's body can be woken; the script names the puppet, not the agent.
- At most 6 a minute for one conversation (`WAKES_A_MINUTE` in `main.ts`): a game that runs away costs that, not more.
  The player stops it by stopping the rule set, as any other.
- The agent is told that no player wrote this: the hosted agent in the context line of its prompt, an agent that
  pulls by `rules` in what `chat_next` returns. It is told too who last acted in the set. In the conversation the line reads `Game “name” → agent`.
- The friend's copy of a shared script wakes the agents of the page it runs on, as a script at home does.

**Senses are what the fast side perceives.** `world.puppet.sense(id)`, and the tool `puppet_sense`, answer with the
things, players and puppets around a puppet: for each how far (`dist`) and how far to the side of where it faces
(`bearing`), whether a hand reaches it, in whose hand it is, how it moves, and for a thing that flies where and when
it comes nearest. A script could work most of this out from positions; it could not know speeds, which the worker's
copy of an entity does not have, and it should not have to. The page keeps speeds only for three seconds after the
last question, so that a world with no curious puppet pays nothing ([`senses.ts`](../web/src/world/puppets/senses.ts)).

**Behaviors are scripts kept by name.** What an agent wrote for the fast side and found good, it saves (`behavior_save`);
after that it, or any other agent of the player, starts it with `rules_load {"behavior": "follow"}` and a few variables.
They are kept in the browser's storage, so they outlast the agent that wrote them
([`behaviors.ts`](../web/src/agents/host/mcp/behaviors.ts)). `follow` and `keeper` come with the lobby, written only with `world.puppet.sense` and the calls of §4
([`builtInBehaviors.ts`](../web/src/agents/host/mcp/builtInBehaviors.ts)). They are not kept in the hosted agent's
workspace, because agents that connect by themselves have none.

**A voice comes from the body.** With a voice engine among the bridge's endpoints ([minimal-bridge/README.md](../minimal-bridge/README.md#voices-that-run-only-while-they-are-used)),
what an agent says is turned into sound by it and played by the page from the head of that agent's body, so that the
player hears where it stands and turns to it ([`ttsClient.ts`](../web/src/speech/ttsClient.ts),
[`agentVoice.ts`](../web/src/agents/voices/agentVoice.ts)).
The lobby has no voice of its own, as it has no speech recognition of its own: the player names the program or the
server. Every agent has a body since step 5, so every voice has a place; only one that went without a body (§3a,
limits) is heard in no place.

Both players hear a puppet. The sound goes to the friend's page in parts over the `world` channel
([protocol/world.md §8](../protocol/world.md#puppets), [`voiceShare.ts`](../web/src/agents/voices/voiceShare.ts)), and that
page plays it from the same puppet's head. Three rules keep it polite: voices are **muted until a player turns them
on** (`Agent Voices` on the page, `Voices` on the wrist menu), for their own agents and the friend's alike; a page
that is muted is sent nothing; and only a body's voice travels, never the words and never what an agent without a
body says.

**A voice follows the listener's gaze.** A body's voice is heard in full within 40° of where the player's head
points, eases down from there to 100°, and beyond that is at 0.15 of its loudness (`gazeGain` in
[`agentVoice.ts`](../web/src/agents/voices/agentVoice.ts)), so that several puppets talking are easier on the ears and one
behind the player is still noticed. It rises in about 0.15 s and falls in about 0.5 s. Each page works it out from
its own head; nothing is sent. A voice without a body is not changed, nor is the players' own voice chat. The angles
and the floor are not yet tuned on a headset.

**How loud a voice is, and that it never clips.** From the sound the voice engine made to the output
([`agentVoice.ts`](../web/src/agents/voices/agentVoice.ts)): the loudness this player set for the puppet (0 to 2) times the
one its agent set for itself (0 to 2, `voice_set`) times the gaze (0.15 to 1); then the fade under talk (0.25
to 1); then the place, heard with the head's shape (HRTF) where the headset allows it, at the recorded level
within 1.5 m and falling as 1.5 / distance beyond (half at 3 m). Nearer than 1.5 m it is not louder. All voices
then leave through one limiter ([`voiceLimiter.ts`](../web/src/audio/voiceLimiter.ts)): up to 0.7 of full scale a
voice passes as it is, above that its peaks are bent over and end at 0.98, so a voice made at full scale, both
volumes at 2, the near ear's gain or two voices at once cannot clip the output (before 2026-12-31 they could). A
voice at full scale loses about a decibel at its peaks. Players' voices and screen sound do not pass through it.
Not yet heard on a headset.

**Voices take turns, and give way to the players** ([`voiceFloor.ts`](../web/src/agents/voices/voiceFloor.ts)). Each page
keeps the queue of its own agents; a voice begins on both pages at the same moment, when the page it belongs to says so
([`voiceCue.ts`](../web/src/agents/voices/voiceCue.ts), since 2027-01-02), so a friend's agent may be heard over one's own.

- **A voice fades under the players' talk; it does not stop** (the owner, 2026-12-31: stopping at every word of
  theirs was too much). While either player talks, every agent's voice goes on and eases down to a quarter of its
  loudness in about a second, stays there for 0.9 s after the last sound of talk, and eases back in about 1.2 s. Talk
  counts once it has gone on for 0.35 s, so a cough or a breath moves nothing; what goes on for 30 s without a
  break is taken for music or a noisy room, and the voices come back until it has been quiet. All the numbers are
  `VOICE_FADE`. Each page decides from what it hears at that moment (its own microphone or held talk control, and the
  friend's voice as it arrives, from a peak of 0.03 until it is under 0.015), so both hear the same and nothing is
  sent for it. A sample from the Voices window is not lowered.
- **No agent begins an answer while either talks**, on both pages (`world_speaking`,
  [world.md §8](../protocol/world.md#puppets)): the talk control is held, or a microphone has heard them for 0.35 s,
  until they have been quiet for 1.2 s, and for a microphone's sound 8 s at most. This is all that is left of the
  rule that agents wait. An answer under way never waits: what an agent says within 4 s of its last sound
  (`ANSWER_GAP_MS`) is the same answer going on. It begins low if they are still talking.
- **Either player can pause an agent** with the button beside its puppet's name
  ([`voicePause.ts`](../web/src/agents/voices/voicePause.ts)). The button is there while the agent gives an answer (until 4 s
  after its last sound) and while it is held. Pressed, the voice fades out in 40 ms and stops; the button turns into
  an arrow, and pressed again the voice goes on from the same place. What the agent goes on to say meanwhile, and a
  new answer of its own, wait behind it (up to 96 sentences; the oldest is dropped after that). The page the puppet
  belongs to keeps whether it is held and tells the friend (`world_voice_pause`), so both see the same button; each
  page stops its own sound, so the two may be a fraction of a second apart in the sentence. It stays held, with the
  button showing, until a player lets it go, it is slapped, or the puppet leaves the room. A held agent does not
  keep those beside it waiting. A live update of the page keeps it: the held puppets and their sound are handed
  over (`aiAgent.voices`). It is pressed with a ray, with the mouse on the flat page, or by putting a fingertip or a
  controller's tip into it. Only an agent with a puppet has one. A friend on a build from before ignores the
  message: there the voice goes on, and that page still stops voices while either talks.
- **Scripts and agents are told whether a puppet is speaking** ([`puppetSpeech.ts`](../web/src/world/puppets/puppetSpeech.ts)):
  `speaking` and `voice` in `world.puppets()`, `world_get` and `puppet_list`, and the event `puppet_voice` on each
  change. `state` cannot say it: it follows the agent's turn, and an answer is spoken after the turn has ended, so a
  body reads `idle` while it speaks. A puppet is speaking from the moment what its agent said is taken to be spoken
  (`queued` until its first sound: the voice is being made, or it waits for its turn or for a player who talks),
  through the gaps between sentences and while the next is made, while a player holds it (`paused`), until 0.6 s
  (`SPEAKING_SETTLE_MS`) after its last sound with nothing more waiting. With voices muted on the page the sound is
  still made for the friend, and the puppet speaks for as long as each sound is (read from a WAV's header; 4 s for a
  sound that does not say); with no voice set up at all, for the time it takes to read what it said (15 characters a
  second, 1.5 to 8 s). A line that fails or is dropped ends it, a slap ends it at once, and one that has neither
  begun nor ended anything for two minutes (`SPEAKING_STALL_MS`: a sound in a page that was never touched) is taken
  to be done; time held by a player does not count. The page a puppet belongs to tells the friend
  (`world_voice_state`, again every 2 s while it lasts, forgotten after 7 s), and a page also counts a friend's
  puppet as speaking while it plays its sound, which is all it knows of a friend on a build from before. After a
  live update the page starts with what it holds (a paused puppet is `paused` again) and what the friend says again.
- **Agents within 3 m of each other speak one at a time**, the friend's included. One keeps its turn for 1.2 s after its
  last sound, so that the next sentence of its answer is not talked over. Further apart, they speak at once.
- A sample from the Voices window was asked for, and takes no turn.

The distance, the levels and the times are not yet tuned on a headset, and the button has not been pressed in one. A
microphone that picks up the agents from loudspeakers would make them lower themselves; the browser's echo
cancellation is relied on for that.

There is no `puppet_voice`: a voice is a persona's or the player's ([AGENT-LAYERS.md](AGENT-LAYERS.md)), and an agent
may choose its own with `voice_set` for as long as the page lasts
([`agentVoices.ts`](../web/src/persona/host/agentVoices.ts)). The legacy bridge, removed on 2026-12-30, gave a
puppet a voice of its own (`puppet_voice`).

**The player chose it too** (2026-12-29, with the legacy bridge; with the Minimal Bridge the window has no voices to
offer yet, see the end of this paragraph): the **Voices** window, opened with **Choose a
voice** on the wrist menu's Agent page or **Agent Voice…** on the web page
([`voices/`](../web/src/agents/voices/voicePicker.ts)). It lists the voices the player's own bridge offers by accent,
with **All / Female / Male** to narrow them, for the agent the talk control would be for (another can be chosen).
Pressing a voice plays a short sample from that agent's puppet, for the friend too if they listen; a second press on
**Keep** makes it the agent's voice. A press cuts off the sample before it. Accent and gender are read off the
voice's name, and for single voices looked up in a table that names its sources
([`knownVoices.json`](../web/src/agents/voices/knownVoices.json)); what neither says is shown as not marked, under
both Female and Male, never guessed. The page keeps the choice (by what the agent is still known by after a restart,
as its place is) and tells the bridge again after a reload or a restart of the bridge, so it outlasts both. It does
not outlast clearing the browser's site data, and it is per browser. What an agent chooses with `puppet_voice` is
taken over as the choice. Samples are not played, nor sent to the friend, while the player has voices muted, and the
window does not unmute them by itself. With
the Minimal Bridge, whose client gives the window no voices (`NO_VOICE_LINK` in `web/src/agents/host/adapter.ts`), it says that a voice is a persona's.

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
| **A streaming model that listens and speaks while it thinks** | Speech-to-speech "live" APIs with interruption (barge-in) | Step 4's voice. Until then: a short spoken acknowledgement (`chat_say`) at once, the work after it |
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
| May the friend talk to my agent? | Yes: the two players trust each other (decided 2026-12-30) |
| Does the friend hear my agent's voice? | Yes, from its body, if they turned voices on (§5). Not what an agent without a body says |
| Who chooses a puppet's voice? | The player, in the Voices window (wrist menu, Agent page), or an agent with `puppet_voice`, among the voices the player listed (`tts.voices`). The page keeps the choice and tells a restarted bridge again (§5) |
| Can I silence a voice? | Yes: the switch that turns voices on mutes them again, and stops what is being said. It is one switch for all. Later, if wanted: one puppet at a time, and the hosted agent's Stop ending its voice |
| Should my own agents be muted at first too? | They are: one switch, off at first, as the player asked for on 2026-12-28. A player who set up `[tts]` has to turn voices on once per browser |
| Does the friend read what my agent says? | In its conversation's window and its panel, shared until I switch that off. A bubble over the head that the friend sees too would need a new message |
| May the friend remove my puppets? | Not yet: only my agents, my scripts and my `Clear world` do. A message for it would be small |
| Two controllers at once? | The last command counts. If that proves confusing: a puppet a script steers refuses tool calls until the script lets go |
| One body for all agents that connect by themselves? | No longer: each session has its own (§3a). Each body has its own window (§3b) |
| Does every agent get a body, or only one the player gave one? | Every one, made by the page when the session appears: the player asked for that on 2026-12-28 |
| What happens to what is said while facing a task's puppet? | Decided by the player on 2026-12-29: the task itself answers, and only then may it speak; what it does not take goes to the agents that lead ([§3c](#3c-one-puppet-for-each-task)) |
| Are the hosted agent's conversations separate puppets? | The open ones are, since each is an agent process with its own session. One that is only listed is not |
| How is the agent chosen that the talk button addresses? | By the puppet the player faces at the press: 25° and 7 m, the one most in the middle (§3a). The pointer on a body still chooses first |
| And with no puppet faced? | The agent talked to last, named on the strip with `No puppet faced:` |
| And facing the friend's agent? | It hears, by way of the friend's page |
| What became of the wrist list? | Kept behind the same button as the way back (`To: who you face` / `List: …`), until facing was tried in a headset. Then it can go (§3a says how) |
| What if an agent reconnects? | Its body waits 8 s, also for a session of the same name under a new id |
| What past the cap? | At most 12 bodies of a side's 32 puppets; an agent beyond has none and is reached from the list |
| Can the player turn the puppets off? | Not apart from turning the agents off. A switch would be small if they crowd the room |
| Can a body be sent away, or put somewhere for good? | It can be called (`call here` on a window, `Call agent`, `Call its puppet here`) and an agent can move it; it is not remembered across a reload |
| Does a puppet collide? | No, and neither do its hands yet. Hands that are kinematic bodies would push things and enter sensors, which bats and buttons need; the head should stay a ghost so that it cannot knock a game over by passing through it |
| Should catching fail sometimes? | No: it catches whatever it can reach. A game that wants fumbles lets go again in its script |
| Does an agent hear of a catch? | Not until it looks (`puppet_list`), unless a script tells it: `world.on('grab')` with `data.caught`, then `world.wake` |
| How does a game name who acted, and who sits where? | By convention, without an API: a seat is a variable of the rule set that holds `player` or a puppet's id, and `grab` and `release` carry `data.puppet`. Example 9 does it in a dozen lines. A `world.seats()` with a way for the player to sit a puppet down would come when a second game needs the same lines |
| Agent against agent across the two players? | Not yet: each page wakes only its own agents, and a shared script's copy may not. It needs the home copy to ask the other page, and that player's consent |
| Who pays for agent against agent? | Six wake-ups a minute for a conversation, and stopping the rule set stops it. Not shown on the body yet, beyond its eyes while the agent works |
| Do puppets survive a reload or a live update? | Bodies survive a live update, with their ids and places, and the friend's puppets are remembered through it (§3a). After a reload or a restart of the bridge a body is back where it stood (2026-12-29, `bodyPlaces.ts`), and one that was taken away on purpose stays away until it is asked back (2026-12-31). Other puppets are still lost in an update or a reload |
| May a voice ever be heard in no place? | No: the player asked on 2026-12-28 that it always come from a body. A voice without one is played from where the body would stand |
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
| Puppets of both sides, motion, hands, the arc of a throw, what is sent | [`web/src/world/puppets/puppets.ts`](../web/src/world/puppets/puppets.ts), tests beside it |
| What hands take hold of (`world` of `Puppets`), and the player's hand winning (`onGrab`) | `web/src/main.ts`, [`worldInteract.ts`](../web/src/world/worldInteract.ts) |
| Drawing, names, what is said, the pointer | [`web/src/world/puppets/puppetView.ts`](../web/src/world/puppets/puppetView.ts) |
| Eye contact while the player speaks to it | [`web/src/agents/body/eyeContact.ts`](../web/src/agents/body/eyeContact.ts), `setGaze` in `puppets.ts`, `eyeContact.update` in the frame loop of `web/src/main.ts` |
| Gizmo, touch, windows and panel of a body (§3b) | [`agentWindows.ts`](../web/src/agents/body/agentWindows.ts), [`agentGizmo.ts`](../web/src/agents/body/agentGizmo.ts), [`bodyTouch.ts`](../web/src/agents/body/bodyTouch.ts), [`chatWindow.ts`](../web/src/agents/chat/chatWindow.ts) |
| Who gets a body, where it stands, which puppet is whose, which a call means | [`web/src/agents/body/agentBodies.ts`](../web/src/agents/body/agentBodies.ts), tests beside it |
| Whom the talk button addresses, and the wrist list as the way back | [`web/src/agents/talk/talkAim.ts`](../web/src/agents/talk/talkAim.ts), tests beside it |
| Wiring of both, the ops, captions, the picture from a puppet | `web/src/main.ts`, from "Puppets, and the agents whose body one is" |
| Push-to-talk and dictation: the press, the page's and wrist's texts, the strip in view | [`web/src/agents/talk/talkControl.ts`](../web/src/agents/talk/talkControl.ts), tests beside it |
| The view `puppet` | [`web/src/scene/sceneCapture.ts`](../web/src/scene/sceneCapture.ts) |
| Messages | `WorldMsgActor` in [`web/src/world/wire/messages.ts`](../web/src/world/wire/messages.ts) and [`protocol/world-messages.schema.json`](../protocol/world-messages.schema.json) |
| Wake-ups | `wakeAgent` in `web/src/main.ts`, `sendWake` in [`agentLink.ts`](../web/src/agents/agentLink.ts) and [`adapter.ts`](../web/src/agents/host/adapter.ts), [`wakeHub.ts`](../web/src/agents/host/wakeHub.ts) |
| Voice | [`speech/`](../web/src/speech/ttsClient.ts) in the page's bridge client; [`agentVoice.ts`](../web/src/agents/voices/agentVoice.ts), [`voiceShare.ts`](../web/src/agents/voices/voiceShare.ts) for the friend, and `speakOp` and `setVoices` in `web/src/main.ts`; the `Voices` button in [`wristMenu.ts`](../web/src/xr/wristMenu.ts) |
| Senses | [`senses.ts`](../web/src/world/puppets/senses.ts), `sensePuppet` in `web/src/main.ts` |
| Behaviors | [`behaviors.ts`](../web/src/agents/host/mcp/behaviors.ts) and the `behavior_*` tools in [`tools.ts`](../web/src/agents/host/mcp/tools.ts); built-in ones in [`builtInBehaviors.ts`](../web/src/agents/host/mcp/builtInBehaviors.ts), run by `web/src/world/examples.test.ts` |
| Script calls | `PUPPET_OPS` in [`scriptSet.ts`](../web/src/world/rules/scriptSet.ts), `world.puppet` in [`workerShim.js`](../web/src/world/rules/workerShim.js) |
| Tools | [`toolsPuppets.ts`](../web/src/agents/host/mcp/toolsPuppets.ts) |

On the wire a puppet is an *actor* (`world_actor`), the name from before step 1.5, which both players' pages understand.
So what is told of a puppet is a `WorldActor`, in the code too; the thing that has and moves them is `Puppets`.