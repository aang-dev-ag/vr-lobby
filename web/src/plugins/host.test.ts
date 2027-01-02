import * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryBackend } from '../store/db.ts';
import { createStore } from '../store/store.ts';
import { portalTarget } from '../world/rooms/roomIds.ts';
import { createWorldStore } from '../world/worldStore.ts';
import type { PluginContext, PluginEnvironment, PluginEnvironmentContext, PluginModule } from './api.ts';
import type { Controllers } from '../scene/controllers.ts';
import { createFileStore, memoryShelf } from '../files/store.ts';
import type { PickedFile } from './bundle.ts';
import { createGuard } from './guard.ts';
import { createPluginsHost, type HostParts } from './host.ts';
import { pluginKind } from './kept.ts';
import type { OfferState, PluginOffer, PluginSharing } from './sharing.ts';

const file = (text: string, path = 'tv.js'): PickedFile[] => [{ path, blob: new Blob([text]) }];
const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};
const box = () => {
  const kept = new Map<string, string>();
  return { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) };
};

/** The sharing of files as plugins see it, with the friend's side done by hand. */
function fakeSharing() {
  const offers = new Map<string, PluginOffer>();
  const states = new Map<string, OfferState>();
  let changed = (): void => undefined;
  let receiver: Parameters<PluginSharing['receiver']>[1] | null = null;
  const say = (key: string, state: Partial<OfferState>): void => {
    states.set(key, { state: 'offered', problem: '', received: 0, total: 1, ...state });
    changed();
  };
  const sharing: PluginSharing = {
    async offer(offer) {
      offers.set(offer.key, offer);
      say(offer.key, { state: 'offered' });
    },
    withdraw: (_, key) => void offers.delete(key),
    stateOf: (_, key) => states.get(key) ?? null,
    subscribe: (fn) => ((changed = fn), () => undefined),
    receiver: (_, given) => ((receiver = given), () => undefined),
  };
  return { sharing, offers, say, friend: () => receiver! };
}

/** A lobby; what a script's text runs to is in `modules`. */
async function lobby(given: Partial<HostParts> = {}, sharing?: PluginSharing) {
  const modules = new Map<string, unknown>();
  let room = 'lobby';
  const world = createWorldStore({ localPeerId: 0, engines: () => ['simple'], send: () => {} });
  const scene = new THREE.Scene();
  const surroundings = new THREE.Group();
  scene.add(surroundings);
  const said: string[] = [];
  const parts = {
    kept: await createStore(memoryBackend()).collection(pluginKind),
    keys: box(),
    guard: createGuard(box()),
    files: createFileStore(memoryShelf()),
    run: async (_files: unknown, main: Blob) => ({ default: modules.get(await main.text()) }),
    ...given,
  } as Required<HostParts>;
  const page = {
    session: { connected: false, localPeerId: 0, remotePeerId: 1, isHost: true, localName: 'A', friendName: 'Bo', send: () => {}, say: () => {} },
    stage: { scene, surroundings, controllers: null as Controllers | null, getListenerPose: () => ({ pos: new THREE.Vector3(0, 1.6, 0), forward: new THREE.Vector3(0, 0, -1) }) },
    rooms: () => ({ current: () => room, ops: { room_go: async ({ room: to }: { room: string }) => void (room = to.toLowerCase().replace(/ /g, '-')) } }) as never,
    world: () => world,
    line: { queued: () => null, drained: async () => {} },
    audio: async () => ({}) as AudioContext,
    say: (text: string) => void said.push(text),
    changed: vi.fn(),
    screensChanged: vi.fn(),
    arrived: vi.fn(),
    ...(sharing ? { sharing: Promise.resolve(sharing) } : {}),
  };
  const host = await createPluginsHost(page, parts);
  const cards = () => host.view().plugins;
  const frame = async (): Promise<void> => {
    host.frame(0.014, performance.now());
    await settle();
    host.frame(0.014, performance.now());
  };
  return { host, parts, page, modules, world, scene, surroundings, controllers: page.stage.controllers!, said, cards, frame, enter: (id: string) => (room = id) };
}

const plugin = (id: string, more: Partial<PluginModule> = {}): PluginModule => ({ apiVersion: 1, id, name: id.toUpperCase(), activate() {}, ...more });
const withRoom = (id: string, name: string, environment: PluginEnvironment, seen?: (ctx: PluginContext) => void): PluginModule =>
  plugin(id, {
    activate(ctx) {
      ctx.rooms.register({ name, environment });
      seen?.(ctx);
    },
  });

