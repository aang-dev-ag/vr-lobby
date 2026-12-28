# Embodied agents — design

*Started 2026-12-28. Step 1 is built; the rest is a plan.*

A player's AI agent can have a **body** in the room: a head and a tapering body that both players see. It moves, turns
its head to what it attends to, sees from its own eyes, and is spoken to like a person in the room: point at it, hold
the talk button, speak. It is an additional actor. It does not take the second player's place, and there can be
several.

It builds on what exists: the agent world ([AGENT-WORLD.md](AGENT-WORLD.md)), the bridge and its tools
([tools/lobby-bridge/README.md](../tools/lobby-bridge/README.md)), and the hosted agent with a window per conversation
([ACP-AGENT-UI.md](ACP-AGENT-UI.md)).

## Status

| Step | What | State |
|---|---|---|
| 1 | A body per conversation, seen by both players; move, look, see from its eyes; say things over its head; point at it to talk to it | Built 2026-12-28 in `web/` and the bridge. Checked in unit tests and once in headless Chromium against the real bridge with an MCP client (flat page, one player). **Not** checked: in a headset, with two players, with a hosted (ACP) agent's several conversations, or after a live update |
| 2 | Hands: grab, carry, throw, press; events say which actor did it | Planned |
| 3 | Seats in rule sets, turn wake-ups, one saved game playable by agents, agent against agent with a cap | Planned |
| 4 | Reflexes for real-time play; a spoken voice | Planned |

Not in `frame/`, on purpose ([AGENTS.md](../AGENTS.md)): the native client drops the two new messages as unknown types.

## 1. Principles

- **An actor belongs to a player's page, not to the session.** It rides on its owner's connection, as that player's
  entities do. The two-peer rule of the lobby and of the world protocol stays as it is, and so do `nid` ranges and
  ownership.
- **The player decides who has a body.** The agent cannot give itself one. `self_get` tells it whether it has one, and
  the refusal of the other tools tells it how to ask.
- **Only its owner talks to it.** The friend sees it, and sees what it attends to. Lending an agent is a later
  decision (§7).
- **It looks like a machine.** Nobody should take it for a player; the other player's agents are tinted differently
  from one's own.
- **What it attends to is visible.** Its head turns to what it looks at; its eyes light up for a moment when it takes a
  picture from them, on both sides. A player's `player`, `overview` and `top` pictures are still not shown to the
  friend, as before.
- **Private things stay private.** What it says appears over its head for its owner only. The friend reads it only if
  the owner shares the conversation's window, as before. Shared screens are blank in its pictures, as in every picture.

## 2. What a body is

A body is **not an entity**. An entity is shared state that either side may change, and the store has rules for
changes that cross. A body is changed by one side only, so it needs none of that, and keeping it out of the store keeps
the store's convergence untouched.

