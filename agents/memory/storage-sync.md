# Storage and sync

Design: [docs/STORAGE.md](../../docs/STORAGE.md). Built 2026-12-29.

- The player decided (2026-12-29): **text being typed is never synced**. Saved values only; copies are compared when
  the two join, and a real conflict is picked by a player, never by a clock. So no text CRDT.
- Old `localStorage` keys and databases are copied, not moved. Remove them only after the player says so.
- A live update mounts the new build synchronously, so anything it needs from disk is awaited at the top of
  `main.ts` (`bootKept`), before `mountApp`; `adoptOldSettings` takes what the old build wrote in between.
- A reload has only what is stored; a live update also has the handoff. What is in `AppHandoff.state` must be kept
  or deliberately not: the list is in `web/src/live/reloadKept.test.ts` and docs/STORAGE.md §7. Write what must
  survive when it changes, or in `keepForReload` (`main.ts`): `beforeunload` disposes of things before `pagehide`
  runs, so a snapshot taken at `pagehide` alone is empty.
- Headless Chromium refuses `storage.persist()`, so the notice appears there (emulator result, not the headset).
- **A conflict can only come from joining** (2026-12-31, the owner approved after the friend kept being asked). Both
  pages save the live room and stamp it with their own counter, 500 ms behind, so anything that changes faster (a
  rule set recolouring a screen) gives two versions that did not see each other. Once a kind was compared, or after
  a live update with the friend there (`again` in `hello`, `together` in `keeping.ts`), the host's value stands
  (`stands` in `session.ts`, `Stands` in `ledger.ts`) and nobody is asked. Do not make a new source that can ask
  while the two are together. To reproduce the old fault: the test "asks nothing about changes that cross on the
  way" in `session.test.ts` fails without `stands`.
- **Reading a value must not change it** (2027-01-02). `quat` in `world/wire/parts.ts` divided every rotation by its length each time it was read, which can
  change the last digit: after a reload both pages had a "change" of their own to a turned part, and a player was asked to pick (`room/….rot`). The same
  holds for any other field that is tidied on reading.
- **A thing carried by a hand or a gizmo says no change** (2026-12-31). It moves with `setPose` (`moveHeld`), so
  `RoomKeeper.note` never hears of it. Until then only simulated bodies had their places written down, and a
  carried fixed part was saved where it stood before unless something updated it later (`save` takes the whole
  entity): after a reload a moved set came back in pieces, the parts a rule set recolours in the new place and the
  rest in the old. Now `savePoses` writes down every thing that stands elsewhere than its saved copy, a second
  after nothing moves any more (`update`), every 10 s, and as the page goes. Two rules keep that from doing harm:
  the guest writes down no places of its own while the copies are compared (`follows`), since two pages that each
  save what they see would send each other the last hair of difference for ever; and while the two are together a
  saved place never moves a thing in the live room (`together` in `Source.write`), since it is older than the hand
  that carries the thing. A set saved in pieces before this stays in pieces until it is put together by hand once.
