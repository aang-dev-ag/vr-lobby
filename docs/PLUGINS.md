# Plugins — rooms added from a web address

> **Reference design idea.** This document is kept for reference. It describes a possible plugin
> system and a prototype built outside `main`; it is not a shipped feature of `main`.

**Status, 2027-01-01: prototype built in `web/`** (`web/src/plugins/`), typechecked, linted and unit-tested
(`plugins.test.ts`). One plugin, the TV Room, lives outside this repository (`tv-room-plugin/` in the
owner's scratch folder) and is loaded into the lobby by its URL. Not yet tried in a headset or between
two computers.

## What a plugin is

A plugin is **one JavaScript file at a URL** (an ES module, usually minified) plus whatever files sit
beside it. The page fetches it with a dynamic `import()` when its address is added, and again on later
visits (the list of addresses lives in this browser's `localStorage`, key `vr-lobby.plugins`).

A plugin may:

- **add a room** with its own 3D environment, lights and set of things its players can point at, and
- **put a portal to that room** in the room the players are in, and
- show **canvases as screens** in the room, shared with the friend through the page's existing screens
  channel, and
- exchange **small JSON messages** with the same plugin on the friend's page.

The plugin runs in the page, with the page's own three.js. It is trusted code of whoever added it: it is
sent to the friend's page too (the two pages tell each other their plugin lists, so a room one adds works
for both, like saved games and rule sets), and that page loads the same URL. **Add only plugin addresses
you trust.**

## Adding a plugin (players)

- **Flatscreen:** the **Plugins** button in the control dock.
- **VR (or searchable):** All settings ▸ **Room** ▸ **Plugins ▸ Open** (the wrist menu's *Settings* page
  opens this menu).
- In the **Plugins** window, press the address field, type or paste the plugin file's URL (dictation works
  as in every field: hold Talk and say it), press **Done**, then **Add plugin**.
