import * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryBackend } from '../store/db.ts';
import { createStore } from '../store/store.ts';
import { portalTarget } from '../world/rooms/roomIds.ts';
import { createWorldStore } from '../world/worldStore.ts';
import type { PluginContext, PluginEnvironment, PluginModule } from './api.ts';
import { hashOf } from './code.ts';
import { createGuard } from './guard.ts';
import { createPluginsHost, type HostParts } from './host.ts';
import { pluginKind } from './kept.ts';

const TV = 'https://example.org/tv.js';
const GOLF = 'https://example.org/golf.js';
const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};
const box = () => {
  const kept = new Map<string, string>();
  return { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) };
};

/** A lobby with the files of `web` at their addresses; what a file's text runs to is in `modules`. */
async function lobby(given: Partial<HostParts> = {}) {
  const web = new Map<string, string>();
  const modules = new Map<string, unknown>();
  let room = 'lobby';
  const world = createWorldStore({ localPeerId: 0, engines: () => ['simple'], send: () => {} });
  const scene = new THREE.Scene();
  const surroundings = new THREE.Group();
  scene.add(surroundings);
  const said: string[] = [];
  const store = createStore(memoryBackend());
  const copies = new Map<string, string>();
  const parts = {
    kept: await store.collection(pluginKind),
    keys: box(),
    guard: createGuard(box()),
    copies: { get: async (hash: string) => copies.get(hash) ?? null, put: async (hash: string, text: string) => void copies.set(hash, text), only: async () => {} },
    fetched: async (url: string) => {
      const text = web.get(url);
      if (text === undefined) throw new Error('the address does not answer');
      return { text, hash: await hashOf(text) };
    },
    run: async (text: string) => ({ default: modules.get(text) }),
    ...given,
  } as Required<HostParts>;
  const page = {
    session: { connected: false, localPeerId: 0, remotePeerId: 1, isHost: true, localName: 'A', friendName: 'B', send: () => {}, say: () => {} },
    stage: { scene, surroundings, getListenerPose: () => ({ pos: new THREE.Vector3(0, 1.6, 0), forward: new THREE.Vector3(0, 0, -1) }) },
    rooms: () => ({ current: () => room, ops: { room_go: async ({ room: to }: { room: string }) => void (room = to.toLowerCase().replace(/ /g, '-')) } }) as never,
    world: () => world,
    line: { queued: () => null, drained: async () => {} },
    audio: async () => ({}) as AudioContext,
    say: (text: string) => void said.push(text),
    changed: vi.fn(),
    screensChanged: vi.fn(),
    asks: vi.fn(),
  };
  const host = await createPluginsHost(page, parts);
  const cards = () => host.view().plugins;
  const frame = async (): Promise<void> => {
    host.frame(0.014, performance.now());
    await settle();
    host.frame(0.014, performance.now());
  };
  return { host, parts, page, web, modules, world, scene, surroundings, said, cards, frame, enter: (id: string) => (room = id) };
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
  it('runs what is added, and the same file until somebody presses Update', async () => {
    const l = await lobby();
    const stopped = vi.fn();
    l.web.set(TV, 'v1');
    l.modules.set('v1', plugin('tv', { name: 'One', deactivate: stopped }));
    l.modules.set('v2', plugin('tv', { name: 'Two' }));
    expect(await l.host.add('example.org/tv.js')).toBe(true);
    await settle();
    expect(l.cards()).toMatchObject([{ url: TV, name: 'One', state: 'on' }]);

    l.web.set(TV, 'v2');
    await settle();
    expect(l.cards()[0]!.name).toBe('One');
    await l.host.update(TV);
    await settle();
    expect(l.cards()[0]!.name).toBe('Two');
    expect(stopped).toHaveBeenCalledTimes(1);
    await l.host.update(TV);
    expect(l.host.view().note).toMatch(/newest/);
  });

  it('asks before it runs what the friend added or updated', async () => {
    const l = await lobby();
    l.web.set(TV, 'v1');
    l.modules.set('v1', plugin('tv', { name: 'One' }));
    l.modules.set('v2', plugin('tv', { name: 'Two' }));
    const run = vi.spyOn(l.modules, 'get');
    l.parts.kept.put(TV, { born: 'x', hash: await hashOf('v1') });
    await settle();
    expect(l.page.asks).toHaveBeenCalledTimes(1);
    expect(l.cards()).toMatchObject([{ state: 'asking', asks: 'new', name: 'tv.js' }]);
    expect(run).not.toHaveBeenCalled();
    l.host.setOn(TV, true);
    await settle();
    expect(l.cards()).toMatchObject([{ state: 'on', asks: null, name: 'One' }]);

    // An update waits too, and the file that was allowed goes on.
    l.web.set(TV, 'v2');
    l.parts.kept.put(TV, { born: 'x', hash: await hashOf('v2') });
    await settle();
    expect(l.page.asks).toHaveBeenCalledTimes(2);
    expect(l.cards()).toMatchObject([{ state: 'on', asks: 'update', name: 'One' }]);
    l.host.setOn(TV, true);
    await settle();
    expect(l.cards()).toMatchObject([{ state: 'on', asks: null, name: 'Two' }]);

    l.parts.kept.put(TV, { born: 'x', hash: await hashOf('v2'), gone: true });
    expect(l.cards()).toEqual([]);
  });

  it('does not run, nor ask again about, what the player refused', async () => {
    const l = await lobby();
    l.web.set(TV, 'v1');
    l.modules.set('v1', plugin('tv'));
    l.parts.kept.put(TV, { born: 'x', hash: await hashOf('v1') });
    l.host.setOn(TV, false);
    l.parts.kept.put(TV, { born: 'x', hash: await hashOf('v2') });
    await settle();
    expect(l.page.asks).toHaveBeenCalledTimes(1);
    expect(l.cards()).toMatchObject([{ state: 'off', asks: null }]);
  });

  it('leaves a removed one behind for the friend to hear of, but not one on this computer', async () => {
    const l = await lobby();
    const local = 'http://localhost:8080/tv.js';
    for (const url of [TV, local]) l.web.set(url, url);
    l.modules.set(TV, plugin('tv'));
    l.modules.set(local, plugin('draft'));
    await l.host.add(TV);
    await l.host.add(local);
    l.host.remove(TV);
    l.host.remove(local);
    expect(l.parts.kept.all()).toMatchObject([[TV, { gone: true }]]);
    expect(await l.host.add(TV)).toBe(true);
    await settle();
    expect(l.cards()).toMatchObject([{ state: 'on' }]);
  });

  it('says why one does not load, and the others run all the same', async () => {
    const l = await lobby();
    l.web.set(TV, 'bad');
    l.web.set(GOLF, 'good');
    l.modules.set('bad', plugin('tv', { activate: () => Promise.reject(new Error('no television')) }));
    l.modules.set('good', plugin('golf'));
    await l.host.add(TV);
    await l.host.add(GOLF);
    await settle();
    expect(l.cards()).toMatchObject([{ state: 'failed', problem: 'no television' }, { state: 'on' }]);
    expect(await l.host.add('https://example.org/none.js')).toBe(false);
    expect(l.host.view().note).toMatch(/does not answer/);
  });

  it('leaves off what hung the page before, until it is switched on by hand', async () => {
    const storage = box();
    createGuard(storage).begin(TV);
    const kept = await createStore(memoryBackend()).collection(pluginKind);
    kept.put(TV, { born: 'x', hash: await hashOf('v1') });
    const l = await lobby({ guard: createGuard(storage), kept });
    l.web.set(TV, 'v1');
    l.modules.set('v1', plugin('tv'));
    await settle();
    expect(l.cards()[0]!.state).toBe('hung');
    l.host.setOn(TV, true);
    await settle();
    expect(l.cards()[0]!.state).toBe('on');
    l.host.setOn(TV, false);
    expect(l.cards()[0]!.state).toBe('off');
    expect(JSON.parse(l.parts.keys.getItem('vr-lobby.plugins.off')!)).toEqual([TV]);
  });
});

