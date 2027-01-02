# Plugins

[docs/PLUGINS.md](../../docs/PLUGINS.md) has what they are and why. What the code does not show:

- **`api.ts` is a promise** to files that are not in this repository. Version 1 only grows.
- **The lobby's own look goes into `LobbyScene.surroundings`**, not into the scene: sky, floor, lights, desk, boards. What is
  added to the scene instead shows in plugins' rooms too. Code that looks for the room's lights has to look below the
  scene's first level (`fireworks/glow.ts`).
- **The guard's key is `vrl-plugins-trying`**, not `vr-lobby.…`: the store takes keys with that prefix out of
  `localStorage` and into the database, which cannot be written while a plugin hangs the page.
- The entry chunk had about 0.1 KiB left when this was built (2027-01-01). `door.ts` is all of it that belongs there.
- `import * as THREE` in `plugins/` keeps all of three.js in the shared chunk (612 to 753 kB, 152 to 190 kB gzipped).
- After `pnpm build`, `node scripts/check-plugins.mjs` tries it all in two pages, in about a minute. Both roles share one browser there, so
  databases and caches are renamed for each role. Headset and two computers: not tried.
