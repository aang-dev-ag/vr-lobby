import { afterEach, describe, expect, it, vi } from 'vitest';
import { permissionChoice } from '../../../agentUi/permissionModes.ts';
import type { MinimalBridgePrefs } from '../../../minimalBridge/contracts.ts';
import { anyUnasked, chosenMode, ModeConfirm, modesOf, pickerOf, withAllAsking, withChoice, withModes } from './modeChoice.ts';

const prefs = (over: Partial<MinimalBridgePrefs> = {}): MinimalBridgePrefs => ({ version: 1, video: {}, auto_approve: false, lend: false, remotes: [], ...over });
const MODES = [permissionChoice('default', 'Manual'), permissionChoice('acceptEdits', 'Accept edits'), permissionChoice('plan', 'Plan'), permissionChoice('auto', 'Auto')];

describe('the permission mode kept for each agent', () => {
  it('is the one chosen for that agent, and without a choice one that asks', () => {
    expect(chosenMode(prefs(), 'claude')).toBeNull();
    const chosen = withChoice(prefs(), 'claude', MODES[3]!);
    expect(chosenMode(chosen, 'claude')).toBe('auto');
    expect(chosenMode(chosen, 'codex')).toBeNull();
    expect(anyUnasked(chosen)).toBe(true);
    // The mode that only plans is kept as it is; one that asks is no mode.
    expect(chosenMode(withChoice(chosen, 'claude', MODES[2]!), 'claude')).toBe('plan');
    expect(anyUnasked(withChoice(chosen, 'claude', MODES[2]!))).toBe(false);
    expect(chosenMode(withChoice(chosen, 'claude', MODES[0]!), 'claude')).toBeNull();
    expect(withAllAsking({ ...chosen, auto_approve: true })).toEqual(prefs());
  });

  it('takes the old switch for all as the `auto` mode, until something is chosen for the agent', () => {
    const old = prefs({ auto_approve: true });
    expect(chosenMode(old, 'claude')).toBe('auto');
    expect(chosenMode(old, 'codex')).toBe('auto');
    expect(anyUnasked(old)).toBe(true);
    // Chosen to ask, for one agent: that holds over the old switch, which the others still go by.
    const asks = withChoice(old, 'claude', MODES[0]!);
    expect(chosenMode(asks, 'claude')).toBeNull();
    expect(chosenMode(asks, 'codex')).toBe('auto');
    expect(chosenMode(prefs({ auto_approve: false }), 'claude')).toBeNull();
  });

  it('lists what the agent offers, else what it offered last, else the choice kept and that it asks', () => {
    expect(modesOf(prefs(), 'claude', MODES)).toEqual(MODES);
    const kept = withModes(prefs(), 'claude', MODES)!;
    expect(modesOf(kept, 'claude')).toEqual(MODES);
    // Nothing new to keep.
    expect(withModes(kept, 'claude', MODES)).toBeNull();
    expect(withModes(kept, 'claude', [])).toBeNull();
    expect(pickerOf(withChoice(kept, 'claude', MODES[3]!), 'claude')).toMatchObject({ current: 'auto' });
    expect(pickerOf(prefs(), 'claude')).toEqual({ current: 'default', options: [{ value: 'default', name: 'Ask every time', note: 'asks every time' }] });
    expect(pickerOf(prefs({ permission_modes: { claude: 'auto' } }), 'claude')).toEqual({
      current: 'auto',
      options: [
        { value: 'default', name: 'Ask every time', note: 'asks every time' },
        { value: 'auto', name: 'auto', note: 'decides routine things itself, asks about the rest' },
      ],
    });
  });
});

describe('the confirmation of a mode', () => {
  afterEach(() => vi.useRealTimers());

  it('is taken once, by its id, and goes away by itself', () => {
    vi.useFakeTimers();
    const changed = vi.fn();
    const confirm = new ModeConfirm(1000, changed);
    confirm.ask('claude', MODES[3]!);
    const id = confirm.pending!.id;
    expect(confirm.take('another')).toBeNull();
    expect(confirm.take(id)).toMatchObject({ source: 'claude', choice: { id: 'auto' } });
    expect(confirm.take(id)).toBeNull();
    confirm.ask('claude', MODES[1]!);
    vi.advanceTimersByTime(1001);
    expect(confirm.pending).toBeNull();
    expect(changed).toHaveBeenCalledTimes(1);
  });
});
