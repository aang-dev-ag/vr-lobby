/** Personas: whether they are on, which one hears the player, and how the one in front thinks. */
import type { TalkPick } from '../../agents/talk/talkAim.ts';
import type { AgentLink } from '../../agents/agentLink.ts';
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
  /** Opens the Voice recorder window to save custom voice templates. */
  openVoiceRecorder?: () => void;
}

export function personaSettings(page: AgentsAccess): Setting[] {
  const at = (key: string, group: string, label: string, keywords: string, help?: string) => ({ key: `agents.${key}`, section: 'personas' as const, group, label, keywords, ...(help ? { help } : {}) });
  const link = page.link();
  const assistant = page.personas.assistant();
  const picks = [{ value: 'puppet', name: 'The one you face' }, { value: 'list', name: 'The one you chose' }];
  const FACED = { model: ['Model of the persona you face', 'AI smarter better clever dumb faster slow brain'], effort: ['Thinking effort of the persona you face', 'AI reasoning think harder deeper quicker slow'] } as const;
  const faced = (['model', 'effort'] as const).flatMap((kind): Setting[] => {
    const selector = link.hostedAgent?.[kind];
    if (!selector?.options.length) return [];
    return [{
      ...at(kind, 'The persona you face', FACED[kind][0], FACED[kind][1], 'Changes at once; in the middle of a turn, when the turn ends'),
      kind: 'choice',
      options: () => selector.options,
      get: () => page.link().hostedAgent?.[kind]?.current ?? '',
      set: (value) => void page.link().setAgentConfig(kind, value),
    }];
  });
  return [
    { ...at('on', 'Talking to them', 'AI personas', 'agents bots characters assistant enable disable stop connect', 'The switch for all AI in the room; it connects to your bridge'), kind: 'toggle', get: page.on, set: () => page.el('btn-ai-toggle').click() },
    { ...at('talk_to', 'Talking to them', 'Which persona hears you', 'talk goes to who listens answers replies wrong target address AI'), kind: 'choice', options: () => picks, get: page.talkPick, set: (pick) => page.setTalkPick(pick as TalkPick) },
    ...(assistant
      ? [{ ...at('assistant', 'Talking to them', 'Call the Assistant', 'AI help voice control change settings by talking ask tell say', assistant.running ? 'Use Talk and say which setting to change' : 'It comes to you; then use Talk and say which setting to change'), kind: 'action' as const, button: () => 'Call', run: () => page.personas.callAssistant((convo) => void page.link().frontConvo(convo)) }]
      : []),
    { ...at('manage', 'Your personas', 'Edit personas and their voices', 'AI add manage new create delete remove rename character bot traits instructions sound like colour color put away bring back', 'Voice, name, character, and what each may do'), kind: 'action', button: () => 'Open', run: () => page.el('btn-personas').click() },
    ...(page.openVoiceRecorder
      ? [{ ...at('record_voice', 'Your personas', 'Record a voice template', 'voice clone record clip template sample microphone custom guppy luxtts', 'Record a short clip for a custom voice'), kind: 'action' as const, button: () => 'Open', run: () => page.openVoiceRecorder?.() }]
      : []),
    // The window it opens has nothing to choose with today's bridge: a persona's voice is among its details.
    { ...at('voices', 'Your personas', 'Voices of personas in the room', 'voice'), hidden: true, kind: 'action', button: () => 'Choose', run: () => page.el('btn-agent-voice').click() },
    ...faced,
  ];
}