- **What a reload must not do a second time** (2026-12-31, "the room does not come back as it was"). Four causes,
  none of them in what is stored about a thing's fields: (1) a script set started again after a reload, a live
  update or the move to the guest's world spawned its things, which were there, failed with `exists` and left the
  game in `error`; now such a spawn gives back the standing thing (`standing` in `rules/resumed.ts`, ids kept as
  `made` in the set's record). (2) The saved place of a driven part is a moment of its swing, which the restarted
  script took as its base; the place before the first drive is kept (`rest`) and put back before the script starts.
  (3) `room.watch` gave the players' placement again to everything spawned by this page, also what `restore`, the
  handoff and `rebuildWorld` put into a new world: a thing turned where it stands, or put back by an agent, turned
  or jumped with every reload. It now ignores what fills a world in the turn it is made, and remote spawns. (4) A
  fresh page wrote the default physics down as a change of its own, which stood against the host's at the first
  meeting, and while any conflict was open the host did not save that thing at all (`skip`); now default physics
  are not written down where none are kept, and only the guest leaves conflicted things unsaved (`differ`).
- **An entity with nothing but its id** (`world/shell.ts`) is never made, saved or handed on: `RoomKeeper.restore`
  drops stored ones, `save` repairs a live one from the full copy kept here or refuses it, the room source refuses
  to write one, the session buries ledger entries that are alive with no fields (and tells the friend), a thing
  filled by hand under such an entry gets a new `born` (`reborn`), and a spawn replaces one instead of failing.
  Counted in `roomHealth()`: `debug_get` view `room`, events `room.shell`.
- **Testing two pages in one browser** (`web/scripts/check-room-cycles.mjs`): tabs of one origin share IndexedDB
  and the store's BroadcastChannel (`vr-lobby.store`), so each adopts what the other writes unless both are made
  separate per role in an init script. Under `transport=local` a guest must dial again after the host reloads
  (`redial`, and the repeated `join` in `localSignaling.ts`). A friend's live view of a carried thing is the
  quantized pose (about a millimetre) until its next join; its kept copy has the host's exact numbers.
- **Windows over a reload** (2027-01-01, the player: "our assets don't remember where they were", the panels of
  personas "close or disappear or move"). Until then no window was written down: the conversations' windows were
  gone after a reload and after a live update alike (nothing of them is in `AppHandoff`), a `window_show` window
  was gone with its program, and the hosted agent's panel kept only where the player stood when it opened, so one
  carried elsewhere came back at its first place. Now `web/src/live/keptWindows.ts` keeps the first two in the
  browser's keys and the panel's `PanelPlace.at` goes with `vr-lobby.shown`. Both ways go through what is stored, so
  a live update needs nothing handed over. A new kind of window a player can move has to be written down the same
  way: `windowMovable`'s `moved` says when. A conversation's window is only marked closed by the player's own close
  (`ChatWindows.close`); one that goes because its conversation did (`remove(key, true)`) is back with it. Checked
  in unit tests only, not in a headset.
- **A window its game shows again** (2027-01-01, the player's "countdown to midnight" panels went back to their first
  spot after PR 51). Reproduced in headless Chromium with a script set that shows a ticking window: it came back in
  place when the script named no place, and went back when the script named `place`, and whenever the set stopped and
  started (an error with the restart after a reload, or off and on from the shelf), because a set that ends closes
  its windows and a closed one was forgotten. Now a window the player carried (`placed`) stays where it is when it is
  shown again with the same `on` and `place`, and of a closed one that place is remembered (`closed` in
  `vr-lobby.windows.room`). Naming another thing or place moves it. How the player's own panels were made was not
  seen: they were in their browser.
- **A driven part after the browser was closed** (2027-01-01). `rest` (where a thing stood before its script first
  moved it) was only written with the set's record at a change of the sets and as the page left. A reload starts the
  script over, which clears `rest` and notes it anew at the first move, and nothing wrote that down: a browser
  closed without `pagehide` (or a headset put to sleep) left the part saved in the middle of its swing with no
  `rest`, and the script took that for its base. `check-room-cycles.mjs` showed it ("the browser was closed and
  opened": the gate swings about another place). Now the first move of each thing calls the host's `onChange`, which
  keeps the sets.
- **A host reload asked which place of a moving part to keep** (2027-01-01). Seen in 2 of 3 runs of
  `check-room-cycles.mjs` ("the host reloads with the friend there": `rg-gate.pos`, `rg-flag.pos`). The host writes
  down where things are as its page goes, a driven part in the middle of its way. The guest, which `follows` and
  writes down no places, stopped following at `peerLeft` and a second later wrote down where the part had stopped on
  its own page: two changes that did not see each other, unless the host was back within that second. Now a page
  that followed leaves such places be (`RoomKeeper.parted`, `asLeft` in `world/savedRoom.ts`): what stood elsewhere
  than its saved copy when the host went is written down only once it is moved from there. A thing the guest then
  moves alone is still a real conflict with the host's last place, as two changes made apart are.
- **Removals that are forgotten** (2027-01-01). An entry remembers 16 removed lives of an id, chosen by sort order so that both
  copies choose alike. Until a page notices that the friend has gone it goes on writing: a game started over 34 times in
  that time pushed out the life the friend still had, whose old place then won. Removals made here are now kept up to 64, in
  the order of time, until the copies meet; only then are they cut to 16. Do not make the cut on meeting depend on the
  order of time: the two sides would never agree and answer each other for ever.
