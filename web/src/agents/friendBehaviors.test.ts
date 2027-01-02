import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFriendBehaviors } from './friendBehaviors.ts';
import type { WorldBehaviorsMessage } from '../world/types.ts';

describe('the door to the friend’s behaviors', () => {
  afterEach(() => vi.restoreAllMocks());

  it('takes its own messages and leaves every other', () => {
    const door = createFriendBehaviors({ connected: () => false, send: () => undefined });
    for (const other of [null, 'x', {}, { type: 'world_hello' }, { type: 'world_script' }]) expect(door.handleMessage(other)).toBe(false);
  });

  it('asks and answers in the order things came, also while its code is being loaded', async () => {
    const sent: WorldBehaviorsMessage[] = [];
    const door = createFriendBehaviors({ connected: () => true, send: (message) => sent.push(message) });
    expect(door.handleMessage({ type: 'world_behaviors_need', req: 9 })).toBe(true);
    const asked = door.ask('wave');
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent).toContainEqual({ type: 'world_behaviors', req: 9, part: 0, parts: 1, text: '{"behaviors":[]}' });
    const need = sent.find((m) => m.type === 'world_behaviors_need')!;
    const text = JSON.stringify({ behaviors: [{ name: 'wave', about: 'waves', vars: {}, script: '1;' }] });
    for (const [part, piece] of [text.slice(0, 10), text.slice(10)].entries()) {
      door.handleMessage({ type: 'world_behaviors', req: need.req, part, parts: 2, text: piece });
    }
    expect(await asked).toEqual({ state: 'answered', behaviors: [{ name: 'wave', about: 'waves', vars: {}, script: '1;' }] });
  });

  it('says that nobody is there without a friend', async () => {
    const send = vi.fn();
    expect(await createFriendBehaviors({ connected: () => false, send }).ask()).toEqual({ state: 'absent', behaviors: [] });
    expect(send).not.toHaveBeenCalled();
  });
});
