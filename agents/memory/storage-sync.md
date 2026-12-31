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
