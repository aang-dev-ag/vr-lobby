/** Two pages, each with its own store, world and rooms, wired to each other as the data channels would. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { memoryBackend } from '../../store/db.ts';
import { createStore, defineKind, type Store } from '../../store/store.ts';
import type { Entry } from '../../sync/ledger.ts';
import { createSession, type Session, type SyncChunk } from '../../sync/session.ts';
import { pluginKind } from '../../plugins/kept.ts';
import { createSources } from '../../sync/sources.ts';
import { portal } from '../prototypes/builders.ts';
import { buildThings } from '../prototypes/build.ts';
import { CURRENT_ROOM_KEY, RoomKeeper, savedRoomKind } from '../savedRoom.ts';
import type { WorldStore } from '../types.ts';
import { createWorldStore, peerEngines } from '../worldStore.ts';
import { LOBBY, keptKey, portalTarget, readKeptKey, roomIdOf, roomNameOf } from './roomIds.ts';
import { createRoomsCore as createRooms, type RoomsCore as Rooms } from './roomsCore.ts';

const personaKind = defineKind<Record<string, unknown>>({ name: 'persona' });
const placementKind = defineKind<Record<string, unknown>>({ name: 'placement' });
const ledgerKind = defineKind<Entry>({ name: 'ledger' });

interface Browser {
  store: Store;
  keys: Map<string, string>;
}

interface Page extends Browser {
  keeper: RoomKeeper;
  world: WorldStore;
  rooms: Rooms;
  session: Session | null;
  head: { x: number; y: number; z: number };
  /** What was done about the games, in order. */
  rules: string[];
  said: string[];
}

const wire: Array<() => void> = [];
const deliver = (): void => {
  for (let i = 0; wire.length > 0 && i < 2000; i++) wire.shift()!();
  expect(wire).toEqual([]);
};
const settle = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(1000);
  deliver();
};

async function browser(): Promise<Browser> {
  const store = createStore(memoryBackend());
  for (const kind of [personaKind, placementKind, pluginKind, ledgerKind, savedRoomKind]) await store.collection(kind as never);
  return { store, keys: new Map() };
}

/** A page as it is after a reload. `old`: one from before there were rooms, which says nothing of them. */
function load({ store, keys }: Browser, peerId: number, send: (msg: unknown) => void, old = false): Page {
  const world = createWorldStore({ localPeerId: peerId, engines: () => ['simple', 'box3d'], send });
  const storage = { getItem: (key: string) => keys.get(key) ?? null, setItem: (key: string, value: string) => void keys.set(key, value) };
  const keeper = new RoomKeeper(store, storage);
  keeper.attach(world);
  keeper.restore();
  const page = { store, keys, keeper, world, session: null, head: { x: 0, y: 1.6, z: 3 }, rules: [] as string[], said: [] as string[] } as Page;
  page.rooms = createRooms({
    keeper,
    store: () => world,
    send: (message) => {
      if (!old) send(message);
    },
    connected: () => peerEngines(world) !== null,
    head: () => page.head,
    release: () => {},
    rules: { leave: (room) => void page.rules.push(`leave ${room}`), arrive: (room) => void page.rules.push(`arrive ${room}`) },
    quietly: (fill) => fill(),
    say: (text) => void page.said.push(text),
  });
  return page;
}

const alone = (b: Browser): Page => load(b, 0, () => {});

/** Joins the two: the rooms and the world protocol first, then the comparison, as main.ts does. */
function meet(a: Browser, b: Browser, oldGuest = false): [Page, Page] {
  const pages: Page[] = [];
  const toWorld = (to: number) => (msg: unknown) =>
    wire.push(() => {
      const page = pages[to]!;
      const copy = structuredClone(msg);
      // A page from before hears the message as one it does not know, and drops it.
      if (to === 1 && oldGuest) return (copy as { type?: string }).type === 'world_room' ? undefined : page.world.handleMessage(copy);
      if (!page.rooms.handleMessage(copy)) page.world.handleMessage(copy);
    });
  pages[0] = load(a, 0, toWorld(1));
  pages[1] = load(b, 1, toWorld(0), oldGuest);
  for (const page of pages) page.keeper.hold(true);
  pages.forEach((page, i) => {
    page.session = createSession({
      sources: createSources({ store: page.store, isHost: () => i === 0, world: () => page.world, current: () => page.keeper.room, placed: () => {}, personas: () => {} }),
      ledger: page.store.opened(ledgerKind),
      replica: i === 0 ? 'a' : 'b',
      stands: () => i === 0,
      send: (chunk: SyncChunk) => wire.push(() => pages[1 - i]!.session!.receive(structuredClone(chunk))),
      onTaken: (kind) => {
        if (kind !== 'room') return;
        page.keeper.compared(i === 0);
        page.keeper.follows = i !== 0;
      },
      onConflicts: (all) => page.keeper.differ(all.filter((c) => c.kind === 'room').map((c) => c.id), i === 0),
    });
  });
  pages.forEach((page, i) => {
    if (!(i === 1 && oldGuest)) page.rooms.peerOpened();
    page.world.peerOpened();
  });
  for (const page of pages) page.session!.start();
  deliver();
  return [pages[0]!, pages[1]!];
}

