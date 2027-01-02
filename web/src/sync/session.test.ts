/** Two pages, each with its own store and world, wired to each other as the data channels would. */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createJoiner } from '../protocol/chunks.ts';
import { memoryBackend } from '../store/db.ts';
import { createStore, defineKind, type Store } from '../store/store.ts';
import { RoomKeeper, savedRoomKind } from '../world/savedRoom.ts';
import { noteShell, resetRoomHealth, roomHealth } from '../world/shell.ts';
import { DEFAULT_PHYSICS } from '../world/types.ts';
import { createWorldStore } from '../world/worldStore.ts';
import type { WorldStore } from '../world/types.ts';
import type { Entry } from './ledger.ts';
import { createSession, type Session, type SyncChunk } from './session.ts';
import { createSources } from './sources.ts';

const personaKind = defineKind<Record<string, unknown>>({ name: 'persona' });
const placementKind = defineKind<Record<string, unknown>>({ name: 'placement' });
const ledgerKind = defineKind<Entry>({ name: 'ledger' });

interface Page {
  store: Store;
  keeper: RoomKeeper;
  world: WorldStore;
  session: Session | null;
}

const wire: Array<() => void> = [];
const deliver = (): void => {
  for (let i = 0; wire.length > 0 && i < 500; i++) wire.shift()!();
  expect(wire).toEqual([]);
};
const settle = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(1000);
  deliver();
};

async function makeStore(): Promise<Store> {
  const store = createStore(memoryBackend());
  for (const kind of [personaKind, placementKind, ledgerKind, savedRoomKind]) await store.collection(kind as never);
  return store;
}

/** A page as it is after a reload: what was saved, in a fresh world. */
function load(store: Store, peerId: number, send: (msg: unknown) => void): Page {
  const world = createWorldStore({ localPeerId: peerId, engines: () => ['simple', 'box3d'], send });
  const keeper = new RoomKeeper(store);
  keeper.attach(world);
  keeper.restore();
  return { store, keeper, world, session: null };
}

/** Joins the two: the world protocol first, then the comparison, as main.ts does. */
function meet(a: Store, b: Store, together = false): [Page, Page] {
  const pages: Page[] = [];
  const toWorld = (to: number) => (msg: unknown) => wire.push(() => pages[to]!.world.handleMessage(structuredClone(msg)));
  pages[0] = load(a, 0, toWorld(1));
  pages[1] = load(b, 1, toWorld(0));
  for (const page of pages) page.keeper.hold(true);
  pages.forEach((page, i) => {
    page.session = createSession({
      sources: createSources({
        store: page.store,
        isHost: () => i === 0,
        world: () => page.world,
        placed: (items) => {
          for (const item of items) page.store.opened(placementKind).put(item.key, item as never);
        },
        personas: () => {},
      }),
      ledger: page.store.opened(ledgerKind),
      replica: i === 0 ? 'a' : 'b',
      stands: () => i === 0,
      together,
      send: (chunk: SyncChunk) => wire.push(() => pages[1 - i]!.session!.receive(structuredClone(chunk))),
      onTaken: (kind) => {
        if (kind !== 'room') return;
        page.keeper.compared(i === 0);
        page.keeper.follows = i !== 0;
      },
      onHollow: (_kind, id) => noteShell('dropped', id, 'what is kept to compare'),
      onConflicts: (all) => page.keeper.differ(all.filter((c) => c.kind === 'room').map((c) => c.id), i === 0),
    });
  });
  for (const page of pages) page.world.peerOpened();
  for (const page of pages) page.session!.start();
  deliver();
  return [pages[0]!, pages[1]!];
}

const part = (...ids: Page[]): void => ids.forEach((p) => p.session?.close());
const ball = (id: string, color = '#ff0000') => ({ id, shape: { kind: 'sphere' as const, size: [0.1] as [number] }, material: { color } });
const saved = (store: Store): string[] =>
  store
    .opened(savedRoomKind)
    .all()
    .flatMap(([id, t]) => (t.gone || !t.entity ? [] : [`${id}:${t.entity?.material?.color}`]))
    .sort();
