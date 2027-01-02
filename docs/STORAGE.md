# What the lobby keeps, and what it shares

**Status, 2026-12-29: built in `web/`** and tried in headless Chromium with two pages. Not yet tried on a headset or
between two computers. §9 lists what is left.

## 1. Before

| Where | What |
|---|---|
| `localStorage` (`main.ts`) | display name, backdrop, comfort settings, screens, pinned panels, game shelf and its choices, game table, agent voices muted, forwarded mouse, talk pick, AI agent on, helper opt-in, helper address and **token**, friend log |
| `localStorage` (other modules) | personas, placements, saved games, body places, puppet voices, dictation history, changes seen and announced, agent **pairing token**, lobby link with its **private key** |
| IndexedDB `vr-lobby.minimal-bridge.v1` | chat, agent panels, behaviors, the games folder as last read, memories, wakes, pictures, approvals, sessions, prefs (which hold further bridges and their **tokens**) |
| IndexedDB `vr-lobby.assets`, `vr-lobby.pictures`, `vr-lobby-person` | models, textures and sounds; picture history; the person key |
| `sessionStorage` | the once-only reload after a live update (stays there) |
| **Not saved at all** | the room's objects and physics, and running rule sets: they survive a live update, not a reload |

`navigator.storage.persist()` is never called, so the browser may evict all of it. What the bridge keeps
(its `config.toml` and secrets) is on the bridge's computer and is not part of this.

## 2. One database

IndexedDB `vr-lobby`, version 1:

| Store | Key | Holds |
|---|---|---|
| `records` | `[kind, id]` | settings and things; `sync/<kind>/<id>` is what has been compared, with versions and removals |
| `log` | autoincrement, index `kind` | logs: appended and read in pages |
| `blobs` | chosen by the writer | large binary things |
| `secrets` | `[kind, id]` | tokens, private keys, the person key. Sync and export do not read it |
| `meta` | name | this browser's replica id, what has been copied from the old places |

The page's own settings and lists are read into memory before it starts (`bootKept`), so features read them
synchronously as before; writes go to disk behind them. Two tabs tell each other over a `BroadcastChannel`. The
stores that had their own database before (Minimal Bridge, assets, pictures, person key) live in the same one, as
kinds of their own. `sessionStorage` use stays. Where IndexedDB does not open within 5 s, the page runs on the old
`localStorage` and says so.

## 3. The interface (`web/src/store/`)

Features keep things through this and never talk to the browser's storage themselves.

```ts
const instances = defineKind<Instance>({
  name: 'instance',
  read: readInstance,     // validates whatever comes from disk; null drops it
  // secret: true         // kept apart, neither exported nor synced
});

const db = keptStore();                       // null where the browser gives no database
const c = await db.collection(instances);     // read into memory; db.opened(kind) for one opened before
c.get(id); c.all();                           // synchronous
c.put(id, value); c.patch(id, { name });
c.remove(id); c.removeWhere(filter);
c.subscribe((id) => {});                      // here, another tab, or a build taking this one's place
await db.stored();                            // the writes so far are on disk

const activity = db.log<Act>('activity', 5000);
await activity.append(entry);
await activity.page({ before, limit, filter });   // newest first
await activity.clear(filter);
```

`browserKeys` (`kept.ts`) is the same store with `localStorage`'s shape, for the older settings. `backup.ts`
exports and imports, `persist.ts` asks the browser to keep the data.

What the persona redesign needs, and its kind. `persona`, `instruction`, `launch`, `launch.secret` and the log
`activity` exist ([setup.ts](../web/src/agents/host/acp/setup.ts)); instances, memories, conversations and approvals
are kept as the `mb.*` kinds. The last three of them are never shared:

| Need | Kind | Shared |
|---|---|---|
| Personas | `persona` | yes, on |
| Instances | `instance` | never |
| Memories (one per note) | `memory` | never |
| Conversations | `conversation` + log `chat` | never |
| Permissions and approvals | `approval` | **never** |
| Your instructions for all agents; notes per agent program | `instruction`, id `all`, `program:<name>` | never |
| What a program is started with | `launch`, and `launch.secret` for what authenticates; id the program's name | never |
| Persona character and task | fields of `persona` | with the persona |
| Activity log | log `activity`, 5,000 | never |
| Bulk deletes | `removeWhere`, `log.clear` | |

The room manual is built into the page and not stored. A removed persona is written down as removed for the
comparison in §5, so a bulk delete does not come back from the friend's copy.

### Adding a kind

1. Declare it with `defineKind` (above), with a `read` that checks what comes off disk, and open it with
   `await db.collection(kind)`. The store and the export need no change. A kind is **local** until step 3.