beforeEach(() => void vi.spyOn(console, 'error').mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

describe('the list', () => {
  it('runs what is added, and a newer file of it in its place', async () => {
    const l = await lobby();
    const stopped = vi.fn();
    l.modules.set('v1', plugin('tv', { name: 'One', deactivate: stopped }));
    l.modules.set('v2', plugin('tv', { name: 'Two' }));
    expect(await l.host.add(file('v1'))).toBe(true);
    await settle();
    expect(l.cards()).toMatchObject([{ id: 'tv', name: 'One', state: 'on', share: null, files: 1 }]);
    const [old] = l.parts.kept.get('tv')!.files;
    await l.host.add([...file('v2'), { path: 'sky.png', blob: new Blob(['sky']) }]);
    await settle();
    expect(l.cards()).toMatchObject([{ id: 'tv', name: 'Two', state: 'on', files: 2 }]);
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(await l.parts.files.has(old!.hash)).toBe(false);
    await l.host.add([...file('v2'), { path: 'sky.png', blob: new Blob(['sky']) }]);
    expect(l.host.view().note).toMatch(/already/);

    const [now] = l.parts.kept.get('tv')!.files;
    l.host.remove('tv');
    await settle();
    expect(l.cards()).toEqual([]);
    expect(await l.parts.files.has(now!.hash)).toBe(false);
  });

  it('says why one does not load, and the others run all the same', async () => {
    const l = await lobby();
    let fail = true;
    l.modules.set('bad', plugin('tv', { activate: () => (fail ? Promise.reject(new Error('no television')) : undefined) }));
    l.modules.set('good', plugin('golf'));
    await l.host.add(file('bad'));
    await l.host.add(file('good'));
    await settle();
    expect(l.cards()).toMatchObject([{ state: 'failed', problem: 'no television' }, { state: 'on' }]);
    fail = false;
    l.host.retry('tv');
    await settle();
    expect(l.cards()[0]).toMatchObject({ state: 'on', problem: '' });
    expect(await l.host.add(file('none'))).toBe(false);
    expect(l.host.view().note).toMatch(/no default export/);
  });

  it('leaves off what hung the page before, until it is switched on by hand', async () => {
    const storage = box();
    const first = await lobby();
    first.modules.set('v1', plugin('tv'));
    await first.host.add(file('v1'));
    createGuard(storage).begin('tv');
    const l = await lobby({ guard: createGuard(storage), kept: first.parts.kept, files: first.parts.files });
    l.modules.set('v1', plugin('tv'));
    await settle();
    expect(l.cards()[0]!.state).toBe('hung');
    l.host.setOn('tv', true);
    await settle();
    expect(l.cards()[0]!.state).toBe('on');
    l.host.setOn('tv', false);
    expect(l.cards()[0]!.state).toBe('off');
    expect(JSON.parse(l.parts.keys.getItem('vr-lobby.plugins.off')!)).toEqual(['tv']);
  });
});

describe('sharing with the friend', () => {
  it('offers what the player shares, and from then on each newer file of it', async () => {
    const { sharing, offers, say } = fakeSharing();
    const l = await lobby({}, sharing);
    l.modules.set('v1', plugin('tv'));
    l.modules.set('v2', plugin('tv'));
    await l.host.add(file('v1'));
    await settle();
    expect(offers.size).toBe(0);
    expect(l.cards()[0]).toMatchObject({ share: 'first', friend: '' });
    await l.host.share('tv');
    expect(offers.get('tv')).toMatchObject({ kind: 'plugin', key: 'tv', name: 'TV', files: [{ path: 'tv.js', size: 2 }] });
    expect(l.cards()[0]).toMatchObject({ share: null, friend: 'Bo is asked when you are together' });
    say('tv', { state: 'declined' });
    expect(l.cards()[0]).toMatchObject({ share: 'again', friend: 'Bo said no to it' });
    say('tv', { state: 'downloading', received: 1, total: 2 });
    expect(l.cards()[0]!.friend).toBe('Bo is getting it: 50%');
    const before = offers.get('tv')!.files[0]!.hash;
    await l.host.add(file('v2'));
    expect(offers.get('tv')!.files[0]!.hash).not.toBe(before);
    expect(l.host.view().note).toMatch(/Bo is asked/);
    l.host.remove('tv');
    expect(offers.size).toBe(0);
  });

  it('asks with what it means, and runs what arrives after a yes', async () => {
    const { sharing, friend } = fakeSharing();
    const l = await lobby({}, sharing);
    await settle();
    l.modules.set('v1', plugin('tv'));
    const hash = await l.parts.files.put(new Blob(['v1']));
    const offer: PluginOffer = { kind: 'plugin', key: 'tv', name: 'TV', about: 'A room', files: [{ path: 'tv.js', hash, size: 2 }] };
    expect(friend().question(offer)).toMatch(/^Bo shares the plugin "TV".*bridge.*run it\?$/);
    await friend().received(offer);
    await settle();
    expect(l.page.arrived).toHaveBeenCalledTimes(1);
    expect(l.cards()).toMatchObject([{ id: 'tv', about: 'A room', state: 'on', from: 'Bo' }]);
    expect(friend().question(offer)).toMatch(/takes the place/);

    await expect(friend().received({ ...offer, key: 'Not An Id' })).rejects.toThrow(/no plugin/);
    await expect(friend().received({ ...offer, key: 'other', files: [{ path: '../tv.js', hash, size: 2 }] })).rejects.toThrow(/no plugin/);
    expect(l.cards()).toHaveLength(1);
    // One that gives itself another name than it came with does not run.
    await friend().received({ ...offer, key: 'golf' });
    await settle();
    expect(l.cards()[1]).toMatchObject({ state: 'failed', problem: expect.stringContaining('"tv"') });
  });
});

describe('the rooms', () => {
  it('have their own surroundings in place of the lobby\'s while the players are there', async () => {
    const l = await lobby();
    const unmount = vi.fn();
    const freed = vi.fn();
    l.modules.set(
      'v1',
      withRoom('tv', 'TV Room', {
        mount: ({ THREE: three, root }) => {
          const sofa = new three.Mesh(new three.BoxGeometry(), new three.MeshBasicMaterial());
          sofa.geometry.addEventListener('dispose', freed);
          root.add(sofa);
        },
        unmount,
        interactable: { aim: () => 2, press: () => true },
      }),
    );
    await l.host.add(file('v1'));
    await settle();
    await l.frame();
    expect(l.surroundings.visible).toBe(true);
    expect(l.host.interactable).toBeNull();

    l.enter('tv-room');
    await l.frame();
    expect(l.surroundings.visible).toBe(false);
    expect(l.host.inside).toBe(true);
    expect(l.scene.getObjectByName('plugin-room:tv-room')!.children).toHaveLength(1);
    expect(l.host.interactable!.aim('flat', new THREE.Vector3(), new THREE.Vector3())).toBe(2);

    l.enter('lobby');
    await l.frame();
    expect(l.surroundings.visible).toBe(true);
    expect(l.scene.getObjectByName('plugin-room:tv-room')).toBeUndefined();
    expect(unmount).toHaveBeenCalledTimes(1);
    expect(freed).toHaveBeenCalled();
  });

  it('have the controllers for as long as the players are there, and not once they stand still', async () => {
    const l = await lobby();
    let env!: PluginEnvironmentContext;
    const update = vi.fn();
    l.modules.set('v1', withRoom('tv', 'TV Room', { mount: (given) => void (env = given), update }));
    await l.host.add(file('v1'));
    await settle();
    l.enter('tv-room');
    await l.frame();
    env.controllers.take(['stick'], ['lower']);
    expect([l.controllers.isTaken('left', 'stick'), l.controllers.isTaken('right', 'lower'), l.controllers.isTaken('right', 'stick')]).toEqual([true, true, false]);
    const free = (): void => {
      for (const hand of ['left', 'right'] as const) l.controllers.sample(hand, null, false);
      expect(l.controllers.isTaken('left', 'stick')).toBe(false);
    };
    l.enter('lobby');
    await l.frame();
    free();
    env.controllers.take(['stick']);
    free();

    l.enter('tv-room');
    await l.frame();
    env.controllers.take(['stick']);
    update.mockImplementation(() => {
      throw new Error('frame');
    });
    await l.frame();
    free();
  });

  it('are the lobby\'s own where the plugin fails, goes, or throws in a frame', async () => {
    const l = await lobby();
    let fail = true;
    const update = vi.fn(() => {
      throw new Error('frame');
    });
    l.modules.set('v1', withRoom('tv', 'TV Room', { mount: () => (fail ? Promise.reject(new Error('no sofa')) : Promise.resolve()), update }));
    await l.host.add(file('v1'));
    await settle();
    l.enter('tv-room');
    await l.frame();
    expect(l.surroundings.visible).toBe(true);
    expect(l.said.join()).toMatch(/no sofa/);

    fail = false;
    l.enter('lobby');
    await l.frame();
    l.enter('tv-room');
    await l.frame();
    await l.frame();
    expect(l.surroundings.visible).toBe(false);
    expect(update).toHaveBeenCalledTimes(1);

    l.host.setOn('tv', false);
    expect(l.surroundings.visible).toBe(true);
    l.host.setOn('tv', true);
    await settle();
    await l.frame();
    expect(l.surroundings.visible).toBe(false);
  });

  it('get a portal, one of each in a room', async () => {
    const l = await lobby();
    let ctx: PluginContext | null = null;
    l.modules.set('v1', withRoom('tv', 'TV Room', { mount() {} }, (given) => (ctx = given)));
    await l.host.add(file('v1'));
    await settle();
    expect(ctx!.rooms.spawnPortal('tv-room').ok).toBe(true);
    const portals = (): number => [...l.world.entities()].filter((e) => portalTarget(e) === 'tv-room').length;
    const made = portals();
    expect(made).toBeGreaterThan(0);
    l.host.portal('tv-room');
    expect(l.host.view().note).toMatch(/already/);
    expect(portals()).toBe(made);
    expect(() => ctx!.rooms.spawnPortal('golf')).toThrow();
    await l.host.go('tv-room');
    expect(ctx!.rooms.current()).toBe('tv-room');
    l.host.remove('tv');
    expect(() => ctx!.rooms.register({ name: 'Late', environment: { mount() {} } })).toThrow(/not loaded/);
  });
});
