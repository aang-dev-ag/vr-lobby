/**
 * The plugins of this lobby, running (docs/PLUGINS.md): keeps what runs in step with the list the two players share
 * (kept.ts), gives each plugin what it may use (context.ts), and puts up the surroundings of the room the players are
 * in. Fetched as the page starts (door.ts). A plugin that fails is a line on its card, and nothing else of the page.
 */
import type * as THREE from 'three';
import type { Session } from '../app/feature.ts';
import { pluginKind, type KeptPlugin } from './kept.ts';
import { memoryBackend } from '../store/db.ts';
import { isObject } from '../shared/json.ts';
import { browserKeys, type Keys } from '../store/kept.ts';
import { diskStore } from '../store/records.ts';
import { createStore, type Collection } from '../store/store.ts';
import type { SharedScreen } from '../net/screenChannel.ts';
import type { Line } from '../persona/paced.ts';
import { buildThings } from '../world/prototypes/build.ts';
import { portal } from '../world/prototypes/builders.ts';
import { portalTarget } from '../world/rooms/roomIds.ts';
import type { Rooms } from '../world/rooms/rooms.ts';
import { newBorn } from '../world/savedRoom.ts';
import type { WorldStore } from '../world/types.ts';
import type { PluginModule, SpawnedPortal } from './api.ts';
import { browserCopies, fetchCode, findCode, importCode, type Copies, type PluginCode } from './code.ts';
import { createContext, type OpenContext } from './context.ts';
import { createExchange, tryPlugin, type PluginChunk } from './exchange.ts';
import { createGuard, type Guard } from './guard.ts';
import { MAX_PLUGINS, MAX_PLUGIN_ROOMS, aboutPlugin, fileNameOf, isLocalAddress, isPoint, nameOfPlugin, parsePluginModule, readAddress, type PluginRoom } from './model.ts';
import { createPluginScreens } from './screens.ts';
import { createSurroundings } from './surroundings.ts';
import type { PluginView } from './view.ts';

const OFF_KEY = 'vr-lobby.plugins.off';
/** By address, the hash of the file this player let run here. What the friend adds or updates waits for that. */
const ALLOWED_KEY = 'vr-lobby.plugins.allowed';
/** A room's surroundings that stood for so long have not hung the page. */
const SETTLED_MS = 3000;
/** More of a frame than this is said on the plugin's card: all of the page is to take 1.5 ms (perf-budgets.json). */
const SLOW_MS = 2;

export interface PluginsPage {
  session: Session;
  stage: {
    scene: THREE.Scene;
    /** The lobby's own sky, floor, lights and furniture. */
    surroundings: THREE.Object3D;
    getListenerPose(): { pos: THREE.Vector3; forward: THREE.Vector3 };
  };
  rooms: () => Pick<Rooms, 'current' | 'ops'>;
  world: () => WorldStore;
  /** The control channel, for what is large. */
  line: Line;
  audio: () => Promise<AudioContext>;
  /** A line for the player, wherever they are. */
  say: (text: string) => void;
  /** The room has other surroundings now, or other things to point at. */
  changed: () => void;
  /** The friend added or updated one, and the player is to say whether it runs here: shows them the list. */
  asks: () => void;
  /** There are other screens for the friend now. */
  screensChanged: () => void;
}

/** For tests: what the browser would give. */
export interface HostParts {
  kept?: Collection<KeptPlugin>;
  keys?: Keys;
  copies?: Copies;
  guard?: Guard;
  fetched?: (url: string) => Promise<PluginCode>;
  run?: (text: string, url: string) => Promise<unknown>;
}

interface Running {
  url: string;
  hash: string;
  state: 'loading' | 'on' | 'failed';
  problem: string;
  module: PluginModule | null;
  context: OpenContext | null;
  rooms: Map<string, PluginRoom>;
}

