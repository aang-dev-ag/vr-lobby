import { describe, expect, it } from 'vitest';
import type { HostedAgent } from '../agentUi/types.ts';
import { agentMenuConfig } from './agentMenuConfig.ts';

const none = { active: null, providers: [] };
const agent = (over: Partial<HostedAgent>): HostedAgent => ({ name: 'Ada', status: 'idle', ...over }) as HostedAgent;

describe('agent menu config', () => {
  it('is nothing when there is nothing to choose', () => {
    expect(agentMenuConfig(none, null)).toBeUndefined();
    expect(agentMenuConfig(none, agent({}))).toBeUndefined();
  });

  it('names what is chosen, falling back to its value, and is busy while the agent is', () => {
    const config = agentMenuConfig(
      { active: 'b', providers: [{ id: 'a', name: 'A', transport: 'stdio' }, { id: 'b', name: 'B', transport: 'stdio' }] },
      agent({ status: 'starting', model: { current: 'm1', options: [{ value: 'm1', name: 'Model one' }] }, effort: { current: 'x', options: [] } }),
    );
    expect(config?.providers.map((p) => p.active)).toEqual([false, true]);
    expect(config?.model?.currentLabel).toBe('Model one');
    expect(config?.effort?.currentLabel).toBe('x');
    expect(config?.busy).toBe(true);
  });
});
