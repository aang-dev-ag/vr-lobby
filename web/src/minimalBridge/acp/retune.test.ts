/** An instance takes another model and effort: now where its agent can, and in any case when it next starts. */
import { describe, expect, it, vi } from 'vitest';
import type { Slot } from './slot.ts';
import { retuneSlot } from './slotLifecycle.ts';

const slot = (setConfig?: (kind: string, value: string) => Promise<boolean>): Slot =>
  ({
    persona: { id: 'player-assistant', version: 'v', name: 'Assistant', instructions: '', model: 'opus', autoApprove: false },
    session: setConfig ? { setConfig } : null,
  }) as unknown as Slot;

describe('giving an instance another model and effort', () => {
  it('asks the running agent for what changed, and keeps both for its next start', async () => {
    const setConfig = vi.fn(async () => true);
    const s = slot(setConfig);
    expect(await retuneSlot(s, { model: 'haiku', effort: 'high' })).toBe(true);
    expect(setConfig.mock.calls).toEqual([['model', 'haiku'], ['effort', 'high']]);
    expect(s.persona).toMatchObject({ model: 'haiku', effort: 'high', id: 'player-assistant', version: 'v' });
    // The same again asks nothing of it.
    expect(await retuneSlot(s, { model: 'haiku', effort: 'high' })).toBe(true);
    expect(setConfig).toHaveBeenCalledTimes(2);
  });

  it('says so where the agent is busy or cannot change it, and still keeps it for later', async () => {
    const s = slot(async () => false);
    expect(await retuneSlot(s, { model: 'haiku' })).toBe(false);
    expect(s.persona?.model).toBe('haiku');
    const parked = slot();
    expect(await retuneSlot(parked, { model: 'haiku' })).toBe(false);
    expect(parked.persona?.model).toBe('haiku');
  });

  it('cannot ask a running agent to go back to its usual model', async () => {
    const setConfig = vi.fn(async () => true);
    const s = slot(setConfig);
    expect(await retuneSlot(s, {})).toBe(false);
    expect(setConfig).not.toHaveBeenCalled();
    expect(s.persona?.model).toBeUndefined();
  });

  it('leaves a conversation of no persona alone', async () => {
    expect(await retuneSlot({ session: null } as unknown as Slot, { model: 'haiku' })).toBe(false);
  });
});
