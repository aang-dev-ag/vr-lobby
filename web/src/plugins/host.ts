/**
 * The plugins of this lobby, running (docs/PLUGINS.md): adds them from files on this computer and from the friend,
 * keeps what runs in step with the list (kept.ts), gives each plugin what it may use (context.ts), and puts up the surroundings of the room the players are
 * in. Fetched as the page starts (door.ts). A plugin that fails is a line on its card, and nothing else of the page.
 */
import type * as THREE from 'three';
import type { Session } from '../app/feature.ts';
import { fileStore, type FileStore } from '../files/store.ts';
import { memoryBackend } from '../store/db.ts';
import { browserKeys, type Keys } from '../store/kept.ts';
import { diskStore } from '../store/records.ts';
import { createStore, type Collection } from '../store/store.ts';
import { Controllers } from '../scene/controllers.ts';
import type { SharedScreen } from '../net/screenChannel.ts';
import type { Line } from '../persona/paced.ts';
import { buildThings } from '../world/prototypes/build.ts';
import { portal } from '../world/prototypes/builders.ts';
import { portalTarget } from '../world/rooms/roomIds.ts';
import type { Rooms } from '../world/rooms/rooms.ts';
import type { WorldStore } from '../world/types.ts';
import type { PluginModule, SpawnedPortal } from './api.ts';
import { findMain, readPicked, type PickedFile, type PluginFiles } from './bundle.ts';
import { openFiles, type OpenFiles } from './code.ts';
import { createContext, type OpenContext } from './context.ts';
import { createExchange, tryPlugin, type PluginChunk } from './exchange.ts';
import { createGuard, type Guard } from './guard.ts';
import { hashOfFiles, pluginKind, readFiles, type KeptFile, type KeptPlugin } from './kept.ts';
import { MAX_PLUGINS, MAX_PLUGIN_ROOMS, PLUGIN_ID, aboutPlugin, isPoint, nameOfPlugin, parsePluginModule, type PluginRoom } from './model.ts';
import { createPluginScreens } from './screens.ts';
import { PLUGIN_OFFER, type OfferState, type PluginOffer, type PluginSharing } from './sharing.ts';
import { createSurroundings } from './surroundings.ts';
import type { PluginView } from './view.ts';

const OFF_KEY = 'vr-lobby.plugins.off';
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
    /** This lends them out from now on. */
    controllers: Controllers | null;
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
  /** One of the friend's is here now: shows the player the list, with what it has. */
  arrived: () => void;
  /** Between the two players' pages; without it each has only their own. */
  sharing?: Promise<PluginSharing>;
  /** There are other screens for the friend now. */
  screensChanged: () => void;
}

/** For tests: what the browser would give. */
export interface HostParts {
  kept?: Collection<KeptPlugin>;
  keys?: Keys;
  files?: FileStore;
  guard?: Guard;
  /** Runs a script whose files are these. */
  run?: (files: OpenFiles, main: Blob) => Promise<unknown>;
}

interface Running {
  id: string;
  name: string;
  hash: string;
  state: 'loading' | 'on' | 'failed';
  problem: string;
  module: PluginModule | null;
  files: OpenFiles | null;
  context: OpenContext | null;
  rooms: Map<string, PluginRoom>;
}

