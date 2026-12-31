# Sharing one player's speech and agents with the other

**Status (2026-12-31): partly built**, see [SERVICES.md](SERVICES.md) for what there is and the words used now.
Sharing goes over the persona connection, not a channel of its own as §4.4 proposed; screens are not a service.

The goal: what one player's computer already runs (a speech-to-text model, a voice model, an agent with its login), the
other player uses, without setting up or loading anything of their own.

## 1. The proposal in short

**The pages share, the bridges do not.** The owner's page offers *services* (write this down, say this, run this agent)
to the friend's page over the peer connection, and carries them out with its own bridge. The friend needs no bridge for
them. No key, URL, command or token leaves the owner's computer, and `minimal-bridge/` does not change.

```text
friend's page ── peer connection ── owner's page ── owner's bridge(s) ── STT, TTS, agent
   mic, ears,        "service"        grants, queue,      secrets,
   own UI            channel          agent sessions      processes
```

This grows what personas already do (`borrow`/`lend` and `voice`/`heard`, [PERSONAS.md](PERSONAS.md) §5) into one layer
that is not tied to personas.

## 2. What is shared today

| What | Today | Gap |
|---|---|---|
| Hearing the owner's agents | Works: the sound goes to the friend ([voiceShare.ts](../web/src/world/voiceShare.ts)) | none |
| Friend talks to the owner's persona | Works, also by voice: the owner's bridge writes it down ([voiceRelay.ts](../web/src/persona/voiceRelay.ts)) | only while facing that puppet |
| Friend's other dictation (own agents, text fields) | Needs the friend's own STT | **not shared** |
| Friend's own agents speaking | Need the friend's own TTS | **not shared**, except as below |
| A persona's voice from the other player | `borrow` / `lend` ([personas.ts](../web/src/minimalBridge/personas.ts)) | needs a bridge on both sides, a persona, the `lend` switch and an approval |
| Persona on the owner's agent | Works: it runs as the owner's instance, on their page | approval per persona version; see below |

For the agent, what is missing for the friend:

- **It does not stay allowed.** An approval is bound to the persona's digest, so every edit of its name, instructions or
  model asks the owner again.
- **It is not theirs to run.** From their own page the friend can ask for it to be started and can talk to it. A second
  instance, putting it away, its chat, state and history exist only in the owner's windows (which the friend can use
  when shown them).
- **The room treats it as the owner's** ("your owner" in every prompt), with no record of whom an instance serves.

Faults in the lending path as it is, seen in the code, to be fixed whatever is decided:

- A borrowed voice's text is cut at 600 characters without a word (`MAX_SPEAK_TEXT`); the owner's own is not.
- It is synthesized whole, not by sentence, and the sound goes back as one unpaced burst on the control channel
  (`lent`, [controller.ts](../web/src/persona/controller.ts)), ahead of everything else on it.
- The friend is sent all offers also when `lend` is off, so they can pick what will be refused.

## 3. Why not let the friend's page connect to the owner's bridge

Federation makes this look easy (add the other bridge as a remote, with its token). It does not work:

- A bridge has **one page**; a second one replaces the first (close 4409). The two players would throw each other off.
- A token grants **everything**: every program, endpoint and video source.
- The bridge forwards bytes and lines. The agent protocol, its permission questions and the approvals are in the page,
  so the friend's page would answer the agent's questions itself, and the owner could neither see nor stop it.
- Scoped tokens and several pages need much Rust in a bridge at 7,817 of its 7,850 lines, and against its purpose.
- It needs a route and a trusted certificate between the two homes; the peer connection already exists.

Forwarding raw bridge frames *through* the owner's page has the same fault for agents, so the shared interface is one of
meanings (audio in, text out), not of the bridge's frames. That also means the friend's page never learns whether the
owner uses Wyoming, an HTTP engine or a command, and the owner can change it without the friend noticing.

The one thing the proposal cannot do: serve the friend while the owner's page is closed. See §7.

## 4. Design

### 4.1 Offer, grant, use

- **Offer:** something the owner's page can do now: `stt`, `tts` (with its voices), `agent` (with its models and
  efforts). Ids and names only. Only what is granted or may be asked for is sent.