const words = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export async function createPluginsHost(page: PluginsPage, parts: HostParts = {}) {
  const kept = parts.kept ?? (await (diskStore() ?? createStore(memoryBackend())).collection(pluginKind));
  const { keys = browserKeys, copies = browserCopies(), guard = createGuard(), fetched = fetchCode, run = importCode } = parts;
  const { session, stage } = page;

  const running = new Map<string, Running>();
  /** Those this player switched off, on this computer alone. */
  const off = new Set<string>(
    (() => {
      try {
        const all: unknown = JSON.parse(keys.getItem(OFF_KEY) ?? '[]');
        return Array.isArray(all) ? all.filter((url): url is string => typeof url === 'string') : [];
      } catch {
        return [];
      }
    })(),
  );
  const allowed = new Map<string, string>(
    (() => {
      try {
        const all: unknown = JSON.parse(keys.getItem(ALLOWED_KEY) ?? '{}');
        return isObject(all) ? Object.entries(all).filter((entry): entry is [string, string] => typeof entry[1] === 'string') : [];
      } catch {
        return [];
      }
    })(),
  );
  /** What the player was asked about since the page started, as address and hash: once is enough. */
  const asked = new Set<string>();
  /** Left off because the page before this one hung in them. */
  const hung = new Set(guard.stuck.filter((url) => kept.get(url) && !kept.get(url)!.gone));
  /** What the window says of the last press. */
  let note = '';
  const listeners = new Set<() => void>();
  let disposed = false;
  let settle: { url: string; atMs: number } | null = null;
  let slowSaid: PluginRoom | null = null;
  /** The plugin's room the players were in at the last frame, whether or not its surroundings could be put up. */
  let entered: PluginRoom | null = null;

  const tell = (): void => listeners.forEach((fn) => fn());
  const saveOff = (): void => keys.setItem(OFF_KEY, JSON.stringify([...off]));
  const allow = (url: string, hash: string): void => {
    allowed.set(url, hash);
    keys.setItem(ALLOWED_KEY, JSON.stringify(Object.fromEntries(allowed)));
  };
  /** The player has yet to say whether this file runs here. */
  const waits = (url: string, { hash }: KeptPlugin): boolean => !off.has(url) && allowed.get(url) !== hash;
  for (const url of hung) off.add(url);
  if (hung.size > 0) saveOff();

  const exchange = createExchange({
    send: (chunk: PluginChunk) => session.send(chunk),
    line: page.line,
    file: (hash) => copies.get(hash),
  });
  const surroundings = createSurroundings({
    scene: stage.scene,
    lobby: stage.surroundings,
    head: () => stage.getListenerPose(),
    changed: () => {
      page.changed();
      tell();
    },
    failed(room, what, err) {
      console.error(`[plugins] "${room.name}", ${what}:`, err);
      const owner = ownerOf(room.id);
      if (owner) owner.problem = `In ${room.name}, ${what} failed: ${words(err)}`;
      page.say(`${room.name}: ${what} failed (${words(err)})`);
      tell();
    },
  });
  const screens = createPluginScreens({ root: () => surroundings.root, watched: () => session.connected, changed: page.screensChanged });

  const ownerOf = (roomId: string): Running | undefined => [...running.values()].find((plugin) => plugin.rooms.has(roomId));
  const named = (plugin: Running): string => (plugin.module ? nameOfPlugin(plugin.module) : fileNameOf(plugin.url));

  /** Settled: what was being watched for a hang has not hung. */
  const settled = (): void => {
    if (settle) guard.end(settle.url);
    settle = null;
  };
  const leaveRoom = (): void => {
    settled();
    screens.clear();
    surroundings.clear();
  };

  const enter = (room: PluginRoom): void => {
    const { url } = ownerOf(room.id)!;
    settle = { url, atMs: Infinity };
    guard.begin(url);
    const watched = settle;
    void surroundings.enter(room, url).then(() => {
      // The first frames draw it, and run its `update`.
      if (settle === watched) watched.atMs = performance.now() + SETTLED_MS;
    });
  };

  function stop(plugin: Running): void {
    running.delete(plugin.url);
    const { room } = surroundings;
    if (room && plugin.rooms.get(room.id) === room) leaveRoom();
    plugin.rooms.clear();
    if (plugin.context) {
      const module = plugin.module!;
      tryPlugin(module.id, 'deactivate', () => module.deactivate?.());
      plugin.context.close();
    }
  }

  async function start(url: string, hash: string): Promise<void> {
    const plugin: Running = { url, hash, state: 'loading', problem: '', module: null, context: null, rooms: new Map() };
    running.set(url, plugin);
    tell();
    const current = (): boolean => !disposed && running.get(url) === plugin;
    try {
      const text = hash === '' ? (await fetched(url)).text : await findCode(url, hash, { copies, fetched, fromFriend: (wanted) => exchange.ask(wanted) });
      if (!current()) return;
      guard.begin(url);
      try {
        const module = parsePluginModule(await run(text, url));
        if (!current()) return;
        const twin = [...running.values()].find((other) => other !== plugin && other.module?.id === module.id);
        if (twin) throw new Error(`"${named(twin)}" has the same id (${module.id}), so only one of them can run`);
        plugin.module = module;
        plugin.context = open(plugin, module);
        await module.activate(plugin.context.ctx);
      } finally {
        guard.end(url);
      }
      if (!current()) return;
      plugin.state = 'on';
      plugin.context.started();
    } catch (err) {
      if (!current()) return;
      console.error(`[plugins] ${url} could not be loaded:`, err);
      stop(plugin);
      // Its card stays, to say why.
      running.set(url, { ...plugin, state: 'failed', problem: words(err), module: null, context: null, rooms: new Map() });
    }
    tell();
  }

  const open = (plugin: Running, module: PluginModule): OpenContext =>
    createContext(
      {
        session,
        exchange,
        screens,
        keys,
        audio: page.audio,
        currentRoom: () => page.rooms().current(),
        addRoom(room) {
          const owner = ownerOf(room.id);
          if (owner && owner !== plugin) throw new Error(`"${named(owner)}" has a room called "${room.name}" already`);
          if (!owner && [...running.values()].reduce((count, { rooms }) => count + rooms.size, 0) >= MAX_PLUGIN_ROOMS) throw new Error(`plugins can have ${MAX_PLUGIN_ROOMS} rooms together`);
          plugin.rooms.set(room.id, room);
          tell();
        },
        ownRoom(id) {
          const room = plugin.rooms.get(id);
          if (!room) throw new Error(`"${id}" is no room of this plugin`);
          return room;
        },
        go: async (room) => {
          await page.rooms().ops.room_go({ room: room.name });
        },
        spawnPortal,
        inside: () => surroundings.room !== null && plugin.rooms.get(surroundings.room.id) === surroundings.room,
      },
      { id: module.id, name: nameOfPlugin(module) },
      plugin.url,
    );

  function ask(): void {
    const fresh = kept.all().filter(([url, plugin]) => !plugin.gone && waits(url, plugin) && !asked.has(`${url} ${plugin.hash}`));
    if (fresh.length === 0) return;
    for (const [url, { hash }] of fresh) asked.add(`${url} ${hash}`);
    page.asks();
  }

  /** Starts and stops plugins until those run that the list has. */
  function reconcile(): void {
    if (disposed) return;
    // While an update of the friend's waits for the player, the file they let run goes on running.
    const wanted = new Map(
      kept.all().flatMap(([url, { gone }]) => {
        const hash = allowed.get(url);
        return gone || off.has(url) || hash === undefined ? [] : [[url, hash] as const];
      }),
    );
    for (const plugin of [...running.values()]) if (wanted.get(plugin.url) !== plugin.hash) stop(plugin);
    for (const [url, hash] of wanted) if (!running.has(url)) void start(url, hash);
    tell();
    ask();
  }

  function spawnPortal(room: PluginRoom, at?: readonly [number, number, number]): SpawnedPortal {
    const fail = (reason: string): SpawnedPortal => {
      page.say(reason);
      return { ok: false, reason };
    };
    if (page.rooms().current() === room.id) return fail(`You are in ${room.name} already`);
    const world = page.world();
    if ([...world.entities()].some((entity) => portalTarget(entity) === room.id)) return fail(`There is a portal to ${room.name} here already`);
    const [x, y, z] = isPoint(at) ? at : room.portalAt;
    try {
      const made = buildThings(world, [{ name: `portal-${room.id}`, specs: portal([x, y, z], room.name, room.color)! }]);
      page.say(`There is a portal to ${room.name} now: walk into it`);
      return { ok: true, id: made[0]!.ids[0]! };
    } catch (err) {
      return fail(`No portal could be put here: ${words(err)}`);
    }
  }

  /** Runs what a player pressed; what goes wrong is said in the window. */
  const pressed = async (busy: string, act: () => Promise<string>): Promise<boolean> => {
    note = busy;
    tell();
    try {
      note = await act();
      return true;
    } catch (err) {
      const why = words(err);
      note = why[0]!.toUpperCase() + why.slice(1);
      return false;
    } finally {
      tell();
    }
  };

  const fileNow = async (url: string): Promise<string> => {
    const now = await fetched(url);
    if (isLocalAddress(url)) return '';
    await copies.put(now.hash, now.text);
    return now.hash;
  };
  const again = (url: string): void => {
    const plugin = running.get(url);
    if (plugin) stop(plugin);
    reconcile();
  };
  const listed = (): Array<[string, KeptPlugin]> => kept.all().filter(([, { gone }]) => !gone);

  const viewOf = (url: string): PluginView => {
    const plugin = running.get(url);
    const asks = waits(url, kept.get(url)!);
    const inside = surroundings.room && plugin?.rooms.get(surroundings.room.id) === surroundings.room;
    return {
      url,
      name: plugin ? named(plugin) : fileNameOf(url),
      about: plugin?.module ? aboutPlugin(plugin.module) : '',
      state: off.has(url) ? (hung.has(url) ? 'hung' : 'off') : (plugin?.state ?? (asks ? 'asking' : 'loading')),
      asks: asks ? (allowed.has(url) ? 'update' : 'new') : null,
      friend: session.friendName,
      problem: plugin?.problem ?? '',
      local: isLocalAddress(url),
      slowMs: inside && surroundings.costMs > SLOW_MS ? Math.round(surroundings.costMs) : 0,
      rooms: [...(plugin?.rooms.values() ?? [])].map(({ id, name, description }) => ({ id, name, description, here: page.rooms().current() === id })),
    };
  };
  const roomOf = (id: string): PluginRoom => {
    const room = ownerOf(id)?.rooms.get(id);
    if (!room) throw new Error('that room is gone: its plugin is not loaded');
    return room;
  };

  const unsubscribe = kept.subscribe(reconcile);
  void copies.only(new Set(listed().flatMap(([url, { hash }]) => [hash, allowed.get(url) ?? hash])));
  reconcile();

  return {
    /** What the window shows. */
    view: (): { note: string; plugins: PluginView[] } => ({ note, plugins: listed().map(([url]) => viewOf(url)) }),
    subscribe(fn: () => void): () => void {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    /** True when it was added, or is there already. */
    add: (typed: string): Promise<boolean> =>
      pressed('Fetching it…', async () => {
        const url = readAddress(typed);
        const before = kept.get(url);
        if (before && !before.gone) return 'That plugin is in the list already.';
        if (listed().length >= MAX_PLUGINS) throw new Error(`There are ${MAX_PLUGINS} plugins already: remove one first.`);
        const hash = await fileNow(url);
        off.delete(url);
        hung.delete(url);
        saveOff();
        allow(url, hash);
        kept.put(url, { born: newBorn(), hash });
        return isLocalAddress(url) ? 'Added, for you alone: it is on this computer, where your friend cannot fetch it.' : 'Added, for both of you.';
      }),
    /** Takes the file as it is at its address now, for both; or tries again what failed. */
    update: (url: string): Promise<boolean> =>
      pressed('Looking for a newer one…', async () => {
        const before = kept.get(url);
        if (!before || before.gone) return '';
        const hash = await fileNow(url);
        allow(url, hash);
        if (hash !== '' && hash === before.hash) {
          reconcile();
          if (running.get(url)?.state === 'failed') again(url);
          return 'It is the newest already.';
        }
        if (hash === '') again(url);
        else kept.put(url, { ...before, hash });
        return hash === '' ? 'Loaded again.' : 'Updated, for both of you.';
      }),
    remove(url: string): void {
      const before = kept.get(url);
      if (!before || before.gone) return;
      off.delete(url);
      hung.delete(url);
      saveOff();
      allowed.delete(url);
      keys.setItem(ALLOWED_KEY, JSON.stringify(Object.fromEntries(allowed)));
      note = isLocalAddress(url) ? 'Removed.' : 'Removed, for both of you.';
      if (isLocalAddress(url)) kept.remove(url);
      else kept.put(url, { ...before, gone: true });
    },
    /** On: also lets a file run that the friend added. */
    setOn(url: string, on: boolean): void {
      if (on) {
        off.delete(url);
        const plugin = kept.get(url);
        if (plugin) allow(url, plugin.hash);
      } else off.add(url);
      hung.delete(url);
      saveOff();
      note = '';
      reconcile();
    },
    go: (id: string): Promise<boolean> =>
      pressed('', async () => {
        await page.rooms().ops.room_go({ room: roomOf(id).name });
        return '';
      }),
    portal(id: string): void {
      const made = spawnPortal(roomOf(id));
      note = made.ok ? 'The portal stands in this room now.' : made.reason;
      tell();
    },

    /** What the plugin of this room made to be pointed at; null in every other room. */
    get interactable() {
      return surroundings.shown ? surroundings.interactable : null;
    },
    /** The players are in a plugin's room: a live update would begin it anew. */
    get inside(): boolean {
      return surroundings.room !== null;
    },
    screens: (): SharedScreen[] => screens.list(),
    receive: (chunk: PluginChunk): void => exchange.receive(chunk),
    peerArrived(): void {
      exchange.peerArrived();
      // What neither the address nor this browser had, the friend may have.
      for (const plugin of [...running.values()]) if (plugin.state === 'failed' && plugin.hash !== '') again(plugin.url);
    },
    peerLeft: (): void => exchange.peerLeft(),
    /** Once a frame. */
    frame(dtSec: number, timeMs: number): void {
      const here = page.rooms().current();
      const room = ownerOf(here)?.rooms.get(here) ?? null;
      if (room !== entered) {
        entered = room;
        leaveRoom();
        if (room) enter(room);
      }
      surroundings.update(dtSec, timeMs);
      // The guest's page shows none of its own (context.ts), nor those of before it joined.
      if (session.connected && session.localPeerId !== 0) screens.clear();
      screens.update(timeMs);
      if (settle && performance.now() > settle.atMs) settled();
      if (room && slowSaid !== room && surroundings.costMs > SLOW_MS) {
        slowSaid = room;
        console.warn(`[plugins] "${room.name}" takes ${surroundings.costMs.toFixed(1)} ms of each frame`);
        tell();
      }
    },
    dispose(): void {
      disposed = true;
      unsubscribe();
      for (const plugin of [...running.values()]) stop(plugin);
      guard.clear();
      listeners.clear();
    },
  };
}

export type PluginsHost = Awaited<ReturnType<typeof createPluginsHost>>;
