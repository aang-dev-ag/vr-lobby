/**
 * What the bridge client offers to choose (minimalBridge/bridgeConfigView.ts), each under the section it belongs to and by the name the menu has for it, and the words of the speech services.
 */
import type { AgentLink } from '../../agents/agentLink.ts';
import type { BridgeSetting } from '../../agents/linkFrames.ts';
import { OFF, ON, type SectionId, type Setting } from '../registry.ts';
import { PC_SOUND_GROUP } from './screens.ts';

interface Place {
  key: string;
  section: SectionId;
  group: string;
  /** What the menu calls it, in place of the bridge client's own word; `name` is what follows a prefix. */
  label?: (name: string) => string;
  help?: string;
  keywords?: string;
  /** A setting on a service's page does the same (services.ts): this one is for agents only. */
  hidden?: true;
  /** Why changing it to `value` opens something up. */
  why?: (value: string) => string | null;
}

/** Which service does what: on the page of each service a player sets the same. */
const IN_USE = 'In use';

const whenOn = (why: string) => (value: string): string | null => (value === OFF ? null : why);

const FIXED: Readonly<Record<string, Place>> = {
  agent: { key: 'agents.agent', section: 'setup', group: IN_USE, hidden: true, why: () => 'It changes which program runs as your agent' },
  permissions: {
    key: 'agents.permissions',
    section: 'personas',
    group: 'Ask first',
    label: () => 'Ask before acting',
    help: 'How much your personas do on your PC without asking you. One persona alone: Edit personas and their voices',
    keywords: 'AI permissions permission allowed allow auto approve confirm plan unasked asking always every time yes trust',
  },
  'video.quality': {
    key: 'screens.quality',
    section: 'screens',
    group: 'Picture',
    label: () => 'Quality of your PC’s screens',
    help: 'How sharp the screens shown from your PC are sent; sharper needs a faster connection',
    keywords: 'screen resolution 4k 1440p 1080p 720p blurry fuzzy pixelated text read sharp sharper laggy choppy stutter slow fps frame rate bitrate streaming',
  },
  'video.sound': {
    key: 'screens.sound',
    section: 'sound',
    group: PC_SOUND_GROUP,
    help: 'Whether a screen your bridge shows is heard in the room. “Share your PC’s sound” takes its place for your own PC',
    keywords: 'audio video movie film game computer pc music youtube stream hear silent',
    why: whenOn('Your friend then hears what that computer plays'),
  },
  stt: {
    key: 'speech.stt',
    section: 'setup',
    group: IN_USE,
    hidden: true,
    why: (value) => (value === OFF ? 'You could then no longer answer your agents by voice' : 'What you say into the microphone is sent to that server'),
  },
  tts: { key: 'speech.tts', section: 'setup', group: IN_USE, hidden: true },
};

const PREFIXED: ReadonlyArray<readonly [prefix: string, Omit<Place, 'key'> & { key: string }]> = [
  ['voice.', { key: 'speech.voice.', section: 'setup', group: IN_USE, hidden: true }],
  ['mcp.', { key: 'agents.tools.', section: 'setup', group: IN_USE, hidden: true, why: whenOn('Your agents then reach those tools') }],
  [
    'remote.',
    {
      key: 'agents.bridge.',
      section: 'setup',
      group: 'Bridge',
      label: (name) => `Use the bridge on ${name}`,
      help: 'Another computer of yours, reached through this one',
      keywords: 'other second pc laptop remote',
      why: whenOn('Your agents then reach that computer'),
    },
  ],
];

function placeOf(key: string): Place {
  const fixed = FIXED[key];
  if (fixed) return fixed;
  const found = PREFIXED.find(([prefix]) => key.startsWith(prefix));
  if (found) {
    const [prefix, place] = found;
    const name = key.slice(prefix.length);
    return { ...place, key: place.key + name, ...(place.label ? { label: () => place.label!(name) } : {}) };
  }
  // What this build does not know could open up anything, so an agent's change is asked.
  return { key: `bridge.${key}`, section: 'setup', group: 'Advanced', keywords: 'bridge', why: () => 'It changes what your bridge does' };
}

const isSwitch = (s: BridgeSetting): boolean => s.options.length === 2 && s.options.every((o) => o.value === ON || o.value === OFF);

/** `chose`: the player set one of the bridge's settings, by its key there. */
export function bridgeSettings(link: () => AgentLink, chose: (key: string, value: string) => void = () => {}): Setting[] {
  const settings = (link().bridgeConfig?.settings ?? []).map((s): Setting => {
    const { key, section, group, label, help, keywords, hidden, why } = placeOf(s.key);
    const at = { key, section, group, label: label?.('') ?? s.label, ...(help ? { help } : {}), ...(keywords ? { keywords } : {}), ...(hidden ? { hidden } : {}), ...(why ? { confirm: why } : {}) };
    const get = (): string => link().bridgeConfig?.settings.find((now) => now.key === s.key)?.value ?? s.value;
    const set = (value: string): void => {
      link().setBridgeSetting(s.key, value);
      chose(s.key, value);
    };
    if (isSwitch(s)) return { ...at, kind: 'toggle', get: () => get() === ON, set: (on) => set(on ? ON : OFF) };
    return { ...at, kind: 'choice', options: () => s.options, get, set };
  });
  return [...settings, ...speechWords(link)];
}

const LANGUAGE = 'A code such as "en" or "cs"; empty leaves it to the server';
const LEFT = 'Empty leaves it to the server';

/** A speech server's own words, which the manifest does not list. */
function speechWords(link: () => AgentLink): Setting[] {
  const speech = link().speechPrefs;
  if (!speech) return [];
  const word = (kind: 'stt' | 'tts', field: 'language' | 'model' | 'voice', label: string, keywords: string, help: string): Setting[] => {
    if (!speech.get()[kind]) return [];
    // The language is a player's own, so it is with their microphone; the rest is on the page of the speech service in use (services/view.ts), which has the language too.
    const where = field === 'language' ? { section: 'sound' as const, group: 'Your voice' } : { section: 'setup' as const, service: `speech.${kind}`, group: 'Speech' };
    return [{
      key: `speech.${kind}.${field}`,
      ...where,
      label,
      help,
      keywords,
      kind: 'text',
      max: 64,
      get: () => (speech.get()[kind] as Record<string, string | undefined> | undefined)?.[field] ?? '',
      set: (value) => speech.setWord(kind, field, value),
    }];
  };
  return [
    ...word('stt', 'language', 'Language you speak', 'english accent mishears wrong words understand recognition dictation speech to text', LANGUAGE),
    ...word('stt', 'model', 'Speech-to-text model', 'dictation whisper', LEFT),
    ...word('tts', 'voice', 'Voice name for personas', 'text to speech speak', LEFT),
    ...word('tts', 'model', 'Voice model for personas', 'text to speech speak', LEFT),
  ];
}