const live = (page: Page): string[] => [...page.world.entities()].map((e) => `${e.id}:${e.material?.color}`).sort();

const places = (store: Store): string[] =>
  store
    .opened(savedRoomKind)
    .all()
    .flatMap(([id, t]) => (t.entity ? [`${id}@${t.entity.pos?.join(',')}`] : []))
    .sort();
/** A hand or a gizmo carries it there: the store is told the place, and no change is said. */
const carry = (world: WorldStore, id: string, x: number): void => world.setPose(id, [x, 1, 0], [0, 0, 0, 1]);
/** A second of frames in which nothing moves. */
const rest = (page: Page, fromMs: number): void => {
  page.keeper.update(fromMs);
  page.keeper.update(fromMs + 1000);
};

/** One page alone, building. */
function alone(store: Store): WorldStore {
  return load(store, 0, () => {}).world;
}

afterEach(() => {
  wire.length = 0;
  vi.useRealTimers();
  resetRoomHealth();
  vi.restoreAllMocks();
});

describe('two copies of the room', () => {
  it('saves what is built and brings it back after a reload', async () => {
    const a = await makeStore();
    const world = alone(a);
    world.spawn(ball('one'));
    world.update('one', { material: { color: '#00ff00' } });
    expect(live(load(a, 0, () => {}))).toEqual(['one:#00ff00']);
  });

  it('adds what only one has to both, and keeps both copies when they part', async () => {
    vi.useFakeTimers();
    const [a, b] = [await makeStore(), await makeStore()];
    alone(a).spawn(ball('hosts'));
    alone(b).spawn(ball('guests'));
    const [host, guest] = meet(a, b);
    await settle();
    const both = ['guests:#ff0000', 'hosts:#ff0000'];
    expect([live(host), live(guest)]).toEqual([both, both]);
    expect([saved(a), saved(b)]).toEqual([both, both]);
    expect(host.session!.conflicts()).toEqual([]);
    part(host, guest);
  });

  it('does not bring back what one of them removed while apart', async () => {
    vi.useFakeTimers();
    const [a, b] = [await makeStore(), await makeStore()];
    alone(a).spawn(ball('one'));
    let [host, guest] = meet(a, b);
    await settle();
    part(host, guest);
    alone(a).remove('one');
    [host, guest] = meet(a, b);
    await settle();
    expect([live(host), live(guest), saved(a), saved(b)]).toEqual([[], [], [], []]);
    part(host, guest);
  });

  it('keeps each side of a change both made, until one picks', async () => {
    vi.useFakeTimers();
    const [a, b] = [await makeStore(), await makeStore()];
    alone(a).spawn(ball('one'));
    let [host, guest] = meet(a, b);
    await settle();
    part(host, guest);
    alone(a).update('one', { material: { color: '#00ff00' } });
    alone(b).update('one', { material: { color: '#0000ff' } });
    [host, guest] = meet(a, b);
    await settle();
    expect([saved(a), saved(b)]).toEqual([['one:#00ff00'], ['one:#0000ff']]);
    expect(guest.session!.conflicts().map((c) => [c.id, c.field])).toEqual([['one', 'material']]);
    guest.session!.resolve(guest.session!.conflicts(), 'mine');
    await settle();
    expect([saved(a), saved(b), live(host), live(guest)]).toEqual([['one:#0000ff'], ['one:#0000ff'], ['one:#0000ff'], ['one:#0000ff']]);
    expect([host.session!.conflicts(), guest.session!.conflicts()]).toEqual([[], []]);
    part(host, guest);
  });

  it('asks nothing about changes that cross on the way while the two are together', async () => {
    vi.useFakeTimers();
    const [a, b] = [await makeStore(), await makeStore()];
    const STEPS = 12;
    const [host, guest] = meet(a, b);
    await settle();
    host.world.spawn(ball('one'));
    await settle();
    // A rule set recolours it faster than the copies are sent, so each page writes down another colour at times.
    const color = (step: number): string => `#0000${step.toString(16).padStart(2, '0')}`;
    for (let step = 1; step <= STEPS; step++) {
      host.world.update('one', { material: { color: color(step) } });
      // What is sent takes up to 50 ms to arrive.
      await vi.advanceTimersByTimeAsync(50);
      deliver();
      await vi.advanceTimersByTimeAsync(50);
    }
    await settle();
    await settle();
    expect([host.session!.conflicts(), guest.session!.conflicts()]).toEqual([[], []]);
    expect([saved(a), saved(b), live(host), live(guest)]).toEqual(Array.from({ length: 4 }, () => [`one:${color(STEPS)}`]));
    expect(a.opened(ledgerKind).get('room/one')).toEqual(b.opened(ledgerKind).get('room/one'));
    part(host, guest);
  });

  it('leaves removed what the host takes out while the friend’s word of it is on its way', async () => {
    vi.useFakeTimers();
    const [host, guest] = meet(await makeStore(), await makeStore());
    await settle();
    // A game started over: its thing goes and comes, and the friend's page writes each one down by itself.
    for (let n = 0; n < 6; n++) {
      host.world.spawn(ball('part'));
      deliver();
      guest.session!.flush();
      host.world.remove('part');
      deliver();
      expect(live(host)).toEqual([]);
      await settle();
      expect([live(host), live(guest), saved(host.store), saved(guest.store)]).toEqual([[], [], [], []]);
      host.world.spawn(ball('part'));
      deliver();
      await settle();
      expect([live(host), live(guest), saved(host.store), saved(guest.store)]).toEqual([['part:#ff0000'], ['part:#ff0000'], ['part:#ff0000'], ['part:#ff0000']]);
      host.world.remove('part');
      deliver();
      await settle();
      expect([live(host), live(guest)]).toEqual([[], []]);
    }
  });

  it('leaves removed what came and went again before the page looked', async () => {
    vi.useFakeTimers();
    const [host, guest] = meet(await makeStore(), await makeStore());
    host.world.spawn(ball('part'));
    await settle();
    // Started over and put away at once; the friend says something of the first one meanwhile.
    guest.store.opened(ledgerKind).put('room/part', { ...guest.store.opened(ledgerKind).get('room/part')!, dead: ['older'] });
    host.world.remove('part');
    host.world.spawn(ball('part'));
    host.world.remove('part');
    const said = { t: 'state', kind: 'room', entries: { part: guest.store.opened(ledgerKind).get('room/part') } };
    host.session!.receive({ type: 'sync', id: 901, part: 0, parts: 1, data: JSON.stringify(said) });
    expect(live(host)).toEqual([]);
    deliver();
    await settle();
    expect([live(host), live(guest), saved(host.store), saved(guest.store)]).toEqual([[], [], [], []]);
  });

  it('asks nothing when a live update renews a page, and the host’s stands', async () => {
    vi.useFakeTimers();
    const [a, b] = [await makeStore(), await makeStore()];
    alone(a).spawn(ball('one'));
    let [host, guest] = meet(a, b);
    await settle();
    part(host, guest);
    // What the two copies were left with by a swap in the middle of changes.
    alone(a).update('one', { material: { color: '#00ff00' } });
    alone(b).update('one', { material: { color: '#0000ff' } });
    [host, guest] = meet(a, b, true);
    await settle();
    await settle();
    expect([host.session!.conflicts(), guest.session!.conflicts()]).toEqual([[], []]);
    expect([saved(a), saved(b)]).toEqual([['one:#00ff00'], ['one:#00ff00']]);
    part(host, guest);
  });

  it('saves where a carried set was put down, all of it', async () => {
    const a = await makeStore();
    const page = load(a, 0, () => {});
    for (const id of ['top', 'screen']) page.world.spawn({ ...ball(id), tags: ['g-desk'], pos: [0, 1, 0] });
    for (const id of ['top', 'screen']) carry(page.world, id, 7);
    // Only one of them is changed afterwards, as by a rule set that recolours it.
    page.world.update('screen', { material: { color: '#00ff00' } });
    expect(places(a)).toEqual(['screen@7,1,0', 'top@0,1,0']);
    rest(page, 0);
    expect(places(a)).toEqual(['screen@7,1,0', 'top@7,1,0']);
    expect([...load(a, 0, () => {}).world.entities()].map((e) => `${e.id}@${e.pos.join(',')}`).sort()).toEqual(['screen@7,1,0', 'top@7,1,0']);
  });

  it('gives the friend the place the host carried a thing to, and the guest writes down none of its own', async () => {
    vi.useFakeTimers();
    const [a, b] = [await makeStore(), await makeStore()];
    const [host, guest] = meet(a, b);
    await settle();
    host.world.spawn({ ...ball('one'), pos: [0, 1, 0] });
    await settle();
    // The guest's page shows it a hair beside where the host has it.
    carry(host.world, 'one', 5);
    carry(guest.world, 'one', 4.999);
    rest(host, 0);
    rest(guest, 0);
    await settle();
    await settle();
    rest(guest, 5000);
    await settle();
    expect([places(a), places(b)]).toEqual([['one@5,1,0'], ['one@5,1,0']]);
    expect([host.session!.conflicts(), guest.session!.conflicts()]).toEqual([[], []]);
    expect(a.opened(ledgerKind).get('room/one')).toEqual(b.opened(ledgerKind).get('room/one'));
    part(host, guest);
  });

  it('asks nothing about a part that was on its way as the host reloaded, only about one the guest then moved alone', async () => {
    vi.useFakeTimers();
    const [a, b] = [await makeStore(), await makeStore()];
    let [host, guest] = meet(a, b);
    await settle();
    host.world.spawn({ ...ball('gate'), pos: [0, 1, 0] });
    host.world.spawn({ ...ball('flag'), pos: [0, 1, 0] });
    await settle();
    // A script swings them. The host writes down where they are as its page goes; the guest saw them a moment before.
    for (const id of ['gate', 'flag']) {
      carry(host.world, id, 2);
      carry(guest.world, id, 1.5);
    }
    host.keeper.savePoses();
    part(host, guest);
    guest.keeper.parted();
    rest(guest, 0);
    rest(guest, 20_000);
    expect(places(b)).toEqual(['flag@0,1,0', 'gate@0,1,0']);
    // Alone, the guest carries one of them elsewhere: a change of theirs, which the host's last place did not see.
    carry(guest.world, 'flag', 7);
    rest(guest, 30_000);
    expect(places(b)).toEqual(['flag@7,1,0', 'gate@0,1,0']);
    guest.keeper.savePoses();
    [host, guest] = meet(a, b);
    await settle();
    await settle();
    expect([host, guest].map((p) => p.session!.conflicts().map((c) => `${c.id}.${c.field}`))).toEqual([['flag.pos'], ['flag.pos']]);
    expect([places(a), places(b)]).toEqual([['flag@2,1,0', 'gate@2,1,0'], ['flag@7,1,0', 'gate@2,1,0']]);
    part(host, guest);
  });

  it('does not move a thing in the live room to a saved place while the two are together', async () => {
    const a = await makeStore();
    const { world } = load(a, 0, () => {});
    world.spawn({ ...ball('one'), pos: [0, 1, 0] });
    carry(world, 'one', 5);
    const room = createSources({ store: a, isHost: () => true, world: () => world, placed: () => {}, personas: () => {} }).find((s) => s.kind === 'room')!;
    const stale = { born: a.opened(savedRoomKind).get('one')!.born, fields: { ...ball('one', '#00ff00'), id: undefined, pos: [2, 1, 0], rot: [0, 0, 0, 1] } };
    // News of what the friend's page saved: the colour is taken, the place is the live room's.
    room.write('one', stale, false, true);
    expect(world.get('one')).toMatchObject({ pos: [5, 1, 0], material: { color: '#00ff00' } });
    // Found by comparing on meeting, or picked by a player: the thing goes there.
    room.write('one', stale, false, false);
    expect(world.get('one')?.pos).toEqual([2, 1, 0]);
  });

  it('does not put a thing into the room of which only the id is known', async () => {
    const a = await makeStore();
    const { world } = load(a, 0, () => {});
    const room = createSources({ store: a, isHost: () => true, world: () => world, placed: () => {}, personas: () => {} }).find((s) => s.kind === 'room')!;
    room.write('rung', { born: 'b1', fields: {} }, false, false);
    expect(world.get('rung')).toBeUndefined();
    expect(a.opened(savedRoomKind).get('rung')).toBeUndefined();
  });

  it('shares personas and their removal, and never anything that has no source', async () => {
    vi.useFakeTimers();
    const [a, b] = [await makeStore(), await makeStore()];
    const persona = (id: string, extra = {}) => ({ id, rev: 1, name: id, instructions: '', agent: { owner: 'o', offer: 'x' }, room_tools: [], mcp: [], ...extra });
    a.opened(personaKind).put('aa', persona('aa'));
    let [host, guest] = meet(a, b);
    await settle();
    expect(b.opened(personaKind).get('aa')).toMatchObject({ name: 'aa' });
    b.opened(personaKind).put('aa', { id: 'aa', rev: 9, deleted: true });
    await settle();
    expect(a.opened(personaKind).get('aa')).toMatchObject({ deleted: true });
    part(host, guest);
    [host, guest] = meet(a, b);
    await settle();
    expect(a.opened(personaKind).get('aa')).toMatchObject({ deleted: true });
    expect(a.opened(ledgerKind).all().every(([key]) => /^(room|placement|persona)\//.test(key))).toBe(true);
    part(host, guest);
  });
});

/** What a build before 2fb87ff left behind: a thing that was removed, counted as there again with no fields. */
describe('an entity with nothing but its id', () => {
  const quiet = (): void => void vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const counts = (): number[] => {
    const { refused, dropped, repaired, replaced } = roomHealth();
    return [refused, dropped, repaired, replaced];
  };
  const shell = (store: Store, id: string, born = 'old'): void => {
    store.opened(savedRoomKind).put(id, { born, entity: { id } });
    store.opened(ledgerKind).put(`room/${id}`, { born, dead: [], fields: {} });
  };
  const shapes = (page: Page): string[] => [...page.world.entities()].map((e) => `${e.id}:${e.shape?.kind}`).sort();

  it('does not come back with a reload, and the thing itself can be made again', async () => {
    quiet();
    const a = await makeStore();
    shell(a, 'part');
    a.opened(savedRoomKind).put('placed', { born: 'p', entity: { id: 'placed', pos: [0, 1, 0], rot: [0, 0, 0, 1] } });
    alone(a).spawn(ball('other'));
    const world = alone(a);
    expect([...world.entities()].map((e) => e.id)).toEqual(['other']);
    expect(a.opened(savedRoomKind).get('part')).toEqual({ born: 'old', gone: true });
    world.spawn(ball('part'));
    expect(saved(a)).toEqual(['other:#ff0000', 'part:#ff0000']);
    expect(counts()).toEqual([0, 2, 0, 0]);
    expect(roomHealth().last.at(-1)).toMatchObject({ id: 'placed', fate: 'dropped', where: 'the saved room' });
  });

  it('leaves a bare thing that was put somewhere, as a script’s mark is', async () => {
    const a = await makeStore();
    alone(a).spawn({ id: 'mark', pos: [1, 0, 2] });
    expect([...alone(a).entities()].map((e) => `${e.id}@${e.pos.join()}`)).toEqual(['mark@1,0,2']);
    expect(counts()).toEqual([0, 0, 0, 0]);
  });

  it('is replaced by a spawn of its id, which used to fail', async () => {
    quiet();
    const a = await makeStore();
    const world = alone(a);
    world.spawn({ id: 'part' });
    expect(saved(a)).toEqual([]);
    world.spawn(ball('part'));
    expect(saved(a)).toEqual(['part:#ff0000']);
    expect(() => world.spawn(ball('part'))).toThrow(/already an entity/);
    expect(counts()).toEqual([1, 0, 0, 1]);
  });

  it('is not saved in place of the thing, which gets back what it lost', async () => {
    quiet();
    vi.useFakeTimers();
    const [a, b] = [await makeStore(), await makeStore()];
    alone(a).spawn(ball('part', '#00ff00'));
    const [host, guest] = meet(a, b);
    await settle();
    // A page from before makes the shell and the world protocol brings it here, over the real one.
    host.world.handleMessage({ type: 'world_spawn', rev: 1000, entity: { id: 'part', nid: 40000, creator: 1, owner: 1, pos: [0, 1, 0], rot: [0, 0, 0, 1] } });
    await settle();
    expect([shapes(host), shapes(guest), saved(a), saved(b)]).toEqual([['part:sphere'], ['part:sphere'], ['part:#00ff00'], ['part:#00ff00']]);
    expect(roomHealth().repaired).toBe(1);
    part(host, guest);
  });

  it('counts as removed for both, and neither page makes it', async () => {
    quiet();
    vi.useFakeTimers();
    const [a, b] = [await makeStore(), await makeStore()];
    alone(a).spawn(ball('real'));
    // The host has only the entry, the friend also the saved shell.
    a.opened(ledgerKind).put('room/part', { born: 'old', dead: [], fields: {} });
    shell(b, 'part');
    const [host, guest] = meet(a, b);
    await settle();
    expect([shapes(host), shapes(guest), saved(a), saved(b)]).toEqual([['real:sphere'], ['real:sphere'], ['real:#ff0000'], ['real:#ff0000']]);
    for (const store of [a, b]) expect(store.opened(ledgerKind).get('room/part')).toEqual({ born: 'old', dead: ['old'], fields: {} });
    expect(host.session!.conflicts()).toEqual([]);
    part(host, guest);
  });

  it('gives way to the thing itself where the friend still has it', async () => {
    quiet();
    vi.useFakeTimers();
    const [a, b] = [await makeStore(), await makeStore()];
    shell(a, 'part');
    alone(b).spawn(ball('part', '#0000ff'));
    const [host, guest] = meet(a, b);
    await settle();
    expect([shapes(host), shapes(guest), saved(a), saved(b)]).toEqual([['part:sphere'], ['part:sphere'], ['part:#0000ff'], ['part:#0000ff']]);
    expect(host.session!.conflicts()).toEqual([]);
    part(host, guest);
  });

  it('that was filled by hand stays, though the friend knows the one before it as removed', async () => {
    vi.useFakeTimers();
    const [a, b] = [await makeStore(), await makeStore()];
    // The shell stood under the born of a removed thing, and an agent gave it its shape back.
    a.opened(savedRoomKind).put('part', { born: 'old', entity: { ...ball('part', '#00ff00'), pos: [1, 1, 1], rot: [0, 0, 0, 1] } });
    a.opened(ledgerKind).put('room/part', { born: 'old', dead: [], fields: {} });
    b.opened(ledgerKind).put('room/part', { born: 'old', dead: ['old'], fields: {} });
    const [host, guest] = meet(a, b);
    await settle();
    expect([live(host), live(guest), saved(a), saved(b)]).toEqual([['part:#00ff00'], ['part:#00ff00'], ['part:#00ff00'], ['part:#00ff00']]);
    expect(a.opened(savedRoomKind).get('part')!.born).not.toBe('old');
    part(host, guest);
    // And through the next reload of both.
    const [again, friend] = meet(a, b);
    await settle();
    expect([live(again), live(friend)]).toEqual([['part:#00ff00'], ['part:#00ff00']]);
    part(again, friend);
  });

  it('is not made of a place alone that the friend keeps', async () => {
    quiet();
    vi.useFakeTimers();
    const [a, b] = [await makeStore(), await makeStore()];
    b.opened(ledgerKind).put('room/part', { born: 'x', dead: [], fields: { pos: { value: [2, 0, 2], v: { b: 1 } }, rot: { value: [0, 0, 0, 1], v: { b: 1 } } } });
    const [host, guest] = meet(a, b);
    await settle();
    expect([live(host), live(guest), saved(a)]).toEqual([[], [], []]);
    expect(roomHealth().refused).toBeGreaterThan(0);
    part(host, guest);
  });
});

describe('what a page writes down while it sets itself up', () => {
  const physics = (store: Store) => store.opened(savedRoomKind).get('~physics')?.physics?.gravity;

  it('is not a change: a new friend’s page does not hold the physics every world starts with against the host’s', async () => {
    vi.useFakeTimers();
    const [a, b] = [await makeStore(), await makeStore()];
    alone(a).setPhysics({ engine: 'simple', gravity: [0, -3, 0] });
    // The friend's page carries its empty room over to a world for the guest, physics and all.
    alone(b).setPhysics(structuredClone(DEFAULT_PHYSICS));
    expect(physics(b)).toBeUndefined();
    const [host, guest] = meet(a, b);
    await settle();
    expect([host.session!.conflicts(), guest.session!.conflicts()]).toEqual([[], []]);
    expect([host.world.physics.gravity, guest.world.physics.gravity, physics(a), physics(b)]).toEqual([[0, -3, 0], [0, -3, 0], [0, -3, 0], [0, -3, 0]]);
    part(host, guest);
    // Chosen by a player after another was kept, the first physics are written down like any other.
    const world = alone(a);
    world.setPhysics(structuredClone(DEFAULT_PHYSICS));
    expect(physics(a)).toEqual(DEFAULT_PHYSICS.gravity);
  });

  it('the host goes on saving a thing the two differ in, and has it after a reload', async () => {
    vi.useFakeTimers();
    const [a, b] = [await makeStore(), await makeStore()];
    alone(a).spawn(ball('one'));
    let [host, guest] = meet(a, b);
    await settle();
    part(host, guest);
    alone(a).update('one', { material: { color: '#00ff00' } });
    alone(b).update('one', { material: { color: '#0000ff' } });
    [host, guest] = meet(a, b);
    await settle();
    expect(host.session!.conflicts()).toHaveLength(1);
    // Nobody picks, and the game goes on.
    host.world.update('one', { material: { color: '#ffffff' }, label: { text: 'Score 3' } });
    await settle();
    expect([saved(a), saved(b)]).toEqual([['one:#ffffff'], ['one:#0000ff']]);
    expect(host.session!.conflicts().map((c) => [c.field, c.mine, c.theirs])).toEqual([['material', { color: '#ffffff' }, { color: '#0000ff' }]]);
    part(host, guest);
    const after = alone(a).get('one')!;
    expect([after.material, after.label]).toEqual([{ color: '#ffffff' }, { text: 'Score 3' }]);
  });

  it('strips audio_zone from room entries sent to an N-1 peer while preserving it locally', async () => {
    vi.useFakeTimers();
    const store = await makeStore();
    const world = alone(store);
    world.spawn({
      id: 'booth',
      shape: { kind: 'cylinder', size: [1, 2] },
      audio_zone: { profile: 'muffled', gain: 0.2 },
    });
    const sent: SyncChunk[] = [];
    const session = createSession({
      sources: createSources({
        store,
        isHost: () => true,
        world: () => world,
        placed: () => {},
        personas: () => {},
      }),
      ledger: store.opened(ledgerKind),
      replica: 'a',
      stands: () => true,
      send: (chunk) => sent.push(chunk),
    });
    session.start();
    // Simulate an N-1 peer hello without audio_zones: true.
    const oldHello = JSON.stringify({ t: 'hello', v: 1, kinds: ['room'] });
    session.receive({ type: 'sync', id: 1, part: 0, parts: 1, data: oldHello });
    await settle();
    const stateChunks = sent.slice(1).map((c) => JSON.parse(c.data) as { t: string; entries?: Record<string, { fields: Record<string, unknown> }> });
    const roomState = stateChunks.find((m) => m.t === 'state');
    expect(roomState?.entries?.booth?.fields).toBeDefined();
    expect(roomState?.entries?.booth?.fields).not.toHaveProperty('audio_zone');
    expect(store.opened(savedRoomKind).get('booth')?.entity?.audio_zone).toEqual({ profile: 'muffled', gain: 0.2 });
    session.close();
  });

  it('strips only mute_mic from room entries sent to a peer with audio_zones but without audio_zones_mic', async () => {
    vi.useFakeTimers();
    const store = await makeStore();
    const world = alone(store);
    world.spawn({
      id: 'booth',
      shape: { kind: 'cylinder', size: [1, 2] },
      audio_zone: { profile: 'muffled', gain: 0, mute_mic: true },
    });
    const sent: SyncChunk[] = [];
    const session = createSession({
      sources: createSources({
        store,
        isHost: () => true,
        world: () => world,
        placed: () => {},
        personas: () => {},
      }),
      ledger: store.opened(ledgerKind),
      replica: 'a',
      stands: () => true,
      send: (chunk) => sent.push(chunk),
    });
    session.start();
    const midHello = JSON.stringify({ t: 'hello', v: 1, kinds: ['room'], audio_zones: true });
    session.receive({ type: 'sync', id: 1, part: 0, parts: 1, data: midHello });
    await settle();
    const stateChunks = sent.slice(1).map((c) => JSON.parse(c.data) as { t: string; entries?: Record<string, { fields: Record<string, { value?: unknown }> }> });
    const roomState = stateChunks.find((m) => m.t === 'state');
    expect(roomState?.entries?.booth?.fields?.audio_zone?.value).toEqual({ profile: 'muffled', gain: 0 });
    expect(store.opened(savedRoomKind).get('booth')?.entity?.audio_zone).toEqual({ profile: 'muffled', gain: 0, mute_mic: true });
    session.close();
  });
});

describe('a room of thousands', () => {
  const MANY = 5000;
  const filled = async (): Promise<Store> => {
    const store = await makeStore();
    const page = load(store, 0, () => {});
    for (let i = 0; i < MANY; i++) page.world.spawn({ id: `e${i}`, shape: { kind: 'box', size: [1, 1, 1] } });
    return store;
  };

  it('goes over in more than one message, and is one comparison', async () => {
    const [a, b] = [await filled(), await makeStore()];
    const states: Array<{ more?: true; count: number }> = [];
    let taken = 0;
    const joiner = createJoiner();
    const host = createSession({
      sources: createSources({ store: a, isHost: () => true, world: () => load(a, 0, () => {}).world, placed: () => {}, personas: () => {} }),
      ledger: a.opened(ledgerKind),
      replica: 'a',
      send: (chunk) => {
        const message = joiner.take(chunk) as { t: string; kind?: string; more?: true; entries: object } | null;
        if (message?.t === 'state' && message.kind === 'room') states.push({ ...(message.more ? { more: true } : {}), count: Object.keys(message.entries).length });
        guest.receive(structuredClone(chunk));
      },
    });
    const there = load(b, 1, () => {});
    const guest: Session = createSession({
      sources: createSources({ store: b, isHost: () => false, world: () => there.world, placed: () => {}, personas: () => {} }),
      ledger: b.opened(ledgerKind),
      replica: 'b',
      send: () => {},
      onTaken: (kind) => {
        if (kind === 'room') taken++;
      },
    });
    host.receive({ type: 'sync', id: 1, part: 0, parts: 1, data: JSON.stringify({ t: 'hello', v: 1, kinds: ['room'] }) });
    expect(states).toEqual([{ more: true, count: 4096 }, { count: MANY - 4096 }]);
    expect(taken).toBe(1);
    expect(b.opened(savedRoomKind).all()).toHaveLength(MANY);
    host.close();
    guest.close();
  });
});