2. Names taken: `instruction`, `launch`, `launch.secret`, `setting`, `secret`, `persona`, `placement`, `plugin` (no longer used), `pluginFiles`, `file-share`, `savedGame`, `ruleSet`, `room`, `sync`, `asset`, `picture`,
   `key`, and `mb.*`.
3. To sync it, add a `Source` in `web/src/sync/sources.ts`, its name in `SHARED_KINDS` (`store/sharing.ts`, where a
   new one must default to off) and a switch in the Storage drawer. An older page ignores a kind it does not know.

- `keptStore()` is null where the browser gives no database; use `createStore(memoryBackend())` there.
- **The `persona` record is shared whole.** Every field of it except `id`, `rev` and `deleted` goes to the friend,
  and a comparison writes it back through `readEntry`, which drops fields it does not know. Anything private about a
  persona (launch settings, permissions, memories) goes in a kind of its own, keyed by the persona's id.
- Personas are still read and written by `persona/store.ts`. After writing the collection directly, call
  its `reload()`.
- Values that authenticate (a key in an environment variable, say) go in a `secret: true` kind, which is neither
  exported nor synced. The rest of the launch settings goes in an ordinary kind that refers to them by name.

## 4. What syncs

| Thing | Sync | Default |
|---|---|---|
| Room objects (`room`) | world protocol as now, and compared on joining | on, switch in the Storage drawer |
| Placements (`placement`) | `sync`; the `placement` message as before | on, switch |
| Personas (`persona`) | `sync`; the `persona` `def` message for older pages | on, switch |
| Plugins (`pluginFiles`) | only when the player shares one | each has their own list; a shared one is offered to the friend, who is asked ([PLUGINS.md](PLUGINS.md)) |
| Everything else | none | |
| Approvals, permission modes, pairing, tokens, keys | **never**: no source for them exists | |

Only a kind with a `Source` in `web/src/sync/sources.ts` can be compared; the first three above are all there are. To
share a new kind, add a source and a switch that **starts off** (`store/sharing.ts`). Approvals stay bound to the
digest of what was approved, so a merge that changes a persona asks its owner again. A shared record can be edited
and removed by both players.

## 5. When the two copies are compared

**Text being typed is never synced.** An editor's content is its player's alone; only a saved value is stored and,
for a shared thing, sent. Nothing is merged letter by letter, and no text CRDT (Yjs, Automerge) is needed.

The stored copies are compared **when the two players join**. They can differ after time apart, or because of a
fault. While both are there, saved changes pass to the other as they are made, as objects and placements do now.

**Only joining can ask a player.** Once a kind has been compared, the two are together and the live room is what
counts. Each page writes down what it sees there on its own, half a second behind, so when something changes
several times a second (a rule set recolouring a screen) the two pages write down different values that did not
see each other. That is not two players disagreeing: the host's value stands, as in the live room, both pages
arrive at the same value and version, and nobody is asked. The same holds for the whole exchange after a live
update renewed one of the pages while the friend was there (`again` in its `hello`): they were not apart. A
conflict found at joining, and not yet picked, stays one. Before 2026-12-31 every such crossing was a conflict,
which froze that object's saved copy and asked again after every burst of changes.

Each field of a shared record carries a small version vector `{replica: counter}`, so the comparison tells which
of three cases it is:

| Case | What happens |
|---|---|
| Only one side changed it since both last agreed | That change is taken, without asking |
| Both changed different things | Both are taken, without asking |
| Both changed the same field, to different values | **A conflict.** Each keeps their own until one of the players picks "mine" or "theirs" (or "all mine", "all theirs"); the pick counts for both |

A thing that only one side has is added to the other. A thing that was removed stays removed, so a bulk delete
does not come back; making it again gives it a new id. This is a CRDT (a multi-value register with remove-wins):
both sides reach the same state in any order, and a conflict is kept until somebody resolves it, instead of a
clock deciding silently. It is our own code, a few KiB.

