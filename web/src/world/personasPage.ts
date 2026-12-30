/**
 * The Personas page of the wrist menu (xr/menu/pages.ts): what it shows of the agents, and what a press on it
 * does, with whom the player talks to among it.
 */
import type { MenuActions } from '../xr/menu/wiring.ts';
import type { MenuState } from '../xr/menu/types.ts';
import type { Talkable } from './agentBodies.ts';
import { agentMenuConfig } from './agentMenuConfig.ts';
import { talkTargetName, type AgentInfo, type AgentRef } from './agentChat.ts';
import { nextTalkPick, type TalkPick } from './talkAim.ts';

type Link = Pick<import('./agentLink.ts').AgentLink, 'state' | 'agents' | 'agentList' | 'hostedAgent' | 'sessions' | 'providers'>;

export interface PersonasPageDeps {
  link(): Link;
  on(): boolean;
  paired(): boolean;
  power(): void;
  talkable(): Talkable[];
  talkKey(): string | null;
  talkTo(key: string): void;
  pick(): TalkPick;
  setPick(pick: TalkPick): void;
  target(): AgentRef | null;
  setTarget(target: AgentRef | null): void;
  windows(): { callAgent(): void; newAgent(): void };
  voices(): { on: boolean; set(on: boolean): void };
  voicePicker(): { toggle(): void };
  personas(): {
    personaOf(convo: string): unknown;
    toggle(): void;
    show(screen: 'activity' | 'cleanup'): void;
    editFor(convo: string): void;
  };
}

type Presses = 'agent_power' | 'agent_target' | 'agent_voices' | 'agent_voice' | 'agent_call' | 'agent_new' | 'agent_personas' | 'agent_activity' | 'agent_cleanup' | 'talk_with' | 'about';

const STATUS = { idle: 'Waiting for you', working: 'Working', asking: 'Asks you something' } as const;

export function createPersonasPage(deps: PersonasPageDeps) {
  const targetText = (): string => {
    const agents: readonly AgentInfo[] = deps.link().agentList;
    return talkTargetName(agents, deps.target());
  };

  /**
   * The talk control is for the puppet the player faces; a press here goes over to the list of before (any agent,
   * then each one in turn), and after the last one back to facing.
   */
  const cycle = (): void => {
    const agents = deps.link().agentList;
    const { pick, target } = nextTalkPick(deps.pick(), agents, deps.target()?.id ?? null);
    deps.setPick(pick);
    // Back to facing: who was talked to last stays the one that hears when no puppet is faced.
    if (pick === 'puppet') return deps.setTarget(deps.target());
    const next = agents.find((a) => a.id === target);
    deps.setTarget(next ? { id: next.id, name: next.name } : null);
  };

  const here = (): NonNullable<MenuState['here']> => {
    const talking = deps.pick() === 'puppet' ? null : deps.talkKey();
    return deps.talkable().map(({ key, name, state, convo }) => ({
      key,
      name,
      status: STATUS[state],
      talking: key === talking,
      ...(convo !== undefined && deps.personas().personaOf(convo) ? { about: convo } : {}),
    }));
  };

  const actions: Pick<MenuActions, Presses> = {
    agent_power: () => deps.power(),
    agent_target: cycle,
    agent_voices: () => deps.voices().set(!deps.voices().on),
    agent_voice: () => deps.voicePicker().toggle(),
    agent_call: () => deps.windows().callAgent(),
    agent_new: () => deps.windows().newAgent(),
    agent_personas: () => deps.personas().toggle(),
    agent_activity: () => deps.personas().show('activity'),
    agent_cleanup: () => deps.personas().show('cleanup'),
    talk_with: (key) => {
      // Chosen by name: facing another does not take it over.
      deps.setPick('list');
      deps.talkTo(key);
    },
    about: (convo) => deps.personas().editFor(convo),
  };

  const menu = (): Pick<MenuState, 'here' | 'agent' | 'agentTarget' | 'callLabel' | 'newLabel' | 'agentConfig'> => {
    const link = deps.link();
    const agentConfig = agentMenuConfig(link.providers, link.hostedAgent);
    return {
      here: here(),
      // Facing a puppet chooses; the list is one press away.
      agentTarget: deps.pick() === 'puppet' ? 'Whoever you face' : targetText(),
      agent: { on: deps.on(), paired: deps.paired(), link: link.state, count: link.agents },
      // With four buttons in its row there is only room for the short forms.
      callLabel: 'Call here',
      newLabel: link.hostedAgent !== null && link.sessions?.can ? 'New agent' : null,
      ...(agentConfig ? { agentConfig } : {}),
    };
  };

  return { actions, menu, cycle, targetText };
}
