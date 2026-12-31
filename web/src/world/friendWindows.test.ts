import * as THREE from 'three';
import { afterEach, describe, expect, it } from 'vitest';
import { SharedElements } from '../ui/share.ts';
import type { UiWindow } from '../ui/window.ts';
import { peerOfSide } from '../ui/guest.ts';
import { createRoomUiImpl } from './roomUiImpl.ts';
import type { RoomUiImpl } from './roomUiTypes.ts';
import { createInlineSandbox } from './rules/fakeSandbox.testhelper.ts';
import { createRulesHost } from './rules/rulesHost.ts';
import { checkEmit } from './rules/tableRules.ts';
import type { RulesHost } from './rules/types.ts';
import { createWorldStore } from './worldStore.ts';

let ui: RoomUiImpl | null = null;
let rules: RulesHost | null = null;
afterEach(() => {
  rules?.dispose();
  ui?.dispose();
});

/** One player's room with its rule sets, and what the friend is shown of it. */
async function room(woken: string[] = [], opts: { head?: THREE.Vector3; agentSpot?: () => readonly [number, number, number] | null } = {}) {
  const store = createWorldStore({ localPeerId: 0, engines: () => ['none'], send: () => undefined });
  const said: string[] = [];
  const head = opts.head ?? new THREE.Vector3(0, 1.6, 0);
  const stage = {
    scene: new THREE.Scene(),
    getListenerPose: () => ({ pos: head, forward: new THREE.Vector3(0, 0, -1) }),
    inVR: true,
    screens: { videoNames: () => ['my-screen', 'friend-screen'], videoNamed: () => null },
  };
  const presence = opts.agentSpot ? { holds: () => false, agentSpot: opts.agentSpot } : undefined;
  const made = createRoomUiImpl(stage, new THREE.Group(), () => store, (text) => (said.push(text), true), undefined, undefined, (name, data, player) => {
    store.emit(checkEmit({ name, peer_id: peerOfSide(player, store.localPeerId), ...(data == null ? {} : { data }) }), true);
  }, presence);
  ui = made;
  let clock = 0;
  const host = createRulesHost({
    store, drive: () => true, players: () => null, say: () => undefined, createSandbox: createInlineSandbox, peerReady: () => false, now: () => clock,
    window: (op, args) => made.ops[op](args),
    wake: (_rules, _puppet, text, player) => (woken.push(`${player} ${text}`), { woken: true }),
  });
  rules = host;
  const shared = new SharedElements(
    () => made.elements(),
    () => true,
    () => ({ track: {} as MediaStreamTrack, width: 100, height: 100, refresh: () => {}, dispose: () => {} }),
  );
  // What draws the windows is fetched before the first; here, before the frames are counted.
  await made.ops.window_list({});
  /** A few frames, with what scripts and windows answer between them. */
  const live = async (): Promise<void> => {
    for (let i = 0; i < 10; i++) {
      host.update((clock += 50));
      // Node has no canvas to take a picture of.
      for (const w of made.elements() as Iterable<UiWindow>) w.picture = () => ({ canvas: {} as HTMLCanvasElement });
      shared.update(clock);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  };
  /** The friend presses the `n`th thing that answers in the first window they see. */
  const friendPresses = (n: number): void => {
    const screen = shared.screens[0]!;
    const window = [...(made.elements() as Iterable<UiWindow>)].find((w) => w.shared)!;
    const rect = window.rectOf(n)!;
    const at = { u: (rect.x + rect.w / 2) / window.size.widthPx, v: (rect.y + rect.h / 2) / window.heightPx };
    shared.guest(screen.id, { kind: 'down', ...at });
    shared.guest(screen.id, { kind: 'up', ...at });
  };
  return { store, host, made, shared, said, live, friendPresses };
}

describe('the friend at a window of this player’s side', () => {
  it('sees what a rule set opens, and their press acts on the rule set as its player’s does', async () => {
    const { host, shared, live, friendPresses } = await room();
    await host.load({
      name: 'arch',
      script: `
        world.window.show('desk', 'root = Window("Desk", [a])\\na = EventButton("Raise", "raise")').catch((e) => world.log('failed ' + e.message));
        world.on('raise', () => world.log('raised'));`,
    });
    await live();
    expect(host.list()[0]!.log.join()).not.toContain('failed');
    expect(shared.screens).toMatchObject([{ label: 'Desk', usable: true }]);
    friendPresses(0);
    await live();
    expect(host.list()[0]!.log.join()).toContain('raised');
  });

  it('signs their press, and what the rule set then wakes an agent for, as theirs', async () => {
    const woken: string[] = [];
    const { store, host, live, friendPresses } = await room(woken);
    const pressed: Array<number | undefined> = [];
    store.subscribe((change) => {
      if (change.kind === 'event' && change.event.name === 'raise') pressed.push(change.event.peer_id);
    });
    await host.load({
      name: 'arch',
      script: `
        world.window.show('desk', 'root = Window("Desk", [a])\\na = EventButton("Raise", "raise")');
        world.on('raise', () => world.wake('p1', 'your turn'));`,
    });
    await live();
    friendPresses(0);
    await live();
    expect(pressed).toEqual([1]);
    expect(woken).toEqual(['friend your turn']);
  });

  it('speaks to the agent whose window it is', async () => {
    const { made, said, live, friendPresses } = await room();
    await made.ops.window_show({ id: 'w', by: 'a1', code: 'root = Window("W", [a])\na = Button("Go", @ToAssistant("please go"))' });
    await live();
    friendPresses(0);
    await live();
    expect(said).toEqual(['please go']);
  });

  it('asks again for one they shared that then starts to show a screen of theirs', async () => {
    const { made, shared, live } = await room();
    await made.ops.window_show({ id: 'w', code: 'root = Window("W", [a])\na = Text("hi")' });
    await live();
    const [mine] = [...made.elements()] as UiWindow[];
    mine!.share(false);
    mine!.share(true);
    await live();
    expect(shared.screens).toHaveLength(1);
    await made.ops.window_patch({ id: 'w', code: 'root = Window("W", [v])\nv = Video("my-screen")' });
    await live();
    expect(shared.screens).toEqual([]);
    mine!.share(true);
    await made.ops.window_patch({ id: 'w', code: 'root = Window("W", [v, a])\na = Text("still")' });
    await live();
    expect(shared.screens).toHaveLength(1);
  });

  it('is not shown one with a screen of its player’s until they share it, nor one they took back', async () => {
    const { made, shared, live } = await room();
    const code = (source: string): string => `root = Window("W", [v])\nv = Video("${source}")`;
    await made.ops.window_show({ id: 'w', code: code('my-screen') });
    await live();
    expect(shared.screens).toEqual([]);
    const [mine] = [...made.elements()] as UiWindow[];
    mine!.share(true);
    await live();
    expect(shared.screens).toHaveLength(1);
    await made.ops.window_show({ id: 'w', code: code('friend-screen') });
    mine!.share(false);
    await live();
    expect(shared.screens).toEqual([]);
    await made.ops.window_show({ id: 'theirs', code: code('friend-screen') });
    await live();
    expect(shared.screens).toHaveLength(1);
  });

  it('anchors a window to an entity facing without billboarding by default', async () => {
    const head = new THREE.Vector3(0, 1.6, 0);
    const { store, made, shared, live } = await room([], { head });
    store.spawn({ id: 'header', pos: [-3, 0.84, -2.5], rot: [0, 0, 0, 1], shape: { kind: 'box', size: [1, 0.2, 0.2] } });
    await made.ops.window_show({ id: 'board', on: 'header', code: 'root = Window("Board", [a])\na = Text("0")' });
    await live();
    expect(shared.screens[0]!.placement.yaw).toBeCloseTo(0);
    head.set(4, 1.6, 2);
    made.update(0.016);
    await live();
    expect(shared.screens[0]!.placement.yaw).toBeCloseTo(0);
    store.update('header', { rot: [0, Math.SQRT1_2, 0, Math.SQRT1_2] });
    made.update(0.016);
    await live();
    expect(shared.screens[0]!.placement.yaw).toBeCloseTo(Math.PI / 2);
  });

  it('billboards an anchored window only when billboard is true, and rejects non-booleans', async () => {
    const head = new THREE.Vector3(0, 1.6, 0);
    const { store, made, shared, live } = await room([], { head });
    store.spawn({ id: 'header', pos: [0, 1, -2], rot: [0, 0, 0, 1], shape: { kind: 'box', size: [1, 0.2, 0.2] } });
    await expect(made.ops.window_show({ id: 'bad', on: 'header', billboard: 'yes', code: 'root = Window("Bad", [])' })).rejects.toMatchObject({ code: 'invalid' });
    await made.ops.window_show({ id: 'board', on: 'header', billboard: true, code: 'root = Window("Board", [a])\na = Text("0")' });
    await live();
    expect(shared.screens[0]!.placement.yaw).toBeCloseTo(0);
    head.set(3, 1.6, 0);
    made.update(0.016);
    await live();
    expect(Math.abs(shared.screens[0]!.placement.yaw)).toBeGreaterThan(0.5);
  });

  it('faces a distant agent spot window once on open and stays fixed afterwards', async () => {
    const head = new THREE.Vector3(0, 1.6, 0);
    const { made, shared, live } = await room([], { head, agentSpot: () => [0, 1.5, -3] });
    await made.ops.window_show({ id: 'spot', by: 'a1', code: 'root = Window("Spot", [a])\na = Text("hi")' });
    await live();
    const initial = shared.screens[0]!.placement.yaw;
    head.set(4, 1.6, -1);
    made.update(0.016);
    await live();
    expect(shared.screens[0]!.placement.yaw).toBeCloseTo(initial);
  });
});
