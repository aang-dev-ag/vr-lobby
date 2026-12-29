/** What the wrist menu's Agent page offers to choose of the agent the bridge hosts: provider, model and effort. */
import type { HostedAgent, ProvidersState } from '../agentUi/types.ts';
import type { AgentMenuConfig } from '../xr/menu/types.ts';

type Selector = NonNullable<HostedAgent['model']>;

function chosen(selector: Selector): NonNullable<AgentMenuConfig['model']> {
  const { current, options } = selector;
  return { current, currentLabel: options.find((o) => o.value === current)?.name ?? current, options };
}

/** Undefined when there is nothing to choose. */
export function agentMenuConfig(providers: ProvidersState, agent: HostedAgent | null): AgentMenuConfig | undefined {
  if (providers.providers.length === 0 && !agent?.model && !agent?.effort) return undefined;
  return {
    providers: providers.providers.map((p) => ({ id: p.id, name: p.name, active: p.id === providers.active })),
    ...(agent?.model ? { model: chosen(agent.model) } : {}),
    ...(agent?.effort ? { effort: chosen(agent.effort) } : {}),
    busy: agent?.status !== 'idle',
  };
}
