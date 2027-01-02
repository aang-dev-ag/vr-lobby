# Plugins

[docs/PLUGINS.md](../../docs/PLUGINS.md) has what they are and why. What the code does not show:

- **`api.ts` is a promise** to files that are not in this repository. Version 1 only grows.
- **The lobby's own look goes into `LobbyScene.surroundings`**, not into the scene: sky, floor, lights, desk, boards. What is
  added to the scene instead shows in plugins' rooms too. Code that looks for the room's lights has to look below the
  scene's first level (`fireworks/glow.ts`).
- **The guard's key is `vrl-plugins-trying`**, not `vr-lobby.…`: the store takes keys with that prefix out of
  `localStorage` and into the database, which cannot be written while a plugin hangs the page.
- **A script's `URL` is not the page's** (`code.ts`): plugins written for a web address find their files with
  `new URL('./x', ctx.url)`, as the TV Room does, and a `blob:` address cannot be a base. So the script gets a `URL` of its
  own. A service worker that answers for the files was not taken: to do so it would have to control the whole page.
- The TV Room (`tv-room`, 2027-01-02) is the real plugin to try changes with. Its art and its game are not ours to publish:
  it stays out of this repository, and the owner has the zip. It is a whole project, with the plugin in `dist/`.
- **WebXR's controllers are not in `navigator.getGamepads()`**, so a game that reads that has no buttons in VR. `env.controllers`
  lends them (`scene/controllers.ts`, fetched with the plugins to keep it out of the entry chunk). A button given back while it is down stays
  away from the lobby until it is let go: else putting down a gamepad would start talking to the agent.
- The entry chunk is nearly at its budget (0.4 KiB left on 2027-01-02). `door.ts` is all of it that belongs there.
- `import * as THREE` in `plugins/` keeps all of three.js in the shared chunk (612 to 753 kB, 152 to 190 kB gzipped).
- After `pnpm build`, `node scripts/check-plugins.mjs` tries it all in two pages, in about a minute. Both roles share one browser there, so
  databases and caches are renamed for each role. Headset and two computers: not tried.