const ball = (id: string) => ({ id, shape: { kind: 'sphere' as const, size: [0.1] as [number] }, material: { color: '#ff0000' } });
/** What stands in the world, without the portals. */
const live = (page: Page): string[] => [...page.world.entities()].filter((e) => portalTarget(e) === null).map((e) => e.id).sort();
const portalsTo = (page: Page): string[] => [...new Set([...page.world.entities()].flatMap((e) => portalTarget(e) ?? []))].sort();
/** What this browser keeps of `room`, without the portals. */
const kept = ({ store }: Browser, room: string): string[] =>
  store
    .opened(savedRoomKind)
    .all()
    .flatMap(([key, thing]) => {
      const at = readKeptKey(key);
      return at.room === room && !thing.gone && thing.entity && portalTarget(thing.entity) === null ? [at.id] : [];
    })
    .sort();

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  wire.length = 0;
  vi.useRealTimers();
});

describe('names and keys of rooms', () => {
  it('makes an id of a name, and a name of an id', () => {
    expect(roomIdOf('Mini Golf!')).toBe('mini-golf');
    expect(roomIdOf('  ')).toBeNull();
    expect(roomIdOf('x'.repeat(60))).toHaveLength(40);
    expect(roomNameOf('mini-golf')).toBe('Mini golf');
    expect(roomNameOf(LOBBY)).toBe('Lobby');
  });

  it('keeps the lobby under plain ids, and other rooms under keys no entity can have', () => {
    expect(keptKey(LOBBY, 'ball')).toBe('ball');
    expect(keptKey('arcade', 'ball')).toBe('@arcade/ball');
    expect(readKeptKey('@arcade/ball')).toEqual({ room: 'arcade', id: 'ball' });
    expect(readKeptKey('ball')).toEqual({ room: LOBBY, id: 'ball' });
    expect(readKeptKey('@arcade/~physics')).toEqual({ room: 'arcade', id: '~physics' });
  });

  it('builds a portal that says where it leads', () => {
    const made = portal([0, 0, 0], 'Mini Golf')!;
    expect(made.every((spec) => portalTarget(spec) === 'mini-golf')).toBe(true);
    expect(made.some((spec) => spec.label?.text === 'Mini Golf')).toBe(true);
    expect(portal([0, 0, 0], 'lobby')!.every((spec) => portalTarget(spec) === LOBBY)).toBe(true);
    expect(portal([0, 0, 0], '!!')).toBeNull();
  });
});

