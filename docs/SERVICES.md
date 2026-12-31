# Services

What a player's computers can do for the room, and what each player shares with the other: **All settings ▸
Setup**, where they are listed by kind under the bridge and the helper. Why it is built this way: [SHARED-RESOURCES-PLAN.md](SHARED-RESOURCES-PLAN.md). Under Minimal Bridge only.

## Words

| Word | Meaning |
|---|---|
| **Service** | One thing a computer can do for the room. Which computer or bridge runs it never shows |
| **Speech to text, Voices, Agents, Tools** | The kinds. Screens are not one: a screen is seen once its owner brings it into the room |
| **Agent**, **persona** | The agent thinks, with its owner's login. A persona is the character that runs on it |
| **Yours**, **Sam's** | Whose computer it runs on |
| **Share**, **Stop sharing** | Whether the other player can use it |
| **Your default** | What new personas start with, and for speech to text what your dictation goes through. Each player has their own |

## How it works

- Nothing is shared until its owner shares it. Only shared services are told to the other page.
- Sharing is the permission: the friend's persona starts on a shared agent, and borrows a shared voice or tool, with no
  question, also after the persona was edited. Taking the share back stops it.
- A tool has two further switches, both off: it runs without asking for the owner's requests, and for the friend's.
  An agent has the same two, which put it in its own `auto` mode where it has one: it decides routine things itself
  with its safety check and asks its owner about the rest. With the second, the friend can act on the owner's
  computer through it.
- A shared speech to text also writes down the friend's dictation, once the friend makes it their default. They need no
  bridge for that. Their recording is sent to the owner's page, which has its bridge write it down.
- The other player's services work only while their lobby is open.

The choices are kept in the browser (`vr-lobby.services`, [store.ts](../web/src/services/store.ts)). Speech to text is
told in a `services` message on the persona connection, which a build without it drops; it is the persona protocol's
`voice` / `heard` exchange with `stt:<id>` for a persona and no body.

## The friend's own instances

A persona on a shared agent can be run by either player, each their own instances. From **Personas**, the persona's
**Instances** tab, the friend adds one on the owner's computer, reads its conversation, talks to it, puts it away,
brings it back and deletes it. It needs no bridge of their own. Which instances are whose is kept by the owner's
browser (`vr-lobby.services.served`). The owner's page tells the other one its `yours` in the persona `state` message,
and `instance` / `chat` carry the rest ([guestControl.ts](../web/src/persona/guestControl.ts),
[guestInstances.ts](../web/src/minimalBridge/guestInstances.ts)). With an older page or the old bridge on the owner's
side, none of this is offered.

## Limits

- The friend reads the last 30 lines of a conversation, asked again every 1.5 seconds while its window shows.
- Permission prompts stay the owner's: the friend sees that it is waiting for them.
- Anything spoken in the room is cut at 1200 characters, a borrowed voice like every other. A friend on an older page, or borrowing
  from one, gets 600.