- **Grant:** the owner's standing yes, `(friend's person key, offer)`, kept in IndexedDB, lasting until taken back, with
  "this visit only" as the other button. One switch per offer under **Sharing**, and a question on first use. It
  replaces `lend` and, for agents, the approval per persona version.
- **Use:** the friend picks, per slot (dictation, voice, agent), *mine*, *theirs* or *off*. Sending microphone audio to
  the other computer is the friend's to switch on, once.

By the [trust rule](../AGENTS.md), speech needs no more than the owner's one switch: no quotas, no per-request prompts.
An agent has the login and can run things on the owner's computer, so two things stay explicit: granting it at all, and
**"may run commands without asking me"**, a separate switch of the same grant, off by default. With it off, the
permission question goes to the owner and the friend sees "waiting for <name>". With it on, the owner has in effect lent
the computer, the agent's stored login included.

### 4.2 Speech

- `stt.open` → audio chunks → `stt.partial`* → `stt.final` | `stt.error`. Push-to-talk only; an open microphone is never
  streamed to the other computer by itself.
- `tts.say { offer, voice, text }` → sound, one sentence at a time, in order → `tts.done`. `cancel` for both.
- On the friend's side both are just another backend behind `SpeechHost.listen` and `synthesize`, so talk control,
  dictation, fields and agent voices work unchanged.
- It must work **without a bridge**: the client lives outside `minimalBridge/` (lazy loaded, for the bundle budget).
- The owner's page runs them through the same hosts as its own speech, so on-demand engines start as usual. One queue
  per engine, the owner's and the friend's requests taken in turn.

### 4.3 Agents

The agent session stays on the owner's page (it holds the protocol, the permissions and the history). What changes is
that an instance records **whom it serves** (`for: <person key>`), and that person can run it from their own page:

| The friend can | How |
|---|---|
| Add, call, put away, bring back, stop a turn of **their** instances | `agent.instance.*`, checked against the grant |
| Speak and type to them | as `say` / `voice` today |
| See their chat, state, activity, questions | a mirror the owner's page sends, drawn by the friend's page with the same components |
| Choose persona, model, effort | within what the grant's offer lists |

The prompt names both: it runs on Karel's computer, it serves the friend, and who spoke each line (as today). Memory and
history go by instance and stay on the owner's computer, where the owner can read and delete them.

All instances share the agent's one workspace folder and session store today, so files made for one player are readable
by the other's agent. Acceptable under the trust rule; a folder per served person (`cwd_subpath`, which the bridge
already has) is worth doing to keep the two from overwriting each other.

### 4.4 Wire

A data channel of its own, `service`, so that audio never queues ahead of control messages or poses; binary frames for
sound, JSON for the rest, its own version number starting at 1, the same person-key proof as personas before anything
is read. A build without it ignores a channel with an unknown label
([webrtcPeer.ts](../web/src/net/webrtcPeer.ts)), and is offered nothing: the friend keeps today's behaviour. Persona
protocol and peer version stay. The data channel needs no relay-specific work: it uses the connection, TURN included.

## 5. Edge cases

| Case | What happens |
|---|---|
| Owner leaves, closes or reloads the page | Requests in flight fail with a reason; the friend's slot falls back to *mine* if set up, else says "Karel's voice is gone". On return the grant still holds and offers are sent again |
| Friend disconnects mid-request | The owner's page cancels the synthesis or recording. An agent turn goes on; its answer waits in the chat |
| Friend leaves for good with instances running | Put away, as now kept in history; nothing is deleted |
| Grant taken back | In-flight requests cancelled, their instances stopped and put away, the friend told |
| Owner's bridge or an engine is down | The offer is withdrawn, not left to fail on use |
| On-demand engine is cold | `busy: starting`, so the friend sees why the first answer is slow |
| Both talk at once | Speech queues in turns. The agent limits (8 instances, 20 waiting) are shared; a full room says so |
| Friend's instances take all 8 places | The owner can put any away. No separate cap |
| Friend spends the owner's model credits | Intended. The instance list shows whom each serves |
| Friend edits a persona that runs on the owner's agent | No new question with a standing grant: granting the agent means any persona of theirs on it. Running instances keep their version, as now |
| Friend's turn waits behind the owner's (or the reverse) | Command permission goes by who started the turn that asks, as `setTurnBy` does now |
| Permission question and the owner is away | It stays pending and the friend sees it; "stop" is theirs |
| Friend switches browser or headset | A new person key: granted again, and their instances are listed under the old one. Offer "this is the same friend" when the owner is asked |
| Owner switches browser | Grants, instances and history are in that browser; personas naming the old owner key need the agent picked again. A limit today too, not solved here |
| Owner's agent is on a second computer (bridge through a bridge) | Nothing extra: the owner's page already sees it as one of its own |
| Borrowing what was borrowed | Never offered onwards, so no loops |
| Both offer the same thing | Each keeps *mine* unless they choose otherwise |
| Long recording, slow link | Paced, with the existing 2 minute limit; partial results only for engines that stream |
| Owner's page hidden, or the headset is taken off | The relay must run on messages, not on frames (`voiceShare` sends per frame). Timers in a hidden tab slow down; to be tried |
| The owner's frame rate | Audio conversion for the friend runs in a worker ([performance gate](../AGENTS.md)) |
| Old build on either side | No `service` channel: nothing offered, personas work as before |
| Native clients (`frame/`, `communicator/`) | Ignore it; not ported |

## 6. Order of work

Each step ships alone.

1. **Fix the three faults** of §2.
2. **The layer:** `web/src/share/` (channel, hello, offers, grants, the Sharing switches), with **speech-to-text** as its
   first service. The biggest gain for the least.
3. **Text-to-speech** on it, by sentence; persona `borrow` moves onto it.
4. **Agent grant:** standing, per friend, with the commands switch; replaces the per-version question.
5. **The friend runs their instances:** `for`, `agent.instance.*`, the mirrored chat and state.

Test each with two pages, one of them with no bridge, and against the previous build.

## 7. Left for later, and to decide

- **Sharing while the owner is not in the room.** It needs something of the owner's that stays up and holds the grants.
  The cheapest is a headless "provider" page on the Mac, using the same code and no Rust; it must first be settled how
  it shares the bridge with the owner's own page, since a bridge takes one. Build only if this is really wanted.
- **MCP tools** as a fourth kind of offer: they are lent through personas already, and can move here later.

Decisions that change the work:

1. Is sharing only while both are in the room enough? (Assumed yes.)
2. May the friend's requests run commands unasked, if the owner switches that on for them? (Assumed yes, off by default.)
3. Should the friend's instances be private from the owner? (Assumed no: they are on the owner's computer, and the two
   trust each other.)
