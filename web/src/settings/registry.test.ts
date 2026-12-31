import { describe, expect, it, vi } from 'vitest';
import { createAgentSettings, type Question } from './agentAccess.ts';
import { createRegistry, readSetting, type Setting } from './registry.ts';

function world() {
  const state = { mic: false, turn: 'snap', token: '' };
  const settings: Setting[] = [
    {
      key: 'sound.microphone',
      section: 'sound',
      group: 'Voice',
      label: 'Your microphone',
      kind: 'toggle',
      get: () => state.mic,
      // A press that flips, as the page's buttons are.
      set: () => (state.mic = !state.mic),
      confirm: (to) => (to === 'on' ? 'It turns your microphone on' : null),
    },
    { key: 'comfort.turning', section: 'moving', group: 'Turning', label: 'Turning', kind: 'choice', options: () => [{ value: 'snap', name: 'Snap' }, { value: 'off', name: 'Off' }], get: () => state.turn, set: (v) => (state.turn = v) },
    { key: 'pc.helper_token', section: 'setup', group: 'Helper', label: 'Helper token', kind: 'text', max: 8, secret: true, get: () => state.token, set: (v) => (state.token = v), confirm: () => 'It is a key' },
  ];
  const registry = createRegistry([() => settings]);
  return { state, registry };
}

describe('the config map', () => {
  it('takes only what a setting can be', () => {
    const { state, registry } = world();
    expect(registry.write('comfort.turning', 'sideways')).not.toBeNull();
    expect(registry.write('pc.helper_token', 'much too long')).not.toBeNull();
    expect(registry.write('nothing', 'on')).not.toBeNull();
    expect(registry.write('sound.microphone', 'on')).toBeNull();
    // Already on: the switch is not flipped back.
    expect(registry.write('sound.microphone', 'on')).toBeNull();
    expect(state.mic).toBe(true);
  });

  it('never tells a secret', () => {
    const { state, registry } = world();
    state.token = 'abc';
    expect(readSetting(registry.find('pc.helper_token')!)).toBe('(set)');
  });

  it('asks the player before an agent opens something up, and only then', async () => {
    const { state, registry } = world();
    let allow = false;
    const ask = vi.fn((_question: Question) => Promise.resolve(allow));
    const agents = createAgentSettings(registry, ask);
    expect((await agents.change('comfort.turning', 'off', 'Scout')).ok).toBe(true);
    expect(ask).not.toHaveBeenCalled();
    expect((await agents.change('sound.microphone', 'on', 'Scout')).ok).toBe(false);
    expect(state.mic).toBe(false);
    allow = true;
    expect((await agents.change('sound.microphone', 'on', 'Scout')).ok).toBe(true);
    expect(state.mic).toBe(true);
    const done = await agents.change('pc.helper_token', 'abc', 'Scout');
    expect(done.text).not.toContain('abc');
    expect(ask.mock.lastCall?.[0]).toMatchObject({ who: 'Scout', value: 'a new value' });
    // Turning it off exposes nothing.
    ask.mockClear();
    expect((await agents.change('sound.microphone', 'off', 'Scout')).ok).toBe(true);
    expect(ask).not.toHaveBeenCalled();
  });
});