- A plugin that loaded shows its name and its rooms. Each room has **Spawn portal** (puts the portal ring
  in the room the players are in now, at the room's `portalAt`, or the default `[2.6, 0, 0.8]`), and
  **Go now** (takes both players there directly). **Reload** fetches the file again (busted cache);
  **Remove** unloads it and updates the friend's list.
- A room made by a plugin is an ordinary room (`room_list`, `room_go`, the portal, the way back): its id
  is `roomIdOf(name)`, so **TV Room** is `tv-room`.
- When the players are in a plugin's room, the Lobby's backdrop, lights, game desk and boards of changes
  are hidden and the plugin's environment stands in their place. Everything else stays: avatars, voice,
  wrist menu, windows, world entities (which are per room), the way-back portal.

## Writing a plugin

The contract is typed in [`web/src/plugins/api.ts`](../web/src/plugins/api.ts): `PluginModule`,
`PluginContext`, `PluginRoomSpec`, `PluginEnvironment`, `PluginEnvironmentContext`, `PluginCanvasScreen`.

```js
// my-room.plugin.js — any single JavaScript file; assets beside it via ctx.url / env.asset()
export default {
  apiVersion: 1,
  id: 'my-room',                     // /^[a-z0-9][a-z0-9_-]{0,39}$/, unique among loaded plugins
  name: 'My Room',                   // shown in the Plugins window (at most 60 characters)
  description: 'One line under the name.',   // optional
  activate(ctx) {
    ctx.rooms.register({
      name: 'My Room',               // room id is roomIdOf(name) → 'my-room'
      description: 'Shown on its card in the Plugins window.',
      portalAt: [2.6, 0, 0.8],        // where a portal stands, and where the way back lands (default)
      color: '#7dd3fc',               // portal ring colour (default)
      environment: {
        async mount(env) {
          // env.root is a THREE.Group already in the scene, in room coordinates (+Y up, floor y = 0;
          // players' seats near x = ±0.62, z = 1.95 facing −Z; their eyes around y = 1.5).
          // env.THREE is the page's own three.js r188; nothing is bundled with the plugin.
          const texture = await env.loadTexture('./assets/poster.webp');
          const box = new env.THREE.Mesh(new env.THREE.BoxGeometry(1, 1, 1), new env.THREE.MeshStandardMaterial({ map: texture }));
          box.position.set(0, 1, 0);
          env.root.add(box);
          env.root.add(new env.THREE.HemisphereLight(0xffffff, 0x222222, 1));
          // env.asset('./assets/x.glb') → absolute URL; env.loadGLB(path) → THREE.Group
          // env.head() → { position, forward } of the local player, in room coordinates.
        },
        update(dtSec, timeMs) { /* once a frame while the players are here */ },
        unmount() { /* remove or dispose what mount created (the page also empties and detaches env.root) */ },
        // Optional: `interactable: { aim(source, origin, direction), press(source), release, clearAim, releaseAll }`
        // — the page's SceneInteractable (as in web/src/games/gameDesk.ts); set it in mount, then call
        // nothing else: the host picks it up from `environment.interactable`.
      },
    });
  },
};
```

### What `ctx` gives a plugin

| Member | Use |
|---|---|
| `ctx.plugin` (read-only) | This load's `{ id, name }`. |
| `ctx.url` | The URL the file was loaded from: resolve assets with `new URL('./assets/x', ctx.url)` or `env.asset('./x')`. |
| `ctx.THREE` | The page's three.js namespace (r188). Do not bundle another copy. |
| `ctx.rooms.register(spec)` | Declare a room (`PluginRoomSpec`); returns `{ id, name }`. Throws on a bad name, a name with no id, a missing `mount`, or a room another plugin has. |
| `ctx.rooms.current()` | The room the players are in now (`'lobby'` or a room id). |
| `ctx.rooms.go(roomId)` | Take both players to one of this plugin's rooms (same as `room_go`). |
| `ctx.rooms.spawnPortal(roomId, at?)` | Put the portal to one of its rooms in the current room. Returns `{ ok: true, id }` or `{ ok: false, reason }` (already there, already in that room, world not ready). Calls `say` so the player gets a caption. |
| `ctx.media.shareCanvas(screen)` | Show a canvas at a fixed spot in the room as a screen. Host and solo page only. Returns `{ key, changed(), remove() }` or `null`. Call `changed()` after each repaint; `remove()` when the picture ends. |
| `ctx.media.unshareCanvas(key)` | Remove a shared screen by key. |
| `ctx.net.connected()` | The friend's page is connected. |
| `ctx.net.self()` | `0` host, `1` guest. |
| `ctx.net.send(data)` | Send small JSON (≤ 16,000 characters) to the other page's copy; `false` if not connected or too big. |
| `ctx.net.onMessage(fn)` | Hear what the other page's copy sent: `fn(data, from)`. Returns an unsubscribe. |
| `ctx.storage.get/set/remove(key)` | This plugin's own `localStorage`, namespaced by plugin id. |
| `ctx.audio.context()` | The room's single `AudioContext` (resumed). |
| `ctx.log(...)` | Console line prefixed with `[plugin:<id>]`. |

### What the environment context gives `mount(env)`

| Member | Use |
|---|---|
| `env.THREE` | Same three.js namespace. |
| `env.root` | Host-managed `THREE.Group` in the scene in room coordinates while the room is active; removed and emptied on leaving. |
| `env.room` | `{ id, name }`. |
| `env.head()` | `{ position, forward }` of the local player in room coordinates (clones). |
| `env.asset(path)` | Absolute URL for a file beside the plugin's JS. |
| `env.loadTexture(path)` | `Promise<THREE.Texture>` (sRGB). |
| `env.loadGLB(path)` | `Promise<THREE.Group>` (the page's own GLTFLoader, fetched on demand). |

### Screens a plugin shares

`ctx.media.shareCanvas({ key, canvas, widthM, position, yaw?, pitch?, label?, fps? })` makes the canvas a
fixed `LocalScreen` in the page's existing screens pipeline:

- on the host's own page it is drawn directly from the canvas (crisp, no video);
- the friend sees it as a screen of the host's at the same place, through the existing `screens` message
  and `ScreenChannel` video track (`VirtualScreen`: `VideoTexture`, or `XRQuadLayer` when layers are
  available);
- `widthM` sets its width; height follows from the canvas aspect. `yaw: 0` faces `+Z` (towards the
  players, who look towards `-Z`).
- Plugin screens are not movable, not shown in the page's screen list, do not take pointer hits for
  clicking with a mouse, and are always shared while they exist (they are not stored in the player's
  screen preferences). The canvas must be repainted and `changed()` called for its picture to update; the
  stream captures at `fps` (default 30, max 60).
- A friend who is an older build sees plugin screens as ordinary screens (protocol v2) as long as that
  build is v2; input back to the host only works when that build knows `plugin_list` / `plugin_message`.

### Talking between the two pages

`plugin_message { plugin: id, data }` rides the reliable control DataChannel; `plugin_list` carries the
installed plugin URLs (at most 64 entries of at most 2000 characters) so both pages load the same plugins:

- When the control channel opens each page sends `peer_info`; the host treats that as its cue to send
  its list (and again whenever its own plugins change). A receiver installs (as `from: 'peer'`) any URL it
  does not have, loads it, and sends its list again if that added something the sender lacks.
- Removing a plugin here does not remove it on the friend's page; the next list they send no longer
  carries it and ours loads it again only if they still have it.
- A build without plugins drops both message types (`isControlMessage` returns false) and its page never
  sends them; the room stays in the lobby for it (the rooms guard stops guests whose page predates rooms
  from travelling at all).
- Messages are JSON, at most 16,000 characters each, sent at most as often as the plugin calls `send`
  (the plugin's job to keep rates low — e.g. send a pad mask only when it changed).

### Loading, errors and lifetimes

- `web/src/plugins/door.ts` is what `main.ts` holds (tiny, in the entry chunk): it fetches `host.ts` as
  the page starts and passes calls on. `host.ts` holds the installed list, loads plugins, swaps
  environments, mints portals and screens and carries messages. `window.ts` (the Plugins window) is
  fetched the first time it is opened.
- Load: `import(url)` → `parsePluginModule` (apiVersion must be 1; id, name, activate checked) →
  duplicate id check → `activate(ctx)`. A failure is shown on the plugin's card (`Could not load: …`) and
  in the console; other plugins and the room are unaffected.
- A plugin's `ctx.rooms.register` after a hot update or a reload re-registers room ids: each load is a
  fresh module and a fresh context. `reload` appends `?vrl=<n>` to bust the module cache; `ctx.url` stays
  the original address so relative assets still resolve.
- Leaving a plugin room calls `environment.unmount()`; removing/reloading the plugin does the same and
  removes its screens, rooms and message listeners, then `module.deactivate?.()`.
- A throw in `environment.update` is caught, logged and the room's update is disabled (a caption says
  so); a throw in `mount` leaves the Lobby's surroundings shown and a caption names the error.
- If the page is opened while its saved room is a plugin room, the environment is mounted as soon as
  the plugin from `localStorage` has loaded and registered the room.

## The TV Room, as the first plugin

Lives outside this repository (the owner's scratch folder `tv-room-plugin/`; built with
`bun build src/plugin.ts --minify --format=esm --target=browser --outfile=dist/tv-room.plugin.js`):

- `dist/tv-room.plugin.js` — one minified ES module (~19 KB): registers the room **TV Room** (`tv-room`,
  `portalAt: [2.6, 0, 0.7]`).
- `dist/assets/` beside it — `env/furniture.glb`, posters, `label.webp`, the VT323 font, the Snes9x
  WASM bundle, `roms/super-searls-bros-462a094c.sfc`.
- The environment builds the basement in room coordinates around the Lobby's seats (TV at
  `(0, 0.62, −0.442)`, cabinet behind it, couch on the right, recliners behind, fireplace on the left,
  posters on the back wall), lights it with a hemisphere, ceiling, lamp, fire and TV-glow light, and
  flickers the fire.
- Pointing (mouse click in flatscreen, ray + trigger in VR, through the plugin's `SceneInteractable`)
  at the TV screen when it is off, or at the console's red POWER button, turns the TV on; the grey button
  resets the game. The host page (or a solo player) loads Snes9x in WebAssembly, runs Super Searls Bros
  from the cartridge, paints 640×480 CRT canvas frames and publishes that canvas with
  `ctx.media.shareCanvas` (`key: 'tv'`, `widthM: 1.06`, `position: [0, 0.62, −0.442]`); the friend sees
  it as a shared screen. The keyboard (arrows, Z/X, A/S, Q/W, Enter, Shift, Space) and a standard gamepad
  drive the host's Player 1; the guest's pad mask is sent with `ctx.net.send({ kind: 'input', mask })`
  and drives Player 2; sound plays through `ctx.audio.context()` with an AudioWorklet speaker.
- Everything the TV Room's own site did for pairing (PeerJS, invite codes, TURN, the wall phone) is not
  needed: the two players are already together in the room, and the shared-screen pipeline already
  exists.
- Assets belong to Justin Searls / their respective licences: see `tv-room-room/ASSETS.md` in the
  scratch folder.

### Trying it locally

```sh
cd tv-room-plugin && bun run build && node serve.mjs        # http://localhost:8787/tv-room.plugin.js
# in the lobby page (web/): Plugins → paste http://localhost:8787/tv-room.plugin.js → Add plugin
#   → TV Room → Spawn portal → walk through it (or Go now) → click the TV / press POWER
```

`serve.mjs` sends `Access-Control-Allow-Origin: *`, which a cross-origin module import needs; any static
host (GitHub Pages, a CDN) works for a published plugin. `web/scripts/check-plugins.mjs` runs the whole
flow in two headless Chromium pages.

## Files

| Part | Where |
|---|---|
| Plugin-facing types (documented contract) | `web/src/plugins/api.ts` |
| Entry-chunk door, what `main.ts` holds | `web/src/plugins/door.ts` |
| Host: installed list, loading, environments, portals, screens, messages | `web/src/plugins/host.ts` |
| Pure helpers: URLs, module & room validation, ids | `web/src/plugins/model.ts` |
| Plugins window (UiWindow, Field, cards) | `web/src/plugins/window.ts` |
| Internal types (`PluginsPage`, `Plugins`, `PluginView`…) | `web/src/plugins/types.ts` |
| Tests | `web/src/plugins/model.test.ts`, `web/src/plugins/window.test.ts`; `web/scripts/check-plugins.mjs` (browser, two pages) |
| Room change notification the host listens to | `web/src/world/rooms/roomsCore.ts`, `roomsGo.ts` (`roomChanged`) |
| Hiding the Lobby's surroundings | `LobbyScene.setLobbyEnvironmentVisible`, `main.ts` `setLobbyExtras` |
| Fixed plugin screens | `screen/localScreens.ts` (`plugin`, `aspect`), `screen/localScreenControls.ts`, `screen/screenRoom.ts` (`fixed`) |
| Messages on the wire | `web/src/protocol/packets.ts` (`plugin_list`, `plugin_message`) |
| Settings entry | `web/src/settings/sections/room.ts` (`room.plugins`), `web/src/settings/registry.ts` |

## Limitations

- Plugin code runs in the page without a sandbox (same origin, same three.js). Only add addresses you
  trust; the friend's page auto-loads what yours lists, so the two trust each other as elsewhere in the
  lobby.
- At most 24 plugins, 64 plugin rooms, 16,000 characters per `plugin_message` (sent over the reliable
  control channel; large or fast streams belong in a shared canvas screen, not messages).
- One environment is active at a time (the room the players are in); there is no overlay of one on
  another. The Lobby's surroundings (sky, desk, boards) are hidden in plugin rooms; avatars, voice,
  wrist menu, windows, world entities and screens stay.
- There are no plugin-declared settings in the config menu, no plugin windows of their own (only the
  Plugins window and the world and screen APIs above), and no plugin-to-agent tools yet.
- The default portal seeder in the Lobby (a built-in ring to the TV Room) is not part of this change:
  the Plugins window's **Spawn portal** puts the portal in the room, kept like any other thing.
