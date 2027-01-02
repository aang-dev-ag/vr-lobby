import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { enterRoom } from '../../shared/roomNow.ts';
import { createTalkPanels } from './door.ts';
import { talkContent } from './panels.ts';

const talk = (id: string, more: Record<string, unknown> = {}) => ({ id, between: ['Scout', 'Billy'] as [string, string], convos: ['c1'], started_ms: Number(id.slice(1)), lines: [{ from: 'Scout', text: 'Hi' }], turn: 'Billy', ...more });
const setup = () => createTalkPanels({ scene: new THREE.Scene(), getListenerPose: () => ({ pos: new THREE.Vector3(0, 1.6, 0), forward: new THREE.Vector3(0, 0, -1) }) });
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

  it('say who speaks next', () => {
    expect(talkContent(talk('t1')).subtitle).toBe('Billy speaks next');
    expect(talkContent(talk('t1', { turn: null }) as never).subtitle).toBe('The conversation is over');
  });
});
