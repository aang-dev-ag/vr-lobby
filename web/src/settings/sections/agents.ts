/** The player's own agents: whether they are on, which answers, and how the hosted one is set. */
import type { TalkPick } from '../../world/talkAim.ts';
import type { AgentLink } from '../../world/agentLink.ts';
import type { Setting } from '../registry.ts';

export interface AgentsAccess {
  el: (id: string) => HTMLElement;
  link: () => AgentLink;
  on: () => boolean;
  talkPick: () => TalkPick;
  setTalkPick: (pick: TalkPick) => void;
  personas: {
    /** The player's default assistant; null where there is none. */
    assistant: () => { running: boolean } | null;
    callAssistant: (front: (convo: string) => void) => void;
  };
}

export function agentSettings(page: AgentsAccess): Setting[] {
  const at = (key: string, group: string, label: string, help?: string) => ({ key: `agents.${key}`, section: 'agents' as const, group, label, ...(help ? { help } : {}) });
  const link = page.link();
  const assistant = page.personas.assistant();
  const picks = [{ value: 'puppet', name: 'The one you face' }, { value: 'list', name: 'The one you chose' }];
  const hosted = (['model', 'effort'] as const).flatMap((kind): Setting[] => {
    const selector = link.hostedAgent?.[kind];
    if (!selector?.options.length) return [];
    return [{
      ...at(kind, 'Hosted agent', kind === 'model' ? 'Model' : 'Effort', 'Can be changed while it is idle'),
      kind: 'choice',
      options: () => selector.options,
      get: () => page.link().hostedAgent?.[kind]?.current ?? '',
      set: (value) => void page.link().setAgentConfig(kind, value),
    }];
  });
  return [
    { ...at('on', 'Your agents', 'Personas', 'Connects to your lobby bridge for your agents'), kind: 'toggle', get: page.on, set: () => page.el('btn-ai-toggle').click() },
    { ...at('manage', 'Your agents', 'Personas and agents', 'Add, edit, put away'), kind: 'action', button: () => 'Open', run: () => page.el('btn-personas').click() },
    { ...at('voices', 'Your agents', 'Agent voices', 'What each of your agents speaks in'), kind: 'action', button: () => 'Choose', run: () => page.el('btn-agent-voice').click() },
    { ...at('talk_to', 'Your agents', 'Talk goes to'), kind: 'choice', options: () => picks, get: page.talkPick, set: (pick) => page.setTalkPick(pick as TalkPick) },
    ...(assistant
      ? [{ ...at('assistant', 'Your agents', 'Change settings by talking', assistant.running ? 'Use Talk and say what' : 'Calls your assistant; then use Talk'), kind: 'action' as const, button: () => 'Call assistant', run: () => page.personas.callAssistant((convo) => void page.link().frontConvo(convo)) }]
      : []),
    ...hosted,
  ];
}
