/**
 * What the Voices window shows, from its state alone: the reusable parts (ui/elements.ts) and what
 * pressing them asks for. A voice's name comes from the bridge's configuration and is drawn as text.
 */
import { Button, Divider, Item, Label, Row, Text, Toggle, Window, type UiContent, type UiElement } from '../../ui/elements.ts';
import type { VoiceBody } from './choices.ts';
import { describeVoice, groupVoices, voiceSummary, type GenderFilter, type VoiceInfo } from './describe.ts';

/** How it stands with the player's bridge. */
export type PickerLink =
  /** Not connected. */
  | 'off'
  /** Connected, and still to say how its voices stand. */
  | 'asking'
  /** A bridge from before the picker: its voices can be seen at most, not chosen. */
  | 'old'
  /** A bridge on which a voice is a persona's, not a puppet's. */
  | 'personas'
  /** It has no voice set up, or one that speaks with a single voice. */
  | 'none'
  | 'ready';

export interface PickerModel {
  link: PickerLink;
  /** The names the bridge lists. With an `old` bridge: what its settings show, to read only. */
  voices: readonly string[];
  /** The voice of an agent without a choice, if it has a name. */
  usual: string | null;
  /** The player's agents that stand in the room. */
  bodies: readonly VoiceBody[];
  /** The puppet the choice is for; null: there is none. */
  target: string | null;
  /** That one's voice now; null: the usual one. */
  current: string | null;
  /** The voice that was pressed and not kept yet: `undefined` for none, null for the usual one. */
  heard: string | null | undefined;
  /** What became of the last sample, in words; '' for nothing to say. */
  sample: string;
  filter: GenderFilter;
  screen: 'voices' | 'who';
  /** The player hears puppets' voices. */
  voicesOn: boolean;
  /** Why the bridge did not take the last choice. */
  problem: string;
}

export interface PickerActions {
  /** A voice was pressed: it is heard from the puppet, and can then be kept. Null: the usual voice. */
  hear: (voice: string | null) => void;
  /** The voice that was heard becomes the puppet's. */
  keep: () => void;
  filter: (filter: GenderFilter) => void;
  screen: (screen: PickerModel['screen']) => void;
  target: (puppet: string) => void;
  setVoices: (on: boolean) => void;
}

const WHY: Readonly<Record<Exclude<PickerLink, 'ready'>, string>> = {
  off: 'Your lobby bridge is not connected: turn your agent on first. The voices come from the bridge on your PC.',
  asking: 'Asking your bridge for its voices…',
  old: 'Your lobby bridge has to update before a voice can be chosen and heard here. It updates by itself; until then, ask your agent to change its voice.',
  personas: 'With this bridge a voice belongs to a persona: choose it under Personas.',
  none: 'Your lobby bridge has no voices to choose from. They are set up under [tts] in its configuration, as the bridge’s README says under Voices.',
};

const FILTERS: ReadonlyArray<readonly [GenderFilter, string]> = [['all', 'All'], ['female', 'Female'], ['male', 'Male']];

/** A button that is the same control from one drawing to the next, so that a press survives the window being drawn again. */
const keyed = (label: string, press: () => void, key: string, on: boolean): UiElement => ({ type: 'Button', label, style: on ? 'primary' : 'normal', on, press, key });

/** In a line: `Alan (British)`; for the usual voice, that it is the usual one. */
export function voiceName(voice: string | null, usual: string | null): string {
  if (voice === null) return usual === null ? 'the usual voice' : `the usual voice, ${describeVoice(usual).label}`;
  const info = describeVoice(voice);
  return `${info.label} (${info.accent})`;
}

function voiceItem(m: PickerModel, a: PickerActions, info: VoiceInfo, choosing: boolean): UiElement {
  const marks = [m.current === info.id ? '✓ ' : '', m.heard === info.id ? '▶ ' : ''].join('');
  const detail = [info.gender ?? 'not marked female or male', info.quality ? `${info.quality} quality` : '', info.id === m.usual ? 'the usual voice' : ''].filter(Boolean).join(' · ');
  return Item(`${marks}${info.label}`, detail, choosing ? () => a.hear(info.id) : undefined);
}

function who(m: PickerModel, a: PickerActions): UiElement[] {
  return [
    Label('Whose voice?'),
    ...m.bodies.map((body) => Item(body.puppet === m.target ? `✓ ${body.name}` : body.name, '', () => a.target(body.puppet))),
    Button('Back', () => a.screen('voices')),
  ];
}

function voices(m: PickerModel, a: PickerActions, target: VoiceBody | null): UiElement[] {
  const out: UiElement[] = [];
  const choosing = m.link === 'ready' && target !== null;
  if (m.link !== 'ready') out.push(Text(WHY[m.link], m.link === 'asking' ? 'muted' : 'warn'));
  else if (target === null) out.push(Text('None of your agents stands in the room now. A voice is chosen for an agent’s puppet.', 'warn'));
  else if (m.bodies.length > 1) out.push(Item(`For ${target.name}`, 'Press to choose another of your agents', () => a.screen('who')));
  if (m.problem) out.push(Text(m.problem, 'bad'));
  if (m.link === 'ready' && !m.voicesOn) {
    out.push(Text('Agents’ voices are muted for you, so pressing a voice plays nothing. You can still keep one.', 'warn'), Toggle('Hear agents’ voices', false, (on) => a.setVoices(on)));
  }
  if (m.voices.length === 0) {
    if (m.link === 'ready') out.push(Text('Your bridge lists no voices, so there is only its usual one. List them under tts.voices in its configuration.', 'muted'));
    return out;
  }
  out.push(Row(FILTERS.map(([id, label]) => keyed(label, () => a.filter(id), `filter:${id}`, m.filter === id))));
  if (choosing) out.push(Item(`${m.current === null ? '✓ ' : ''}${m.heard === null ? '▶ ' : ''}Usual voice`, m.usual ? `${voiceSummary(describeVoice(m.usual))} · what agents speak in without a choice` : 'What agents speak in without a choice', () => a.hear(null)));
  const groups = groupVoices(m.voices, m.filter);
  for (const group of groups) {
    out.push(Divider(), Label(group.accent));
    for (const info of group.voices) out.push(voiceItem(m, a, info, choosing));
  }
  if (groups.length === 0) out.push(Text('No voice here is marked that way.', 'muted'));
  if (m.filter !== 'all') out.push(Text('A voice that is not marked female or male is listed under both.', 'muted'));
  return out;
}

function footer(m: PickerModel, a: PickerActions, target: VoiceBody | null): UiElement[] {
  if (m.link !== 'ready' || target === null || m.screen !== 'voices') return [];
  const out: UiElement[] = [];
  if (m.sample) out.push(Text(m.sample, 'muted'));
  if (m.heard !== undefined && m.heard !== m.current) {
    out.push(keyed(`Keep ${voiceName(m.heard, m.usual)} for ${target.name}`, () => a.keep(), `keep:${m.heard ?? ''}:${target.puppet}`, true));
  } else {
    out.push(Text(`${target.name} speaks in ${voiceName(m.current, m.usual)}. Press a voice to hear it from ${target.name}.`));
  }
  return out;
}

export function voicePickerContent(m: PickerModel, a: PickerActions): UiContent {
  const target = m.bodies.find((b) => b.puppet === m.target) ?? null;
  return {
    ...Window('Voices', m.screen === 'who' && m.link === 'ready' ? who(m, a) : voices(m, a, target)),
    subtitle: target && m.link === 'ready' ? `For ${target.name}` : 'What your agents speak in',
    footer: footer(m, a, target),
  };
}
