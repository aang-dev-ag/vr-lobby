/**
 * `settings_get` and `settings_set`: the assistant persona (template.ts) changes the lobby page's own
 * settings, which are kept in this browser where no file edit reaches them. No other conversation is
 * offered the tools. What lets an agent run commands unasked or lends from this computer is not among them, and
 * speech to text is not turned off, as the player answers by voice.
 */
import type { BridgeSetting } from '../../world/linkFrames.ts';
import type { McpSession, McpToolDefinition, McpToolProvider, McpToolResult, SpeechToTextPrefs, TextToSpeechPrefs } from '../contracts.ts';

/** The settings of the wrist menu that may be changed by talking. */
const MENU_KEYS = new Set(['video.quality', 'video.sound', 'stt', 'tts']);

/** What is stored but has no control in the menu: the words are the speech server's own. */
const WORD_KEYS = ['stt.language', 'stt.model', 'tts.voice', 'tts.model'] as const;
type WordKey = (typeof WORD_KEYS)[number];
const MAX_WORD = 64;
const LANGUAGE = /^[a-z]{2,3}(-[a-z0-9]{2,8})?$/i;

export interface SpeechPrefs {
  stt?: SpeechToTextPrefs | undefined;
  tts?: TextToSpeechPrefs | undefined;
}

export interface SettingsAccess {
  /** As the wrist menu offers them. */
  menu(): readonly BridgeSetting[];
  /** Chooses one of the menu's options. */
  choose(key: string, value: string): boolean;
  speech(): SpeechPrefs;
  /** Stores new speech settings. */
  setSpeech(change: (speech: SpeechPrefs) => SpeechPrefs): void;
}

export const SETTINGS_TOOLS: McpToolDefinition[] = [
  {
    name: 'settings_get',
    description: 'The settings of your player’s lobby page that you can change: each with its key, its value and, where only some values are possible, the options.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'settings_set',
    description: 'Changes one setting from settings_get. An empty value clears a voice, model or language, which leaves it to the server.',
    inputSchema: {
      type: 'object',
      properties: { key: { type: 'string' }, value: { type: 'string' } },
      required: ['key', 'value'],
      additionalProperties: false,
    },
  },
];

const answer = (text: string): McpToolResult => ({ content: [{ type: 'text', text }] });
const refuse = (text: string): McpToolResult => ({ ...answer(text), isError: true });

const isWordKey = (key: string): key is WordKey => (WORD_KEYS as readonly string[]).includes(key);

const word = (speech: SpeechPrefs, key: WordKey): string | undefined => {
  if (key === 'stt.language') return speech.stt?.language;
  if (key === 'stt.model') return speech.stt?.model;
  if (key === 'tts.voice') return speech.tts?.voice;
  return speech.tts?.model;
};

const offered = (access: SettingsAccess): BridgeSetting[] =>
  access
    .menu()
    .filter((s) => MENU_KEYS.has(s.key))
    .map((s) => (s.key === 'stt' ? { ...s, options: s.options.filter((o) => o.value !== 'off') } : s));

function list(access: SettingsAccess): McpToolResult {
  const speech = access.speech();
  // A voice or a model is the speech server's: without one chosen there is nothing to set.
  const words = WORD_KEYS.filter((key) => (key.startsWith('stt.') ? speech.stt : speech.tts)).map((key) => ({ key, value: word(speech, key) ?? '' }));
  return answer(JSON.stringify([...offered(access), ...words]));
}

function setWord(access: SettingsAccess, key: WordKey, value: string): McpToolResult {
  const [kind, field] = key.split('.') as ['stt' | 'tts', 'language' | 'model' | 'voice'];
  if (!access.speech()[kind]) return refuse(`choose "${kind}" first: nothing is set up to take a ${field}`);
  if (value.length > MAX_WORD || /\p{Cc}/u.test(value)) return refuse(`a ${field} is at most ${MAX_WORD} characters on one line`);
  if (field === 'language' && value !== '' && !LANGUAGE.test(value)) return refuse('a language is a code such as "en" or "cs"');
  access.setSpeech((speech) => {
    const before = speech[kind];
    if (!before) return speech;
    const next: Record<string, unknown> = { ...before };
    if (value === '') delete next[field];
    else next[field] = value;
    return { ...speech, [kind]: next };
  });
  return answer(`${key} is now ${value === '' ? 'left to the server' : value}`);
}

function set(access: SettingsAccess, args: Record<string, unknown>): McpToolResult {
  const { key, value } = args;
  if (typeof key !== 'string' || typeof value !== 'string') return refuse('key and value are both text');
  if (isWordKey(key)) return setWord(access, key, value);
  const setting = offered(access).find((s) => s.key === key);
  if (!setting) return refuse('that setting cannot be changed from here: see settings_get');
  if (!setting.options.some((o) => o.value === value)) return refuse(`not one of the options of ${key}: see settings_get`);
  return access.choose(key, value) ? answer(`${key} is now ${value}`) : refuse('it could not be changed: the bridge is not there');
}

export const isSettingsTool = (name: string): boolean => SETTINGS_TOOLS.some((t) => t.name === name);

export function createSettingsTools(access: SettingsAccess, isAssistant: (session: McpSession) => boolean): McpToolProvider {
  return {
    tools: (session) => (isAssistant(session) ? SETTINGS_TOOLS : []),
    async call(session, name, args): Promise<McpToolResult> {
      if (!isAssistant(session)) return refuse('only your player’s assistant has this tool');
      if (name === 'settings_get') return list(access);
      if (name === 'settings_set') return set(access, args);
      return refuse('there is no such tool');
    },
  };
}