const words = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export async function createPluginsHost(page: PluginsPage, parts: HostParts = {}) {
  const kept = parts.kept ?? (await (diskStore() ?? createStore(memoryBackend())).collection(pluginKind));
  const { keys = browserKeys, guard = createGuard(), run = (files) => files.run() } = parts;
  const store = parts.files ?? (await fileStore());
  const { session, stage } = page;

  const running = new Map<string, Running>();
  /** Those this player switched off, on this computer alone. */
  const off = new Set<string>(
    (() => {
      try {
        const all: unknown = JSON.parse(keys.getItem(OFF_KEY) ?? '[]');
        return Array.isArray(all) ? all.filter((id): id is string => typeof id === 'string') : [];
      } catch {
        return [];
      }
    })(),
  );
  for (const id of off) if (!kept.get(id)) off.delete(id);
  let sharing: PluginSharing | null = null;
  /** Left off because the page before this one hung in them. */
  const hung = new Set(guard.stuck.filter((id) => kept.get(id)));
  /** What the window says of the last press. */
  let note = '';
  const listeners = new Set<() => void>();
  let disposed = false;
  let settle: { id: string; atMs: number } | null = null;
  let slowSaid: PluginRoom | null = null;
  /** The plugin's room the players were in at the last frame, whether or not its surroundings could be put up. */
  let entered: PluginRoom | null = null;

  const tell = (): void => listeners.forEach((fn) => fn());
  const saveOff = (): void => keys.setItem(OFF_KEY, JSON.stringify([...off]));
  for (const id of hung) off.add(id);
  if (hung.size > 0) saveOff();

  const exchange = createExchange({
    send: (chunk: PluginChunk) => session.send(chunk),
    line: page.line,
  });
  const controllers = new Controllers();
  stage.controllers = controllers;
  const surroundings = createSurroundings({
    scene: stage.scene,
    lobby: stage.surroundings,
    head: () => stage.getListenerPose(),
    controllers,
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
  const named = (plugin: Running): string => (plugin.module ? nameOfPlugin(plugin.module) : plugin.name);

  /** Settled: what was being watched for a hang has not hung. */
  const settled = (): void => {
    if (settle) guard.end(settle.id);
    settle = null;
  };
  const leaveRoom = (): void => {
    settled();
    screens.clear();
    surroundings.clear();
  };

  const enter = (room: PluginRoom): void => {
    const { id, files } = ownerOf(room.id)!;
    settle = { id, atMs: Infinity };
    guard.begin(id);
    const watched = settle;
    void surroundings.enter(room, files!).then(() => {
      // The first frames draw it, and run its `update`.
      if (settle === watched) watched.atMs = performance.now() + SETTLED_MS;
    });
  };

  function stop(plugin: Running): void {
    running.delete(plugin.id);
    const { room } = surroundings;
    if (room && plugin.rooms.get(room.id) === room) leaveRoom();
    plugin.rooms.clear();
    if (plugin.context) {
      const module = plugin.module!;
      tryPlugin(module.id, 'deactivate', () => module.deactivate?.());
      plugin.context.close();
    }
    plugin.files?.close();
  }

  /** All of a plugin's files, from this browser. */
  const filesOf = async ({ main, files }: KeptPlugin): Promise<PluginFiles> => {
    const found = await Promise.all(files.map(async ({ path, hash }) => [path, await store.get(hash)] as const));
    const missing = found.find(([, blob]) => blob === null);
    if (missing) throw new Error(`this browser no longer has its file "${missing[0]}": add it again`);
    return { main, files: new Map(found as Array<[string, Blob]>) };
  };
  const load = async (files: OpenFiles, { main, files: all }: PluginFiles): Promise<PluginModule> => parsePluginModule(await run(files, all.get(main)!));

  async function start(id: string, wanted: KeptPlugin): Promise<void> {
    const plugin: Running = { id, name: wanted.name, hash: wanted.hash, state: 'loading', problem: '', module: null, files: null, context: null, rooms: new Map() };
    running.set(id, plugin);
    tell();
    const current = (): boolean => !disposed && running.get(id) === plugin;
    try {
      const all = await filesOf(wanted);
      if (!current()) return;
      plugin.files = openFiles(id, all);
      guard.begin(id);
      try {
        const module = await load(plugin.files, all);
        if (!current()) return;
        if (module.id !== id) throw new Error(`it says that it is "${module.id}", and came as "${id}"`);
        plugin.module = module;
        plugin.context = open(plugin, module);
        await module.activate(plugin.context.ctx);
      } finally {
        guard.end(id);
      }
      if (!current()) return;
      plugin.state = 'on';
      plugin.context.started();
    } catch (err) {
      if (!current()) return;
      console.error(`[plugins] ${id} could not be loaded:`, err);
      stop(plugin);
      // Its card stays, to say why.
      running.set(id, { ...plugin, state: 'failed', problem: words(err), module: null, files: null, context: null, rooms: new Map() });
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
      { id: module.id, name: nameOfPlugin(module), hash: plugin.hash },
      plugin.files!,
    );

  /** Starts and stops plugins until those run that the list has. */
  function reconcile(): void {
    if (disposed) return;
    const wanted = new Map(kept.all().filter(([id]) => !off.has(id)));
    for (const plugin of [...running.values()]) if (wanted.get(plugin.id)?.hash !== plugin.hash) stop(plugin);
    for (const [id, plugin] of wanted) if (!running.has(id)) void start(id, plugin);
    tell();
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

  /** Nothing of a plugin that is no longer in the list stays on the disk. */
  const keepFiles = (): Promise<void> => store.keep('plugin', kept.all().flatMap(([, { files }]) => files.map(({ hash }) => hash)));
  const switchedOn = (id: string): void => {
    off.delete(id);
    hung.delete(id);
    saveOff();
  };
  const again = (id: string): void => {
    const plugin = running.get(id);
    if (plugin) stop(plugin);
    reconcile();
  };
  const friend = (): string => session.friendName || 'your friend';

  /** The script is run once to learn what the plugin calls itself; it starts when it is in the list. */
  const introduce = async (all: PluginFiles): Promise<PluginModule> => {
    const files = openFiles('new', all);
    try {
      return await load(files, all);
    } finally {
      files.close();
    }
  };
  const putFiles = (all: PluginFiles): Promise<KeptFile[]> =>
    Promise.all([...all.files].map(async ([path, blob]) => ({ path, size: blob.size, hash: await store.put(blob) })));
  const roomFor = (id: string): void => {
    if (!kept.get(id) && kept.all().length >= MAX_PLUGINS) throw new Error(`There are ${MAX_PLUGINS} plugins already: remove one first.`);
  };
  const put = async (id: string, plugin: KeptPlugin): Promise<void> => {
    switchedOn(id);
    kept.put(id, plugin);
    await keepFiles();
  };

  const offer = async (id: string): Promise<void> => {
    const { name, about, files } = kept.get(id)!;
    await sharing!.offer({ kind: PLUGIN_OFFER, key: id, name, about, files });
  };
  const question = ({ key, name }: PluginOffer): string => {
    const mine = kept.get(key);
    const first = mine ? `${friend()} has another version of the plugin "${mine.name}". It takes the place of the one you have.` : `${friend()} shares the plugin "${name}" with you.`;
    return `${first[0]!.toUpperCase()}${first.slice(1)} It can do all that your lobby can, also on this computer through your bridge. Download it and run it?`;
  };
  /** The player said yes to it, and its files are here. Throws with words for both players. */
  const received = async ({ key, name, about, files: given }: PluginOffer): Promise<void> => {
    const files = readFiles(given);
    if (!PLUGIN_ID.test(key) || !files) throw new Error('what arrived is no plugin');
    roomFor(key);
    await put(key, { name, about, main: findMain(files.map(({ path }) => path)), files, hash: await hashOfFiles(files), shared: true, from: session.friendName });
    note = `${name} is here.`;
    page.arrived();
    tell();
  };

  const SENT: Record<Exclude<OfferState['state'], 'downloading'>, () => string> = {
    offered: () => (session.connected ? `Waiting for ${friend()} to answer` : `${friend()} is asked when you are together`),
    declined: () => `${friend()} said no to it`,
    done: () => `${friend()} has it`,
    failed: () => `It did not reach ${friend()}`,
  };
  /** How things stand with the friend; empty where there is nothing to say. */
  const withFriend = (id: string, hash: string): string => {
    const theirs = exchange.theirHash(id);
    if (theirs === hash) return `${friend()} has it too`;
    const sent = sharing?.stateOf(PLUGIN_OFFER, id);
    if (sent?.state === 'downloading') return `${friend()} is getting it: ${Math.floor((100 * sent.received) / Math.max(1, sent.total))}%`;
    if (sent && sent.state !== 'done') return SENT[sent.state]();
    if (theirs !== null) return `${friend()} has another version of it`;
    return sent ? SENT.done() : '';
  };

  /** The friend has yet to answer, or is getting it. */
  const underWay = (id: string): boolean => ['offered', 'downloading'].includes(sharing?.stateOf(PLUGIN_OFFER, id)?.state ?? '');

  const viewOf = ([id, { name, about, hash, files, from, shared }]: [string, KeptPlugin]): PluginView => {
    const plugin = running.get(id);
    const inside = surroundings.room && plugin?.rooms.get(surroundings.room.id) === surroundings.room;
    const friends = withFriend(id, hash);
    return {
      id,
      name,
      about,
      state: off.has(id) ? (hung.has(id) ? 'hung' : 'off') : (plugin?.state ?? 'loading'),
      problem: plugin?.problem ?? '',
      size: files.reduce((sum, { size }) => sum + size, 0),
      files: files.length,
      from: from ?? '',
      friend: friends && friends[0]!.toUpperCase() + friends.slice(1),
      share: sharing === null || exchange.theirHash(id) === hash || underWay(id) ? null : shared ? 'again' : 'first',
      slowMs: inside && surroundings.costMs > SLOW_MS ? Math.round(surroundings.costMs) : 0,
      rooms: [...(plugin?.rooms.values() ?? [])].map((room) => ({ id: room.id, name: room.name, description: room.description, here: page.rooms().current() === room.id })),
    };
  };
  const roomOf = (id: string): PluginRoom => {
    const room = ownerOf(id)?.rooms.get(id);
    if (!room) throw new Error('that room is gone: its plugin is not loaded');
    return room;
  };

  const unsubscribe = kept.subscribe(reconcile);
  void keepFiles();
  const unshare: Array<() => void> = [];
  page.sharing?.then((part) => {
    if (disposed) return;
    sharing = part;
    unshare.push(part.subscribe(tell), part.receiver(PLUGIN_OFFER, { question, received }));
    tell();
  }, (err: unknown) => console.warn('[plugins] cannot be shared:', err));
  reconcile();

  return {
    /** What the window shows. */
    view: (): { note: string; plugins: PluginView[] } => ({ note, plugins: kept.all().map(viewOf) }),
    subscribe(fn: () => void): () => void {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    /** From files of this computer. One with the id of another takes its place. */
    add: (picked: readonly PickedFile[]): Promise<boolean> =>
      pressed('Reading it…', async () => {
        const all = await readPicked(picked);
        const module = await introduce(all);
        const { id } = module;
        roomFor(id);
        const before = kept.get(id);
        const files = await putFiles(all);
        const hash = await hashOfFiles(files);
        const name = nameOfPlugin(module);
        if (before?.hash === hash) {
          switchedOn(id);
          again(id);
          return `You have that version of ${name} already.`;
        }
        await put(id, { name, about: aboutPlugin(module), main: all.main, files, hash, ...(before?.shared ? { shared: true as const } : {}) });
        if (!before) return `${name} is added.`;
        if (!before.shared || !sharing) return `${name} took the place of the one you had.`;
        await offer(id);
        return `${name} took the place of the one you had, and ${friend()} is asked whether they want it too.`;
      }),
    /** Offers it to the friend, now or when the two are next together, and every newer version after it. */
    share: (id: string): Promise<boolean> =>
      pressed('', async () => {
        const plugin = kept.get(id);
        if (!plugin || !sharing) return '';
        if (!plugin.shared) kept.put(id, { ...plugin, shared: true });
        await offer(id);
        return '';
      }),
    /** Tries again what failed. */
    retry: again,
    /** From this player's list; the friend keeps theirs. */
    remove(id: string): void {
      const before = kept.get(id);
      if (!before) return;
      switchedOn(id);
      sharing?.withdraw(PLUGIN_OFFER, id);
      kept.remove(id);
      void keepFiles();
      note = `${before.name} is removed.`;
      tell();
    },
    setOn(id: string, on: boolean): void {
      if (on) switchedOn(id);
      else {
        off.add(id);
        hung.delete(id);
        saveOff();
      }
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
    peerArrived: (): void => exchange.peerArrived(),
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
      for (const stop of unshare) stop();
      for (const plugin of [...running.values()]) stop(plugin);
      guard.clear();
      listeners.clear();
    },
  };
}

export type PluginsHost = Awaited<ReturnType<typeof createPluginsHost>>;