describe('the rooms', () => {
  it('have their own surroundings in place of the lobby\'s while the players are there', async () => {
    const l = await lobby();
    const unmount = vi.fn();
    const freed = vi.fn();
    l.web.set(TV, 'v1');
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
    await l.host.add(TV);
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

  it('are the lobby\'s own where the plugin fails, goes, or throws in a frame', async () => {
    const l = await lobby();
    let fail = true;
    const update = vi.fn(() => {
      throw new Error('frame');
    });
    l.web.set(TV, 'v1');
    l.modules.set('v1', withRoom('tv', 'TV Room', { mount: () => (fail ? Promise.reject(new Error('no sofa')) : Promise.resolve()), update }));
    await l.host.add(TV);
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

    l.host.setOn(TV, false);
    expect(l.surroundings.visible).toBe(true);
    l.host.setOn(TV, true);
    await settle();
    await l.frame();
    expect(l.surroundings.visible).toBe(false);
  });

  it('get a portal, one of each in a room', async () => {
    const l = await lobby();
    let ctx: PluginContext | null = null;
    l.web.set(TV, 'v1');
    l.modules.set('v1', withRoom('tv', 'TV Room', { mount() {} }, (given) => (ctx = given)));
    await l.host.add(TV);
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
    l.host.remove(TV);
    expect(() => ctx!.rooms.register({ name: 'Late', environment: { mount() {} } })).toThrow(/not loaded/);
  });
});
