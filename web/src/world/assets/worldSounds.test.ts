import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssetMeta } from './assetCache.ts';
import { createWorldStore, restoreWorld, snapshotWorld } from '../worldStore.ts';
import type { WorldStore } from '../types.ts';
import { WorldSounds } from './worldSounds.ts';
import { roomPlaying } from '../../ui/roomPlaying.ts';

const HASH = 'a'.repeat(64);

class FakeParam {
  value = 0;
  setTargetAtTime(v: number): void {
    this.value = v;
  }
}
class FakeNode {
  gain = new FakeParam();
  positionX = new FakeParam();
  positionY = new FakeParam();
  positionZ = new FakeParam();
  refDistance = 0;
  loop = false;
  offset = -1;
  stopped = false;
  connected = true;
  onended: (() => void) | null = null;
  constructor(readonly context: FakeContext) {}
  connect<T>(to: T): T {
    return to;
  }
  disconnect(): void {
    this.connected = false;
  }
  start(_when: number, offset: number): void {
    this.offset = offset;
    this.context.sources.push(this);
  }
  stop(): void {
    this.stopped = true;
  }
}
class FakeContext {
  state = 'running';
  currentTime = 0;
  destination = {};
  sources: FakeNode[] = [];
  panners: FakeNode[] = [];
  createDynamicsCompressor = () => new FakeNode(this);
  createBufferSource = () => new FakeNode(this);
  createGain = () => new FakeNode(this);
  createPanner = () => {
    const node = new FakeNode(this);
    this.panners.push(node);
    return node;
  };
  decodeAudioData = vi.fn(async () => ({ duration: 2 }));
  /** Sounding now. */
  get heard(): FakeNode[] {
    return this.sources.filter((s) => !s.stopped);
  }
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

let ctx: FakeContext;
let unlocked: boolean;
let time: number;
let store: WorldStore;
let sounds: WorldSounds;
let position: { x: number; y: number; z: number };
let broken: ReturnType<typeof vi.fn>;

function make(world: WorldStore): WorldSounds {
  return new WorldSounds({
    store: world,
    assets: {
      meta: () => ({}) as AssetMeta,
      read: async () => new Uint8Array(4),
      subscribe: () => () => {},
      reportBroken: broken as never,
    },
    context: () => (unlocked ? (ctx as unknown as AudioContext) : null),
    positionOf: () => position,
    hrtf: false,
    now: () => time,
  });
}

const makeStore = (): WorldStore => createWorldStore({ localPeerId: 0, engines: () => ['none'], send: () => {} });

beforeEach(() => {
  ctx = new FakeContext();
  unlocked = true;
  time = 0;
  position = { x: 1, y: 2, z: 3 };
  broken = vi.fn();
  store = makeStore();
  sounds = make(store);
});
afterEach(() => sounds.dispose());

describe('world sounds', () => {
  it('play on spawn only with autoplay, where the entity is', async () => {
    store.spawn({ id: 'quiet', sound: { asset: HASH } });
    store.spawn({ id: 'loud', sound: { asset: HASH, autoplay: true, volume: 0.5, ref_distance: 3 } });
    await settle();
    expect(sounds.playingIds).toEqual(['loud']);
    expect(ctx.panners[0]).toMatchObject({ refDistance: 3, positionX: { value: 1 }, positionZ: { value: 3 } });
    position = { x: 5, y: 2, z: 3 };
    sounds.update();
    expect(ctx.panners[0].positionX.value).toBe(5);
    ctx.sources[0].onended!();
    expect(sounds.playingIds).toEqual([]);
    expect(ctx.sources[0].connected).toBe(false);
  });

  it('turn the friend’s PC sound down for a single sound while it plays, and never for a loop', async () => {
    store.spawn({ id: 'music', sound: { asset: HASH, autoplay: true, loop: true } });
    await settle();
    expect(sounds.playingIds).toEqual(['music']);
    // A loop goes on for as long as the game does: with it counted, the friend's PC was never heard.
    expect(roomPlaying()).toBeNull();
    store.spawn({ id: 'hit', sound: { asset: HASH, autoplay: true } });
    await settle();
    expect(roomPlaying()).toBe('a sound of the room');
    ctx.sources[1].onended!();
    expect(sounds.playingIds).toEqual(['music']);
    expect(roomPlaying()).toBeNull();
  });

  it('start and stop by events', async () => {
    store.spawn({ id: 's', sound: { asset: HASH } });
    store.emit({ name: 'play', id: 's' }, true);
    await settle();
    expect(ctx.heard).toHaveLength(1);
    store.emit({ name: 'play', id: 's' }, true);
    expect(ctx.heard).toHaveLength(1);
    expect(ctx.sources).toHaveLength(2);
    store.emit({ name: 'stop', id: 's' }, true);
    expect(ctx.heard).toHaveLength(0);
    expect(ctx.decodeAudioData).toHaveBeenCalledTimes(1);
  });

  it('wait for the player to unlock audio: loops play then, late single sounds do not', async () => {
    unlocked = false;
    store.spawn({ id: 'loop', sound: { asset: HASH, autoplay: true, loop: true } });
    store.spawn({ id: 'once', sound: { asset: HASH, autoplay: true } });
    await settle();
    sounds.update();
    expect(ctx.sources).toHaveLength(0);
    time = 60_000;
    unlocked = true;
    sounds.update();
    await settle();
    expect(sounds.playingIds).toEqual(['loop']);
  });

  it('end with their entity, and change with it', async () => {
    store.spawn({ id: 's', sound: { asset: HASH, autoplay: true, loop: true } });
    await settle();
    store.update('s', { sound: { asset: HASH, autoplay: true, loop: true, volume: 0.1 } });
    expect(ctx.sources).toHaveLength(1);
    store.update('s', { sound: null });
    expect(ctx.heard).toHaveLength(0);
    store.update('s', { sound: { asset: HASH, autoplay: true, loop: true } });
    await settle();
    expect(ctx.heard).toHaveLength(1);
    store.remove('s');
    expect(ctx.heard).toHaveLength(0);
    expect(sounds.playingIds).toEqual([]);
  });

  it('do not replay single sounds of a world that is taken over', async () => {
    const from = makeStore();
    from.spawn({ id: 'once', sound: { asset: HASH, autoplay: true } });
    from.spawn({ id: 'loop', sound: { asset: HASH, autoplay: true, loop: true } });
    restoreWorld(store, snapshotWorld(from));
    await settle();
    expect(sounds.playingIds).toEqual(['loop']);
    // Afterwards everything is as usual, also right after a clear.
    store.clear();
    store.spawn({ id: 'new', sound: { asset: HASH, autoplay: true } });
    await settle();
    expect(sounds.playingIds).toEqual(['new']);
  });

  it('bring a friend who takes the world over to the loops that are heard here', async () => {
    // Two stores wired to each other; the one with the world hands it over.
    const queues: Record<number, unknown[]> = { 0: [], 1: [] };
    const theirs = createWorldStore({ localPeerId: 1, engines: () => ['none'], send: (m) => queues[0].push(m) });
    const mine = createWorldStore({
      localPeerId: 0,
      engines: () => ['none'],
      send: (m) => queues[1].push(m),
      joinEvents: () => sounds.joinEvents(),
    });
    sounds.dispose();
    sounds = make(mine);
    mine.spawn({ id: 'stopped', sound: { asset: HASH, autoplay: true, loop: true } });
    mine.spawn({ id: 'started', sound: { asset: HASH, loop: true } });
    mine.spawn({ id: 'usual', sound: { asset: HASH, autoplay: true, loop: true } });
    mine.spawn({ id: 'once', sound: { asset: HASH } });
    mine.emit({ name: 'stop', id: 'stopped' });
    mine.emit({ name: 'play', id: 'started' });
    mine.emit({ name: 'play', id: 'once' });
    await settle();
    ctx.currentTime = 5;
    expect(sounds.joinEvents()).toEqual([
      { name: 'stop', id: 'stopped' },
      { name: 'play', id: 'started', data: { at_s: 5 } },
      { name: 'play', id: 'usual', data: { at_s: 5 } },
    ]);

    const theirSounds = make(theirs);
    const before = ctx.sources.length;
    mine.peerOpened();
    theirs.peerOpened();
    for (let i = 0; i < 10; i++) {
      for (const m of queues[0].splice(0)) mine.handleMessage(m);
      for (const m of queues[1].splice(0)) theirs.handleMessage(m);
    }
    await settle();
    expect(theirSounds.playingIds.sort()).toEqual(['started', 'usual']);
    // 2 s long, so 1 s into the third time, as here.
    expect(ctx.sources.slice(before).filter((s) => !s.stopped).map((s) => s.offset)).toEqual([1, 1]);
    theirSounds.dispose();
  });

  it('keep exactly the running loops through a live update', async () => {
    store.spawn({ id: 'stopped', sound: { asset: HASH, autoplay: true, loop: true } });
    store.spawn({ id: 'started', sound: { asset: HASH, loop: true } });
    store.emit({ name: 'stop', id: 'stopped' }, true);
    store.emit({ name: 'play', id: 'started' }, true);
    await settle();
    ctx.currentTime = 5; // 2 s long, so 1 s into the third time
    const snapshot = sounds.snapshot();
    expect(snapshot).toEqual([{ id: 'started', at_s: 5 }]);
    sounds.dispose();
    sounds = make(store);
    sounds.restore(snapshot);
    await settle();
    expect(sounds.playingIds).toEqual(['started']);
    expect(ctx.heard.at(-1)!.offset).toBe(1);
  });

  it('are limited in number', async () => {
    for (let i = 0; i < 20; i++) store.spawn({ id: `s${i}`, sound: { asset: HASH, autoplay: true, loop: true } });
    await settle();
    expect(sounds.playingIds).toHaveLength(16);
    expect(sounds.playingIds).not.toContain('s0');
  });

  it('report what the browser cannot decode, once', async () => {
    ctx.decodeAudioData.mockRejectedValue(new Error('nope'));
    store.spawn({ id: 's', sound: { asset: HASH, autoplay: true, loop: true } });
    await settle();
    sounds.update();
    await settle();
    expect(broken).toHaveBeenCalledTimes(1);
    expect(ctx.decodeAudioData).toHaveBeenCalledTimes(1);
  });
});
