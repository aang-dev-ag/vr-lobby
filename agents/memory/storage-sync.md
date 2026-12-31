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
- **Open fault, found 2026-12-31, not fixed: a thing moved by holding it is not saved.** A gizmo or a hand moves
  things with `setPose` (`moveHeld`), which announces no change, and `savePoses` writes down only dynamic bodies.
  A fixed part's new place is saved only when something else updates it later (`save` takes the whole entity). So
  after a reload a moved set comes back in pieces: the parts a rule set recolours where they were moved to, the
  rest where they were made; the set's placement (`replace` in `place/movables.ts`) can then move the saved ones a
  second time. A conflict's `skip` freezes a saved copy in the same way. Waiting for the owner's decision.

