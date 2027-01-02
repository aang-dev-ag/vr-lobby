# Plugins: places added from files

**Status, 2027-01-02: built in `web/`.** The first version, of the day before, ran a script from a web address; the owner
wanted local files that are shared with the friend ([what was decided and why](#decided-and-why)).
Tried with unit tests, with two pages in headless Chromium ([`check-plugins.mjs`](../web/scripts/check-plugins.mjs)), and with
the TV Room, a plugin made outside this repository (15 files, 8.4 MB, a game emulator among them), which runs
unchanged from its zip. **Not yet tried:** in a headset, and between two computers.

## What a plugin is

A JavaScript file (an ES module) on the player's computer, and whatever files lie beside and below it: a zip, a folder, or
the script alone. It can

- add **rooms** with their own surroundings, lights and things to press, which are reached like every other room
  ([ROOMS.md](ROOMS.md)): through a portal, by `room_go`, or from the Plugins window;
- show **canvases as screens** there, which the friend sees as video;
- be **played with the VR controllers**, whose sticks and buttons it can take from the lobby meanwhile;
- send **small messages** to its own copy on the friend's page;
- keep text in this browser, and play sound through the room's audio.

It runs in the page, without a sandbox, with everything the page can do, the bridge to the PC included. **Add and allow
only plugins you trust.**

## For players

- **Plugins** in the page's dock, or in VR: All settings, Room, Plugins.
- **Add a file…** takes a `.zip` or a single `.js`, **Add a folder…** a folder. The browser's window for it opens on the
  computer's screen, not in the headset. The files are copied into the browser: the originals can be moved or deleted.
- Each of its rooms has **Put a portal here** and **Go now**. In such a room the lobby's sky, lights, game desk and boards
  are away. Everybody's heads, voices, windows, screens and the room's own things stay, and a portal leads back.
- **Share with your friend** offers it. They are asked whether to download and run it, now or when they are next there, and
  get it from you directly. The card says what became of it.
- **A newer version** is added like the first and takes its place. Once a plugin was shared, by either of you, each newer
  version is offered to the other by itself. Until they say yes, the one they have goes on, and the card says that you
  have different ones.
- **On** switches one off, and **Remove** takes it away, on this computer alone.
- A plugin that hangs the page while it starts is off on the next visit, and its card says so.

To try it: save [`moon-deck.js`](../web/public/plugins/moon-deck.js) and add it.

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

- **Name the script `plugin.js` or `something.plugin.js`**, or have it be the only script at the top. In a zip or folder of a
  whole project that is how it is found; what lies beside and below it is the plugin, and the rest is left out. Files that
  start with a dot and `node_modules` are left out too.
- **One script.** It is run from a copy, so it cannot `import` a file beside it by a relative path: bundle it.
- **Other files** are found by their path from the script: `ctx.asset('./x')` or `env.asset('./x')`, or
  `new URL('./x', ctx.url).href` in the script itself. Each gives an address for `fetch`, `src` and the like. A `.gltf` finds its
  buffers and pictures; a style sheet does not find what it names by a relative path.
- **The `id` is what makes it the same plugin**: a file with the same id is a newer version of it.
- **Use the page's three.js** (`ctx.THREE`), never a copy.
- **Both pages run it.** What both must see alike goes through `ctx.net`. `ctx.net.onPeer` says when the friend's copy is
  there, which is the time to tell it how things stand; that page may not have it, have it off, or have another version.
- **A canvas screen** is shown by the host's page alone (`shareCanvas` gives null on the guest's) and only while the
  players are in the plugin's room; ask again in `update`, as the example does. Call `changed()` after painting.
- **VR controllers** are `env.controllers`: `navigator.getGamepads()` does not have them. `read('left')` gives the stick and
  buttons of this frame. What a room is played with it takes with `take(left, right)`, or the same push also walks, turns or
  talks; `take()` gives all back. Take them when the player picks something up and not for as long as they are in the room,
  say on a sign what the buttons do, and leave one trigger to point with. The wrist menu always works, and everything is
  given back when the players leave or the plugin throws. A plugin that older lobbies also run looks whether `env.controllers` is there.
- **Be quick.** `update` is part of every frame of the headset, and the whole page is to take 1.5 ms of it. The Plugins
  window says so when a room takes more than 2 ms.
- `root` is emptied, and the geometry, materials and textures in it freed, when the players leave. Stop timers and sounds in
  `unmount` and `deactivate`.

Limits, against slow frames and a full storage: 24 plugins, 64 rooms of plugins, 4 screens at a time, 16,000 characters a
message, 500 files and 500 MB for a plugin.

## How it works

| Part | Where (`web/src/plugins/`) |
|---|---|
| The contract | `api.ts` |
| What `main.ts` holds; fetches the rest as the page starts | `door.ts`, `page.ts` |
| Adds plugins, keeps what runs in step with the list, offers and takes them, puts up rooms and portals | `host.ts` |
| What one plugin is given as `ctx` | `context.ts` |
| A room's surroundings in place of the lobby's (`LobbyScene.surroundings`) | `surroundings.ts` |
| VR controllers that are lent to a room (`LobbyScene.controllers`) | `scene/controllers.ts` |
| Canvases as screens (`ui/canvasScreen.ts`), and as video to the friend | `screens.ts` |
| From a zip, a folder or a script to a plugin's files | `picker.ts`, `zip.ts`, `bundle.ts` |
| The list ([STORAGE.md](STORAGE.md)); the files themselves, by hash | `kept.ts`; `files/store.ts` |
| What a script and a room have to be | `model.ts` |
| A plugin's files as its script sees them, and running it | `code.ts` |
| What is used of the sharing of files ([protocol](../protocol/files.md)), which asks the friend and sends the files | `sharing.ts` |
| What hung the page | `guard.ts` |
| Between the two pages: the control message `plugin` ([protocol](../protocol/README.md)) | `messages.ts`, `exchange.ts` |
| The Plugins window | `view.ts`, `window.ts` |

**Where the files are.** In the browser's Cache API, each under its SHA-256, and the list says which belong to a plugin. They
are there without a network, and a file that two versions have is kept and sent once. A script sees `blob:` addresses; its own
`URL` is replaced by one that knows the plugin's files, since `new URL('./x', ctx.url)` is how scripts find what lies beside them.

**Whether both have the same** is told by the hash of all files, which each page says when a plugin starts. A page of
2027-01-01 does not say it, and its plugins from web addresses stay its own: the two no longer compare lists.

**What goes wrong stays with the plugin.** One whose files are gone, is no plugin or throws in `activate` has the reason
on its card. A throw in `mount` leaves the lobby's surroundings up; one in `update` or in what can be pressed stops that part. A page that
is being updated in place waits until the players have left a plugin's room, since its state would be lost.

**Three.js whole.** A plugin may use any of it, so the page's three.js is no longer cut down to what the page uses: about
37 KiB more to download, once.

## Decided, and why

- **Local files, and no web addresses.** The owner's decision of 2027-01-02: a plugin is a file, shared by pressing Share, and the
  friend is asked whether they want to download it. Nothing has to be put on a server.
- **Both are asked before anything of the other's runs.** Also the owner's decision, and an exception to "open by default": a plugin reaches
  what the page reaches on the computer it runs on. The yes to the download is the yes to running that version.
- **Newer versions of a shared plugin are offered by themselves**, so that the two stay in step without thinking of it.
- **Removing is each player's own.** What was downloaded is a copy of one's own, as with any file.
- **A way out of a plugin that hangs the page**, which would otherwise hang it on every visit.

## Not done

- Adding one from inside the headset, for which the bridge would have to read a folder of plugins.
- Plugins' own windows, settings and tools for agents.
- Existing features as plugins (`IDEA-08` in [IDEAS.md](IDEAS.md)).
- A sandbox.