describe('a player alone', () => {
  it('goes to a new room, builds there, and finds both rooms as they were left', async () => {
    const b = await browser();
    const page = alone(b);
    page.world.spawn(ball('desk'));
    await expect(page.rooms.ops.room_go({ room: 'Arcade' })).resolves.toMatchObject({ room: { id: 'arcade', name: 'Arcade', here: true } });
    expect(page.rooms.current()).toBe('arcade');
    expect(live(page)).toEqual([]);
    // A new room has a way back.
    expect(portalsTo(page)).toEqual([LOBBY]);
    page.world.spawn(ball('pinball'));
    expect(kept(b, LOBBY)).toEqual(['desk']);
    expect(kept(b, 'arcade')).toEqual(['pinball']);

    await page.rooms.go(LOBBY);
    expect(live(page)).toEqual(['desk']);
    expect(kept(b, 'arcade')).toEqual(['pinball']);
    await page.rooms.go('arcade');
    expect(live(page)).toEqual(['pinball']);
    expect(portalsTo(page)).toEqual([LOBBY]);
    expect(page.rules).toEqual(['leave lobby', 'arrive arcade', 'leave arcade', 'arrive lobby', 'leave lobby', 'arrive arcade']);
    // Going without a portal left one in the lobby too, so that the players can go by themselves from now on.
    expect((await page.rooms.ops.room_list()).rooms.map(({ id, things, here }) => `${id}:${things}:${here}`).sort()).toEqual(['arcade:3:true', 'lobby:3:false']);
  });

  it('comes back after a reload to the room it was in', async () => {
    const b = await browser();
    const before = alone(b);
    before.world.spawn(ball('desk'));
    await before.rooms.go('arcade');
    before.world.spawn(ball('pinball'));
    expect(b.keys.get(CURRENT_ROOM_KEY)).toBe('arcade');
    const after = alone(b);
    expect(after.rooms.current()).toBe('arcade');
    expect(live(after)).toEqual(['pinball']);
    await after.rooms.go(LOBBY);
    expect(live(after)).toEqual(['desk']);
  });

  it('keeps a removal and a clear to the room they were made in', async () => {
    const b = await browser();
    const page = alone(b);
    page.world.spawn(ball('desk'));
    page.world.spawn(ball('lamp'));
    await page.rooms.go('arcade');
    page.world.spawn(ball('pinball'));
    page.world.clear();
    expect(kept(b, 'arcade')).toEqual([]);
    expect(kept(b, LOBBY)).toEqual(['desk', 'lamp']);
    await page.rooms.go(LOBBY);
    page.world.remove('lamp');
    expect(live(page)).toEqual(['desk']);
    await page.rooms.go('arcade');
    await page.rooms.go(LOBBY);
    expect(live(page)).toEqual(['desk']);
  });

  it('gives each room its own physics', async () => {
    const page = alone(await browser());
    await page.rooms.go('moon');
    page.world.setPhysics({ engine: 'simple', gravity: [0, -1.6, 0] });
    await page.rooms.go(LOBBY);
    expect(page.world.physics.gravity).toEqual([0, -9.81, 0]);
    await page.rooms.go('moon');
    expect(page.world.physics.gravity).toEqual([0, -1.6, 0]);
  });

  it('goes through a portal the head steps into, once, and leaves one to step back through', async () => {
    const page = alone(await browser());
    page.world.spawn(ball('desk'));
    buildThings(page.world, [{ name: 'door', specs: portal([2, 0, 0], 'Arcade')! }]);
    // The part that looks for a step is fetched when the first portal is there.
    await vi.dynamicImportSettled();
    page.rooms.update(0);
    expect(page.rooms.current()).toBe(LOBBY);
    page.head = { x: 2, y: 1.6, z: 0.1 };
    page.rooms.update(16);
    await vi.dynamicImportSettled();
    expect(page.rooms.current()).toBe('arcade');
    expect(page.said.at(-1)).toBe('You are in Arcade');
    // The way back stands where the portal stood: the head is in it, and stays in this room until it has left it.
    expect(portalsTo(page)).toEqual([LOBBY]);
    page.rooms.update(32);
    expect(page.rooms.current()).toBe('arcade');
    page.head = { x: 0, y: 1.6, z: 3 };
    page.rooms.update(48);
    page.head = { x: 2, y: 1.6, z: 0 };
    page.rooms.update(64);
    await vi.dynamicImportSettled();
    expect(page.rooms.current()).toBe(LOBBY);
    expect(live(page)).toEqual(['desk']);
  });

  it('does not take a portal built around a standing player for a step into it', async () => {
    const page = alone(await browser());
    page.head = { x: 2, y: 1.6, z: 0 };
    buildThings(page.world, [{ name: 'lamp', specs: portal([-3, 0, 0], 'Den')! }]);
    await vi.dynamicImportSettled();
    page.rooms.update(0);
    buildThings(page.world, [{ name: 'door', specs: portal([2, 0, 0], 'Arcade')! }]);
    page.rooms.update(16);
    await vi.dynamicImportSettled();
    expect(page.rooms.current()).toBe(LOBBY);
  });
});

