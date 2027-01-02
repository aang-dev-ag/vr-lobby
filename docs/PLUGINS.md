# Plugins: places added from a web address

**Status, 2027-01-01: built in `web/`** from a design of that day, reviewed first ([what changed and why](#decided-and-why)).
Tried with unit tests and with two pages in headless Chromium ([`check-plugins.mjs`](../web/scripts/check-plugins.mjs)).
**Not yet tried:** in a headset, between two computers, and with the TV Room, the plugin the design was written for,
which is not in this repository.

## What a plugin is

One JavaScript file at a web address (an ES module), and whatever files lie beside it. It can

- add **rooms** with their own surroundings, lights and things to press, which are reached like every other room
  ([ROOMS.md](ROOMS.md)): through a portal, by `room_go`, or from the Plugins window;
- show **canvases as screens** there, which the friend sees as video;
- send **small messages** to its own copy on the friend's page;
- keep text in this browser, and play sound through the room's audio.

It runs in the page, without a sandbox, with everything the page can do, the bridge to the PC included. **Add and allow
only plugins you trust.**

## For players

- **Plugins** in the page's dock, or in VR: All settings, Room, Plugins.
- Put in the address (typed, pasted or dictated) and press **Add plugin**. GitHub's page about a file works too.
- Each of its rooms has **Put a portal here** and **Go now**. In such a room the lobby's sky, lights, game desk and boards
  are away. Everybody's heads, voices, windows, screens and the room's own things stay, and a portal leads back.
- **Your friend is asked** whether what you added runs on their computer, and you about what they added. Until the
  answer is yes, nothing of it is fetched or run. An update is asked about too; until then the file that was allowed goes on.
- Both run **the same file**. When the one at the address changes, nothing happens until either presses **Update**.
- **On, for you** switches one off on this computer alone. **Remove** takes it from both.
- A plugin that hangs the page while it starts is off on the next visit, and its card says so.
- A file on your own computer (`http://localhost…`) is for trying things out: it is read anew on each visit and at **Load
  again**, and your friend does not get it.

To try it: `plugins/moon-deck.js` at the lobby's own address (`https://<owner>.github.io/vr-lobby/plugins/moon-deck.js`).

## Writing one

The whole contract, with what each part does, is [`web/src/plugins/api.ts`](../web/src/plugins/api.ts). A complete example is
[`web/public/plugins/moon-deck.js`](../web/public/plugins/moon-deck.js). The smallest:

```js
export default {
  apiVersion: 1,
  id: 'my-room',
  name: 'My Room',
  activate(ctx) {
    ctx.rooms.register({
      name: 'My Room',
      environment: {
        async mount({ THREE, root, asset, loadTexture, loadGLB }) {
          root.add(new THREE.HemisphereLight(0xffffff, 0x222222, 1), await loadGLB('./assets/sofa.glb'));
        },
        update(dtSec, timeMs) {},
      },
    });
  },
};
```

- **Serve it** with `Access-Control-Allow-Origin: *`, as GitHub Pages and raw.githubusercontent.com do. Its content type does not matter.
- **One file.** It is run from a copy, so it cannot `import` a file beside it by a relative path: bundle it. Pictures,
  models and sounds are found with `env.asset('./x')` or `new URL('./x', ctx.url)`. Only the file itself is held to one version;
  those beside it are fetched as they are now, so give them new names when they change.
- **Use the page's three.js** (`ctx.THREE`), never a copy.
- **Both pages run it.** What both must see alike goes through `ctx.net`. `ctx.net.onPeer` says when the friend's copy is
  there, which is the time to tell it how things stand; on that page it may be off, or not allowed yet.
- **A canvas screen** is shown by the host's page alone (`shareCanvas` gives null on the guest's) and only while the
  players are in the plugin's room; ask again in `update`, as the example does. Call `changed()` after painting.
- **Be quick.** `update` is part of every frame of the headset, and the whole page is to take 1.5 ms of it. The Plugins
  window says so when a room takes more than 2 ms.
- `root` is emptied, and the geometry, materials and textures in it freed, when the players leave. Stop timers and sounds in
  `unmount` and `deactivate`.

Limits, against slow frames and a full storage: 24 plugins, 64 rooms of plugins, 4 screens at a time, 16,000 characters a
message, a file of 6 million characters.

## How it works

| Part | Where (`web/src/plugins/`) |
|---|---|
| The contract | `api.ts` |
| What `main.ts` holds; fetches the rest as the page starts | `door.ts`, `page.ts` |
| Keeps what runs in step with the list, asks the player, puts up rooms and portals | `host.ts` |
| What one plugin is given as `ctx` | `context.ts` |
| A room's surroundings in place of the lobby's (`LobbyScene.surroundings`) | `surroundings.ts` |
| Canvases as screens (`ui/canvasScreen.ts`), and as video to the friend | `screens.ts` |
| The list, a shared kind of what is kept ([STORAGE.md](STORAGE.md)) | `kept.ts`, `pluginSource` in `sync/sources.ts` |
| Addresses, and what a file and a room have to be | `model.ts` |
| Fetching, hashes, copies, running a file | `code.ts` |
| What hung the page | `guard.ts` |
| Between the two pages: the control message `plugin` ([protocol](../protocol/README.md)) | `messages.ts`, `exchange.ts` |
| The Plugins window | `view.ts`, `window.ts` |

**Which file runs.** The list has the address and the SHA-256 of the file as it was added or updated. A page takes the
file with that hash from its own copy (Cache API), else from the address, else from the friend's page. What a player allowed
is kept by address and hash in their own browser (`vr-lobby.plugins.allowed`) and is never shared.

**What goes wrong stays with the plugin.** One that cannot be fetched, is no plugin or throws in `activate` has the reason
on its card. A throw in `mount` leaves the lobby's surroundings up; one in `update` or in what can be pressed stops that part. A page that
is being updated in place waits until the players have left a plugin's room, since its state would be lost.

**Three.js whole.** A plugin may use any of it, so the page's three.js is no longer cut down to what the page uses: about
37 KiB more to download, once.

## Decided, and why

What is different from the design, which shared a list of addresses between the pages:

- **The same file for both, until somebody presses Update.** By address alone the two could run different versions, and
  whoever can change the file would change what runs in the lobby.
- **The friend's plugins ask first.** The owner's decision of 2027-01-01, and an exception to "open by default": a plugin reaches what
  the page reaches on the computer it runs on.
- **Removing removes it for both.** In the design the friend's page brought it back.
- **A way out of a plugin that hangs the page**, which would otherwise hang it on every visit.

## Not done

- Plugins' own windows, settings and tools for agents.
- Existing features as plugins (`IDEA-08` in [IDEAS.md](IDEAS.md)).
- A sandbox.
