/** A game that is a script, as an agent writes one after the tool's text, through reloads of the page. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { QuatTuple, Vec3Tuple } from '../../protocol/packets.ts';
import type { WorldStore } from '../types.ts';
import { createWorldStore } from '../worldStore.ts';
import { createInlineSandbox } from './fakeSandbox.testhelper.ts';
import { readMade, readRest, toRest, type Resumable } from './resumed.ts';
import { createRulesHost } from './rulesHost.ts';
import type { RuleSetInfo, RulesHost, RulesSnapshot } from './types.ts';

const GAME = `
const parts = [
  { id: 'post', pos: [0, 0.5, -1], shape: { kind: 'box', size: [0.1, 1, 0.1] }, material: { color: '#884400' }, body: { type: 'fixed' }, tags: ['g-game'] },
  { id: 'gate', pos: [1, 0.5, -1], shape: { kind: 'box', size: [0.3, 0.3, 0.05] }, body: { type: 'kinematic' }, tags: ['g-game'] },
  { id: 'score', pos: [0, 1.5, -1], label: { text: 'Score 0' }, tags: ['g-game'] },
];
for (const part of parts) await world.spawn(part);
const from = world.get('gate').pos;
world.on('tick', ({ time }) => world.setPose('gate', [from[0] + 0.5 * Math.sin(time * 6), from[1], from[2]]));
world.on('point', async () => {
  world.vars.score += 1;
  await world.update('score', { label: { text: 'Score ' + world.vars.score } });
});`;

let clock = 0;
let store: WorldStore;
let host: RulesHost;
/** As the runtime does it: a driven thing is where its script put it one frame later. */
let driven: Array<[string, Vec3Tuple, QuatTuple]> = [];

function nextTask(): Promise<void> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(0);
  });
}

function makeHost(): RulesHost {
  return createRulesHost({
    store,
    drive: (id, pos, rot) => {
      if (!store.get(id)) return false;
      driven.push([id, [...pos] as Vec3Tuple, [...rot] as QuatTuple]);
      return true;
    },
    players: () => ({ local: { peer_id: 0 }, remote: null }),
    say: () => undefined,
    createSandbox: createInlineSandbox,
    peerReady: () => false,
    now: () => clock,
  });
}

async function live(seconds: number, each?: () => void): Promise<void> {
  for (let i = 0; i < Math.round(seconds * 100); i++) {
    clock += 10;
    for (const [id, pos, rot] of driven.splice(0)) store.setPose(id, pos, rot);
    host.update(clock);
    each?.();
    await nextTask();
  }
}

/** The page goes and comes back: the sets as they were kept, in a host that knows nothing else. */
async function reload(change: (kept: RulesSnapshot) => void = () => undefined): Promise<void> {
  const kept = JSON.parse(JSON.stringify(host.snapshot())) as RulesSnapshot;
  host.dispose();
  driven = [];
  change(kept);
  host = makeHost();
  host.restore(kept, { reloaded: true });
  await live(0.5);
}

/** The middle of the way the gate goes, over more than one swing. */
async function middle(): Promise<number> {
  let [low, high] = [Infinity, -Infinity];
  await live(1.3, () => {
    const x = store.get('gate')!.pos[0];
    low = Math.min(low, x);
    high = Math.max(high, x);
  });
  expect(high - low).toBeGreaterThan(0.8);
  return (low + high) / 2;
}

const game = (): RuleSetInfo => host.list().find((s) => s.name === 'game')!;

beforeEach(async () => {
  clock = 1000;
  driven = [];
  store = createWorldStore({ localPeerId: 0, engines: () => ['none', 'simple'], send: () => undefined });
  host = makeHost();
  await host.load({ name: 'game', script: GAME, vars: { score: 0 } });
  await live(0.3);
});
afterEach(() => host.dispose());