| Field | |
|---|---|
| `id` | Unique among its side's: the key of the conversation's window (`c1`, …), or `main` for the one window a page has without several conversations |
| `name` | Shown over its head: the conversation's title, or the agent's name |
| `pos` | Its eyes, in the room frame. Height is kept between 0.3 and 2.5 m |
| `rot` | Where it looks: -Z of this rotation |
| `state` | `idle`, `working` (its agent is in a turn), `asking` (it waits for its player's answer), `looking` (it takes a picture now) |

At most **8** a side. Wire format: `world_actor` and `world_actor_gone` on the `world` channel,
[protocol/world.md §8](../protocol/world.md#agents-with-a-body). The owner sends the whole body on every change, at most
ten times a second while it moves; the other side eases what it shows towards what it last heard.

A body has **no collider** in step 1: it passes through things and things through it. Step 2 gives it hands that do
touch.

## 3. For the player

- **In VR:** each conversation window has a `body` button in its bar. Pressing it puts a body where the window stands,
  facing the player, and puts the window away. Pressing the body with the pointer makes it the one that is talked to and
  brings its window back beside it; the window's button, now lit, takes the body away again.
- **On the page:** `Give it a body` in the agent's drawer does the same for the conversation that is talked to, a step
  in front of the player.
- **Talking:** hold the talk control while the pointer is on a body, and what is said goes to that conversation.
  Otherwise it goes where it went before.
- **Hearing:** what the agent says with `lobby_say`, and the answer of a turn, appear over its head for 8 seconds.
  In VR that replaces the caption in front of the player.
- A body goes when its conversation is closed, when the agent is turned off, and when the page is reloaded.

## 4. For the agent

| Tool | Does |
|---|---|
| `self_get` | `{ body }`: name, `pos`, `rot`, `state`; `null` without a body |
| `self_move_to` | Glides to `pos` at `speed` (0.1–3 m/s, default 1), turned the way it goes. Answers on arrival, after 12 s on the way (`arrived: false`, `eta_s`), or when sent elsewhere meanwhile |
| `self_look_at` | Turns the head to exactly one of `at` (a point), `entity` (an id), `player` (`mine` or `friend`) |
| `lobby_screenshot` with `view: "self"` | The room from its eyes. Its own body is left out; its eyes light up |
| `world_get` | `players.agents` lists every body, of both players, with `peer_id` |

Which body a call means: the bridge adds `convo`, the key of the hosted agent's open conversation, to these ops
([page protocol](../tools/lobby-bridge/src/protocol.js)). Agents that connect over MCP by themselves have no
conversations of their own, so they share the body of the page's one window. That is a known simplification: two such
agents would move the same body.

## 5. The latency problem

A turn of an agent takes seconds. A ball in the air takes half of one. Three layers, each built on the one before:

1. **Intents (step 1 and 2).** The agent says what it wants (`move to`, `look at`, later `grab`, `throw at`), and the
   page carries it out over time and answers when it is done. Enough for looking around, building while watched, and
   games played in turns.
2. **Wake-ups (step 3).** A rule set tells a conversation "your turn" or "the ball entered your half", which becomes a
   prompt. The agent no longer has to poll, and two agents can play each other without a player prompting them.
3. **Reflexes (step 4).** The agent writes a small script for its own body that runs every tick in the rule sandbox
   that exists ([AGENT-WORLD.md §8](AGENT-WORLD.md)), with its body's senses and actions as the API. The agent thinks
   about strategy between turns and rewrites the script; the script does the catching. See §6 for where this comes
   from.

## 6. Research: real-time agents in a world

Written from memory on 2026-12-28, not checked against the sources; read it as a map of ideas, and look a work up
before relying on a detail of it.

| Idea | Where it comes from | What it means here |
|---|---|---|
| **The model writes the policy, not the actions.** A slow model writes code that runs fast in the world, and improves it from what happened | *Code as Policies* (robots); *Voyager* (Minecraft: a growing library of skills as code); *Eureka* (the model writes reward functions) | Reflexes: the agent writes a tick script for its body and keeps the good ones as named skills. We have the sandbox already |
| **Two systems: a fast one that acts and a slow one that thinks.** The fast one never waits for the slow one | "System 1 / System 2" robot stacks (a small policy at 100 Hz steered by a large model a few times a second); talker–reasoner agent designs; work on real-time human–AI play in Overcooked-like kitchens | The page is the fast system: intents carried out over time, later reflexes. The agent only sets goals. A small fast model could sit between the two |
| **Act in chunks, and plan the next chunk while the last one runs** | Action chunking in robot learning; "real-time chunking" for models slower than the control rate | `self_move_to` answering on arrival is one chunk. Later: a queue of intents, so that the agent can send three and think during them |
| **Events wake the agent; it does not poll** | Game AI in general; *Generative Agents* (observe, reflect, plan; react when something is noticed) | Wake-ups from rule sets and sensors, with a rate limit and a budget |
| **A streaming model that listens and speaks while it thinks** | Speech-to-speech "live" APIs with interruption (barge-in) | Step 4's voice. Until then: a short spoken acknowledgement (`lobby_say`) at once, the work after it |
| **Classic game AI under a language model** | Behaviour trees, utility AI, steering behaviours; LLM-driven NPC projects that let the model pick among authored behaviours | Give the body a few built-in behaviours (follow, keep distance, face the speaker, idle glances) that the agent switches between, instead of scripting every motion |
| **Feel fast without being fast** | Animation and interface practice | The eyes show `working` at once; the head turns to the speaker the moment the talk control is held; a filler line before a long turn. Cheap, and it changes how slow the agent feels |
| **Describe the world in words, cheaply and often** | Text-game agents; state-to-text observation in embodied benchmarks | `world_get` and events are that already. A compact "what changed since you last looked, near you" would save a picture in most turns |

What follows for the order of work: the cheap things that change the feel come first (turn to the speaker, an
acknowledgement, a queue of intents), then wake-ups, then reflexes, which are the largest piece and the one that makes
real-time games possible at all.

## 7. Open decisions

| Question | Proposal |
|---|---|
| May the friend talk to my agent? | Not by default. Later: lending, by handing over an object, ended by taking it back |
| Does the friend read what my agent says? | Only in a window I share. A bubble over the head that the friend sees too would need a new message, and a switch |
| One body for all agents that connect by themselves? | Give each MCP session a body once the page shows a window per agent |
| Does a body collide? | No in step 1. With hands (step 2) the hands do; the head stays a ghost so that it cannot knock a game over by walking through it |
| How does a game name an actor? | Step 3: a seat holds an actor, which is a player or a body; events carry `actor` beside `peer_id` |
| Who pays for agent against agent? | A cap on turns and on wake-ups per minute per body, shown on the body, and a stop on the wrist menu |
| Does a body survive a reload or a live update? | Not yet. The handoff for a live update should carry it; a reload should not |
| Where does a body stand when its window was never placed? | A step in front of the player, at their eye height |

## 8. Plan

**Step 2: hands.** Two hands per body, drawn and replicated with it. `self_grab` (an entity within reach, or it moves
there first), `self_release`, `self_throw` (at a point or an entity; the page solves the arc), `self_press`. They go
through the same claim and `grab`/`release` events as a player's hand, with the actor named in the event, so that rule
sets need no special case. Reach, carry speed and throw speed are limited like a player's.

**Step 3: games.** Rule scripts get seats: `world.seats()`, each held by a player or a body, and events that name the
actor. `world.wake(actor, text)` prompts a conversation, limited per minute. One saved game is rewritten for seats
and played by a player against a body, then by two bodies. The cap and the stop of §7.

**Step 4: reflexes and voice.** A tick script per body in the rule sandbox, with its senses (what is near, what flies
towards it) and the intents of step 2 as its API, loaded with `self_reflex`. Named skills kept in the agent's
workspace. A voice from where its head is, pluggable like speech recognition (`--tts-cmd`, `--tts-url`).

## 9. Where the code is

| Part | File |
|---|---|
| Bodies of both sides, motion, what is sent | [`web/src/world/actors.ts`](../web/src/world/actors.ts), tests beside it |
| Drawing, names, what is said, the pointer | [`web/src/world/actorView.ts`](../web/src/world/actorView.ts) |
| The `body` button | [`web/src/world/chatWindow.ts`](../web/src/world/chatWindow.ts) |
| Wiring: whose body a call means, talk, captions, the picture from its eyes | `web/src/main.ts`, from "Agents with a body in the room" |
| The view `self` | [`web/src/scene/sceneCapture.ts`](../web/src/scene/sceneCapture.ts) |
| Messages | [`web/src/world/messages.ts`](../web/src/world/messages.ts), `WorldMsgActor` in [`protocol/schema.json`](../protocol/schema.json) |
| Tools | [`tools/lobby-bridge/src/tools.js`](../tools/lobby-bridge/src/tools.js), from "The agent's own body" |
