/**
 * What the lobby bridge client offers to choose (minimalBridge/bridgeConfigView.ts, or a legacy bridge's
 * config.toml), each under the section it belongs to, and the words of the speech servers.
 */
import type { AgentLink } from '../../world/agentLink.ts';
import type { BridgeSetting } from '../../world/bridgeV2.ts';
import { OFF, ON, type SectionId, type Setting } from '../registry.ts';

interface Place {
  key: string;
  section: SectionId;
  group: string;
  /** Why changing it to `value` opens something up. */
  why?: (value: string) => string | null;
}

const whenOn = (why: string) => (value: string): string | null => (value === OFF ? null : why);

const FIXED: Readonly<Record<string, Place>> = {
  agent: { key: 'agents.agent', section: 'agents', group: 'Hosted agent', why: () => 'It changes which program runs as your agent' },
  auto_approve: { key: 'agents.auto_approve', section: 'agents', group: 'Hosted agent', why: whenOn('Your agent then runs commands and changes files without asking you') },
  lend: { key: 'agents.lend', section: 'agents', group: 'Lending', why: whenOn('Your friend’s personas then use what your bridge has') },
  'video.quality': { key: 'screens.quality', section: 'screens', group: 'Picture and sound' },
  'video.sound': { key: 'screens.sound', section: 'screens', group: 'Picture and sound', why: whenOn('Your friend then hears what that computer plays') },
  stt: {
    key: 'speech.stt',
    section: 'sound',
    group: 'Speech',
    why: (value) => (value === OFF ? 'You could then no longer answer your agents by voice' : 'What you say into the microphone is sent to that server'),
  },
  tts: { key: 'speech.tts', section: 'sound', group: 'Speech' },
};

const PREFIXED: ReadonlyArray<readonly [prefix: string, Omit<Place, 'key'> & { key: string }]> = [
  ['voice.', { key: 'speech.voice.', section: 'sound', group: 'Voices personas may speak in' }],
  ['mcp.', { key: 'agents.tools.', section: 'agents', group: 'Tools personas may use', why: whenOn('Your agents then reach those tools') }],
  ['remote.', { key: 'agents.bridge.', section: 'agents', group: 'Further bridges', why: whenOn('Your agents then reach that computer') }],
];

function placeOf(key: string): Place {
  const fixed = FIXED[key];
  if (fixed) return fixed;
  const found = PREFIXED.find(([prefix]) => key.startsWith(prefix));
  if (found) {
    const [prefix, place] = found;
    return { ...place, key: place.key + key.slice(prefix.length) };
  }
  // What this build does not know could open up anything, so an agent's change is asked.
  return { key: `bridge.${key}`, section: 'pc', group: 'Lobby bridge', why: () => 'It changes what your lobby bridge does' };
}

const isSwitch = (s: BridgeSetting): boolean => s.options.length === 2 && s.options.every((o) => o.value === ON || o.value === OFF);

export function bridgeSettings(link: () => AgentLink): Setting[] {
  const settings = (link().bridgeConfig?.settings ?? []).map((s): Setting => {
    const { key, section, group, why } = placeOf(s.key);
    const at = { key, section, group, label: s.label, ...(why ? { confirm: why } : {}) };
    const get = (): string => link().bridgeConfig?.settings.find((now) => now.key === s.key)?.value ?? s.value;
    const set = (value: string): void => void link().setBridgeSetting(s.key, value);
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
  const word = (kind: 'stt' | 'tts', field: 'language' | 'model' | 'voice', label: string, help: string): Setting[] => {
    if (!speech.get()[kind]) return [];
    return [{
      key: `speech.${kind}.${field}`,
      section: 'sound',
      group: 'Speech',
      label,
      help,
      kind: 'text',
      max: 64,
      get: () => (speech.get()[kind] as Record<string, string | undefined> | undefined)?.[field] ?? '',
      set: (value) => speech.setWord(kind, field, value),
    }];
  };
  return [
    ...word('stt', 'language', 'Language you speak', LANGUAGE),
    ...word('stt', 'model', 'Speech-to-text model', LEFT),
    ...word('tts', 'voice', 'Agent voice name', LEFT),
    ...word('tts', 'model', 'Text-to-speech model', LEFT),
  ];
}