**Protocol.** The control message `sync`, chunked like `persona`, version 1
([protocol/README.md](../protocol/README.md#versioning)), described in [messages.ts](../web/src/sync/messages.ts). A page without it drops it, so the connection's version
stays 2, and it goes on getting `persona` `def` and `placement` from the newer side, which adapts.

## 6. The room's objects

Entities and physics are saved by **both** players and restored on load, and the assets they use are not evicted.
Positions of things that fall and fly are saved every 10 s. A thing that a hand or a gizmo carries says no change
either, so where it was put down is saved a second after nothing moves any more, for every part of a set alike
(before 2026-12-31 a carried set came back in pieces after a reload). While the two are together the host writes
those places down and the guest takes them from there, and a saved place never moves a thing in the live room.

**Rule sets** (games and scripts that are on) are kept by the page that runs them, one `ruleSet` record a set
(`web/src/world/rules/keptRules.ts`), written when a set comes, goes or stops and when the page is left. A page
that starts anew runs them again: a table goes on with its variables, a script starts from its source and is told
`resumed`, as after a live update. With the set are kept the ids of what its script made (`made`) and where what it
drives stood before it was first driven (`rest`): the script's spawns of things that are still there give those back
instead of failing, and driven parts start from their place of rest, not from where the swing happened to be when
the page went (`web/src/world/rules/resumed.ts`). One the player stopped comes back stopped. A script that had stopped with an
error is started **once** more, because the error may have been that of a slow moment; if it stops again it stays
stopped with its error, and no later reload starts it. They are not shared: the friend's page gets a shared script
from its home when the two meet, as before.

**Rooms** ([ROOMS.md](ROOMS.md)). The live world is one room at a time; the others are kept. The lobby's things are
kept under their ids as before, those of another room under `@<room>/<id>` in the same kind `room`, its physics under
`@<room>/~physics`, and its rule sets under the key `vr-lobby.rule-sets.v1@<room>`. Which room the page is in is the
setting `vr-lobby.room`, so a reload comes back to it. All rooms are compared with the friend's copy as in §5; only
what belongs to the room the two are in goes into the live world. A build from before there were rooms refuses the
`@` keys as ids and leaves them alone.

It is one room, stored twice. On joining, the world protocol starts from the host's as it does now; then the two
saved copies are compared as in §5, and what is added or picked goes into the live room with ordinary world
messages, so the world protocol needs no new version. With a friend whose page cannot compare, the host's room is
what is kept, and a guest saves nothing of it.

## 7. Persistence, export, migration

- `navigator.storage.persist()` at start. If refused, the page's button reads *Storage (not protected)*; the drawer
  behind it says what helps and has a button to ask again. No timed notice at start: it would redraw the page later,
  while the player is in VR.
- **Export** is one file: records, logs and blobs. **Not in it:** tokens (further bridges' tokens are taken out of
  their settings), the lobby link's key, and the person key, which the browser will not give out. After the site's
  data is cleared, an import brings back everything else; pairing is done again.
- **Import** *add* brings in what is missing and keeps what is here; *replace* restores the file as it is. Both
  reload the page. A thing removed here but not yet compared can come back with *add*.
- **Migration:** the old keys and databases are **copied** into `vr-lobby` and the copy is noted in `meta`. The old
  data is **left in place** and no longer written. It is removed only in a later release, after the player says so.

### What a reload gives back, and what it does not

A live update hands the next build what the page has only in memory (`AppHandoff` in `live/pageHandoff.ts`). A reload has
only what is stored, so each of those is either kept or deliberately not; `web/src/live/reloadKept.test.ts` has
the list and fails when a field is added without a decision.

| Thing | Over a reload |
|---|---|
| Rule sets, games and scripts that are on | kept (`ruleSet`) |
| Microphone switched off | kept (`vr-lobby.micMuted`) |
| Screens of the player's computer shown through the bridge; the hosted agent's panel and where it stood | kept for the tab (`sessionStorage`, `web/src/live/reloadKept.ts`): back after a reload, not in a browser opened another day, since putting a screen into the room is its owner's act |
| The conversations' windows: which are open, where the player put them, their size, what they show, kept private | kept in this browser (`vr-lobby.windows.chats`, `web/src/live/keptWindows.ts`), by the seat and what the agent is known by across a reload (`Talkable.home`), as its body's place is. One the player closed stays closed |
| The windows agents and games put up (`window_show`): their program as patched, where they stand, and the size one with HTML in it was pulled to | kept in this browser while they are open (`vr-lobby.windows.room`); what a program had counted or switched is not, it starts as written. One the player has carried somewhere stays there when its game or agent shows it again as before, naming the same thing or place: a script that starts over after a reload does. Once it is closed only that place is remembered, for when it is shown again (a game that stops and is started again) |
| Where the player moved the hosted agent's panel to | kept with the panel (`at` in `vr-lobby.shown`), written as it is put down |
| A window or screen shared with the browser's own picker | not kept: the browser asks its owner each time |
| The agent picked from the list to talk to | not kept: its id (`a1`, `a2`) belongs to the connection |
| Where the player stood, things in flight, sounds that were playing | not kept: a reload starts at the seat, with the room as saved |

## 8. Where the code is

`web/src/store/` (database, interface, migration, export, sharing), `web/src/sync/` (versions and removals,
sources, the exchange, the conflict window), `web/src/world/savedRoom.ts` (the room's objects).

## 9. Not done

- What a set spawned (`made`) is not kept, over a reload as over a live update: a game is cleared away by its tag.
- Saved rooms that together pass the 15 000-entity limit: the extra ones are left out with a console warning. Players
  are not asked which.
- No storage window inside VR; export, import and the switches are on the flat page. The conflict window is in VR.
- Removing the old `localStorage` keys and databases.
