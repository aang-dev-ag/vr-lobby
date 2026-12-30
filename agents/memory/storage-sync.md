# Storage and sync

Design: [docs/STORAGE.md](../../docs/STORAGE.md). Built 2026-12-29.

- The player decided (2026-12-29): **text being typed is never synced**. Saved values only; copies are compared when
  the two join, and a real conflict is picked by a player, never by a clock. So no text CRDT.
- Old `localStorage` keys and databases are copied, not moved. Remove them only after the player says so.
- A live update mounts the new build synchronously, so anything it needs from disk is awaited at the top of
  `main.ts` (`bootKept`), before `mountApp`; `adoptOldSettings` takes what the old build wrote in between.
- Headless Chromium refuses `storage.persist()`, so the notice appears there (emulator result, not the headset).