describe('a game that builds itself, after a reload', () => {
  it('runs again and leaves its things as they were', async () => {
    store.emit({ name: 'point' });
    await live(0.2);
    store.update('post', { pos: [2, 0.5, 3], material: { color: '#00ff00' } });
    for (let i = 0; i < 3; i++) {
      await reload();
      expect(game()).toMatchObject({ state: 'running', vars: { score: 1 } });
      expect(store.get('post')).toMatchObject({ pos: [2, 0.5, 3], material: { color: '#00ff00' } });
      expect(store.get('score')!.label!.text).toBe('Score 1');
      expect(store.size).toBe(3);
    }
    // It still counts.
    store.emit({ name: 'point' });
    await live(0.2);
    expect(store.get('score')!.label!.text).toBe('Score 2');
  });

  it('moves what it moved about the same place, wherever that stood when the page went', async () => {
    const before = await middle();
    expect(before).toBeCloseTo(1, 1);
    for (const wait of [0.13, 0.31, 0.47]) {
      // Somewhere along its way.
      await live(wait);
      await reload();
      expect(await middle()).toBeCloseTo(before, 1);
    }
  });

  it('makes again what was removed since', async () => {
    store.remove('post');
    await reload();
    expect(game().state).toBe('running');
    expect(store.get('post')).toMatchObject({ pos: [0, 0.5, -1] });
  });

  it('runs again when a build before this one kept it, by the tag of its things', async () => {
    await reload((kept) => {
      for (const set of kept.sets) {
        delete set.made;
        delete set.rest;
      }
    });
    expect(game().state).toBe('running');
    expect(store.size).toBe(3);
  });

  it('still fails on an id that something else has', async () => {
    host.unload('game');
    // The game's things are left, and are nobody's now.
    await expect(host.load({ name: 'game', script: GAME, vars: { score: 0 } })).rejects.toThrow(/already an entity "post"/);
  });
});

describe('what a script moved, put back before it starts over', () => {
  const NO_TURN: QuatTuple = [0, 0, 0, 1];
  const room = (things: Record<string, Vec3Tuple>) => {
    const entities = new Map(Object.entries(things).map(([id, pos]) => [id, { id, pos, rot: NO_TURN }]));
    const updates: string[] = [];
    return {
      updates,
      entities: () => entities.values() as never,
      get: (id: string) => entities.get(id) as never,
      update(id: string, patch: { pos?: Vec3Tuple | null }) {
        updates.push(id);
        entities.get(id)!.pos = patch.pos!;
      },
    };
  };
  const set = (rest: Resumable['rest']): Resumable => ({ made: new Set(), before: new Set(), rest });
  /** The gate stood at x = 1 when its post, which stands for the set, was at x = 0. */
  const rest = (): Resumable['rest'] => new Map([['gate', { pos: [1, 0, 0], rot: NO_TURN, anchor: { id: 'post', pos: [0, 0, 0], rot: NO_TURN } }]]);

  it('goes where it stood', () => {
    const world = room({ post: [0, 0, 0], gate: [1.3, 0, 0] });
    toRest(set(rest()), world);
    expect(world.get('gate')).toMatchObject({ pos: [1, 0, 0] });
  });

  it('goes along with a set that was carried, where its script followed the set', () => {
    // The set is 5 m further and the gate went with it.
    const world = room({ post: [5, 0, 0], gate: [6.2, 0, 0] });
    toRest(set(rest()), world);
    expect(world.get('gate')).toMatchObject({ pos: [6, 0, 0] });
  });

  it('stays behind where its script wrote the place down once', () => {
    const world = room({ post: [5, 0, 0], gate: [0.8, 0, 0] });
    toRest(set(rest()), world);
    expect(world.get('gate')).toMatchObject({ pos: [1, 0, 0] });
  });

  it('says nothing about a thing that stands there already, or is gone', () => {
    const world = room({ post: [0, 0, 0], gate: [1, 0, 0] });
    const kept = rest();
    kept.set('ghost', { pos: [0, 0, 0], rot: NO_TURN });
    toRest(set(kept), world);
    expect(world.updates).toEqual([]);
  });

  it('reads only what is well formed of what was kept', () => {
    expect([...readMade(['a', 3, null, 'b'])]).toEqual(['a', 'b']);
    expect([...readMade('a')]).toEqual([]);
    expect([...readRest([['a', [0, 0, 0], NO_TURN], ['b', [0, 0], NO_TURN], 'c', ['d', [1, 2, 3], NO_TURN, { id: 'e', pos: [0, 0, 0], rot: NO_TURN }]]).keys()]).toEqual(['a', 'd']);
  });
});
