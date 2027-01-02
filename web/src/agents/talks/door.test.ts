import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { enterRoom } from '../../shared/roomNow.ts';
import type { ThingOption } from '../../ui/movable.ts';
import { Window } from '../../ui/elements.ts';
import { UiWindow } from '../../ui/window.ts';
import { createTalkPanels } from './door.ts';
import { talkContent } from './panels.ts';

const talk = (id: string, more: Record<string, unknown> = {}) => ({ id, between: ['Scout', 'Billy'] as [string, string], convos: ['c1'], started_ms: Number(id.slice(1)), lines: [{ from: 'Scout', text: 'Hi' }], turn: 'Billy', ...more });
/** `bodies`: where the heads of those who talk are. */
const setup = (bodies: Record<string, [number, number, number]> = {}, hanging: UiWindow[] = []) =>
  createTalkPanels({
    scene: new THREE.Scene(),
    getListenerPose: () => ({ pos: new THREE.Vector3(0, 1.6, 0), forward: new THREE.Vector3(0, 0, -1) }),
    over: ({ convo, friend }, out) => {
      const at = bodies[convo ?? friend ?? ''];
      if (at) out.set(...at);
      return at !== undefined;
    },
    hanging: () => hanging,
  });
const open = (panels: ReturnType<typeof setup>): string[] => panels.movables().map((m) => m.key);

describe('the panels of conversations between personas', () => {
  it('come up with a new conversation, for both players, and stay hidden once hidden', async () => {
    const panels = setup();
    await panels.ops.talk_show(talk('t1'));
    await vi.waitFor(() => expect(open(panels)).toEqual(['window:t1']));
    expect([...panels.elements()][0]!.shared).toBe(true);
    panels.of('c1')[0]!.toggle();
    await panels.ops.talk_show(talk('t1', { lines: [{ from: 'Scout', text: 'Hi' }, { from: 'Billy', text: 'Hey' }] }));
    expect(open(panels)).toEqual([]);
    panels.of('c1')[0]!.toggle();
    expect(open(panels)).toEqual(['window:t1']);
    expect(panels.of('c2')).toEqual([]);
  });

  it('make room for the next conversation once they are over, and leave those of before in the menu', async () => {
    const panels = setup();
    await panels.ops.talk_show(talk('t1', { past: true }));
    await panels.ops.talk_show(talk('t2'));
    await panels.ops.talk_show(talk('t2', { ended: true, turn: null }));
    await panels.ops.talk_show(talk('t3'));
    await vi.waitFor(() => expect(open(panels)).toEqual(['window:t3']));
    expect(panels.of('c1').map((t) => [t.id, t.open])).toEqual([['t3', true], ['t2', false], ['t1', false]]);
  });

  it('stay in the room they came up in, go on there, and can be shown in another from the menu', async () => {
    const panels = setup();
    await panels.ops.talk_show(talk('t1'));
    enterRoom('arcade');
    await panels.ops.talk_show(talk('t1', { turn: 'Scout' }));
    expect([open(panels), [...panels.elements()], panels.of('c1')[0]!.open]).toEqual([[], [], false]);
    enterRoom('lobby');
    expect(open(panels)).toEqual(['window:t1']);
    enterRoom('arcade');
    panels.of('c1')[0]!.toggle();
    expect(open(panels)).toEqual(['window:t1']);
    enterRoom('lobby');
    expect(open(panels)).toEqual([]);
  });

  const here = [{ convo: 'c1' }, { friend: 'Carl' }];
  const placeOf = (panels: ReturnType<typeof setup>) => panels.movables()[0]!.base(new THREE.Vector3());
  const settled = async (panels: ReturnType<typeof setup>) => {
    await new Promise((done) => setTimeout(done, 1500));
    panels.update();
    return placeOf(panels);
  };

  it('hang in the middle over those who talk, and make room for one who joins', async () => {
    const bodies: Record<string, [number, number, number]> = { c1: [-1, 1.9, -2], Carl: [1, 2, -2], c2: [0, 1.9, -5] };
    const panels = setup(bodies);
    await panels.ops.talk_show(talk('t1', { here }));
    const at = placeOf(panels);
    expect([at.x, at.z]).toEqual([0, -2]);
    expect(at.y).toBeGreaterThan(2);
    expect([...panels.elements()][0]!.turns).toBe(true);
    await panels.ops.talk_show(talk('t1', { here: [...here, { convo: 'c2' }] }));
    expect((await settled(panels)).z).toBeCloseTo(-3, 1);
    // Over, they go their ways and it stays.
    await panels.ops.talk_show(talk('t1', { here, ended: true, turn: null }));
    bodies.c1 = [-9, 1.9, -2];
    expect((await settled(panels)).z).toBeCloseTo(-3, 1);
  });

  it('hang clear of the panels of the agents themselves', async () => {
    const own = new UiWindow({});
    own.setContent(Window('Scout', []));
    own.setPose([-0.4, 2.2, -2], 0);
    const panels = setup({ c1: [-0.5, 1.9, -2], Carl: [0.5, 1.9, -2] }, [own]);
    await panels.ops.talk_show(talk('t1', { here }));
    const [panel] = panels.elements();
    expect(placeOf(panels).y - (panel as UiWindow).heightM / 2).toBeGreaterThan(2.2 + own.heightM / 2);
  });

  it('stay where the player puts them, and closed there go back between the two', async () => {
    const panels = setup({ c1: [-1, 1.9, -2], Carl: [1, 1.9, -2] });
    await panels.ops.talk_show(talk('t1', { here }));
    const home = placeOf(panels);
    const [movable] = panels.movables();
    const press = (): void => {
      const option: ThingOption | undefined = (movable?.options?.() ?? []).find((o) => o.id === 'close');
      if (option?.kind === 'button') option.press?.();
    };
    movable!.grab!();
    movable!.moveTo(new THREE.Vector3(3, 1.2, 3), 0);
    movable!.drop!();
    await panels.ops.talk_show(talk('t1', { here, turn: 'Scout' }));
    panels.update();
    expect(placeOf(panels).toArray()).toEqual([3, 1.2, 3]);
    press();
    panels.update();
    expect(placeOf(panels).toArray()).toEqual(home.toArray());
    press();
    expect(open(panels)).toEqual([]);
  });

  it('say who speaks next', () => {
    expect(talkContent(talk('t1')).subtitle).toBe('Billy speaks next');
    expect(talkContent(talk('t1', { turn: null }) as never).subtitle).toBe('The conversation is over');
  });
});