describe('two players', () => {
  it('go together: the friend\'s page follows, and keeps the room that was left', async () => {
    const [a, b] = [await browser(), await browser()];
    const [host, guest] = meet(a, b);
    host.world.spawn(ball('desk'));
    await settle();
    expect(kept(b, LOBBY)).toEqual(['desk']);

    await host.rooms.go('arcade', 'Arcade');
    deliver();
    expect(guest.rooms.current()).toBe('arcade');
    expect(live(guest)).toEqual([]);
    expect(portalsTo(guest)).toEqual([LOBBY]);
    expect(guest.rules).toEqual(['leave lobby', 'arrive arcade']);
    expect(guest.said.at(-1)).toBe('You are in Arcade');
    // The clear of the journey removed nothing from what the friend keeps.
    expect(kept(b, LOBBY)).toEqual(['desk']);

    guest.world.spawn(ball('pinball'));
    await settle();
    expect(live(host)).toEqual(['pinball']);
    expect(kept(a, 'arcade')).toEqual(['pinball']);
    expect(kept(b, 'arcade')).toEqual(['pinball']);
    expect(kept(a, LOBBY)).toEqual(['desk']);

    // The guest takes both back.
    await guest.rooms.go(LOBBY);
    deliver();
    await settle();
    expect(host.rooms.current()).toBe(LOBBY);
    expect(live(host)).toEqual(['desk']);
    expect(live(guest)).toEqual(['desk']);
    expect(kept(a, 'arcade')).toEqual(['pinball']);
    expect(kept(b, 'arcade')).toEqual(['pinball']);
    expect(host.session!.conflicts()).toEqual([]);
  });

  it('hands the other rooms to a friend who has none of them', async () => {
    const [a, b] = [await browser(), await browser()];
    const first = alone(a);
    first.world.spawn(ball('desk'));
    await first.rooms.go('arcade');
    first.world.spawn(ball('pinball'));
    await first.rooms.go(LOBBY);
    const [host, guest] = meet(a, b);
    await settle();
    expect(live(guest)).toEqual(['desk']);
    expect(kept(b, 'arcade')).toEqual(['pinball']);
    // Kept, and not put into the room the two are in.
    expect(live(host)).toEqual(['desk']);
  });

  it('meet in the room of the one whose world stays', async () => {
    const [a, b] = [await browser(), await browser()];
    const hostBefore = alone(a);
    hostBefore.world.spawn(ball('desk'));
    const guestBefore = alone(b);
    await guestBefore.rooms.go('den');
    guestBefore.world.spawn(ball('sofa'));
    const [host, guest] = meet(a, b);
    await settle();
    expect(host.rooms.current()).toBe(LOBBY);
    expect(guest.rooms.current()).toBe(LOBBY);
    expect(live(guest)).toEqual(['desk']);
    expect(guest.rules).toEqual(['leave den', 'arrive lobby']);
    // The guest's own room is still kept, and the host has it now too.
    expect(kept(b, 'den')).toEqual(['sofa']);
    expect(kept(a, 'den')).toEqual(['sofa']);
    expect(kept(a, LOBBY)).toEqual(['desk']);
  });

  it('stay where they are while the friend\'s page is from before there were rooms', async () => {
    const [a, b] = [await browser(), await browser()];
    const before = alone(a);
    before.world.spawn(ball('desk'));
    await before.rooms.go('arcade');
    before.world.spawn(ball('pinball'));
    const [host, guest] = meet(a, b, true);
    await settle();
    // Met in the lobby, which is the only room that page knows.
    expect(host.rooms.current()).toBe(LOBBY);
    expect(live(host)).toEqual(['desk']);
    expect(live(guest)).toEqual(['desk']);
    await expect(host.rooms.go('arcade')).rejects.toThrow(/before there were rooms/);
    expect(kept(a, 'arcade')).toEqual(['pinball']);
    expect(kept(a, LOBBY)).toEqual(['desk']);
  });

  it('end a journey whose end never came when the friend leaves', async () => {
    const [host, guest] = meet(await browser(), await browser());
    host.world.spawn(ball('desk'));
    await settle();
    guest.rooms.handleMessage({ type: 'world_room', room: 'arcade', go: 'leave' });
    expect(guest.keeper.away).toBe(true);
    guest.rooms.peerClosed();
    expect(guest.keeper.away).toBe(false);
    expect(guest.rules).toEqual(['leave lobby', 'arrive arcade']);
  });
});

describe('rooms, before the part that does the work is there', () => {
  it('keeps nothing more once the friend speaks of another room, and goes when it is there', async () => {
    const { createRooms: createShim } = await import('./rooms.ts');
    const { keeper, world } = alone(await browser());
    const joined: unknown[] = [];
    const shim = createShim({ keeping: { keeper, join: (part) => void joined.push(part) }, store: () => world, send: () => {}, connected: () => false, head: () => ({ x: 0, y: 1.6, z: 3 }), hands: () => [], rules: { games: () => [{ setItem: () => {} }, { snapshot: () => ({ sets: [], friend: [] }), disposed: true, list: () => [], stop: () => {}, dispose: () => {} }], arrive: () => {} }, quietly: (fill) => fill(), say: () => {} });
    expect(joined).toEqual([shim]);
    expect(shim.handleMessage({ type: 'world_hello' })).toBe(false);
    expect(shim.handleMessage({ type: 'world_room', room: LOBBY })).toBe(true);
    expect(keeper.away).toBe(false);
    expect(shim.handleMessage({ type: 'world_room', room: 'arcade', go: 'leave' })).toBe(true);
    expect(keeper.away).toBe(true);
    keeper.away = false;
    await expect(shim.ops.room_go({ room: 'arcade' })).resolves.toMatchObject({ room: { id: 'arcade', here: true } });
    expect(shim.current()).toBe('arcade');
  });
});
