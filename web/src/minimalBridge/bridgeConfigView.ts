/**
 * What a Minimal Bridge offers to choose, and what it says of itself, for the config menu (settings/sections/bridge.ts). The facts are what its manifest says, and are only
 * read. The settings are the player's own, kept in this browser (the `prefs` store): the bridge is told
 * nothing, and nothing here can change its config.toml.
 */
import type { AgentConfigSelector } from '../agentUi/types.ts';
import type { BridgeConfig } from '../world/bridgeSettings.ts';
import type { BridgeFact, BridgeSetting, SettingOption } from '../world/linkFrames.ts';
import type { AgentLinkState } from '../world/agentLink.ts';
import { offerId } from '../services/store.ts';
import type { MinimalBridgePrefs, RemoteBridge, SpeechToTextPrefs, TextToSpeechPrefs, VideoStreamPrefs } from './contracts.ts';
import { DEFAULT_STREAM_PREFS } from './videoAdapter.ts';
import type { Manifest, Provides } from './wire.ts';

export const VIDEO_PRESETS: ReadonlyArray<{ id: string; name: string; prefs: Omit<VideoStreamPrefs, 'app'> }> = [
  { id: 'low', name: '720p, 30 fps', prefs: { width: 1280, height: 720, fps: 30, bitrate_kbps: 8000 } },
  { id: 'medium', name: '1080p, 60 fps', prefs: { width: 1920, height: 1080, fps: 60, bitrate_kbps: 30000 } },
  { id: 'high', name: '1440p, 60 fps', prefs: { width: 2560, height: 1440, fps: 60, bitrate_kbps: 60000 } },
  { id: 'ultra', name: '4K, 60 fps', prefs: { width: 3840, height: 2160, fps: 60, bitrate_kbps: 100000 } },
  { id: 'max', name: '4K, 90 fps', prefs: { width: 3840, height: 2160, fps: 90, bitrate_kbps: 140000 } },
];

const OFF = 'off';
const ON = 'on';
const SWITCH: SettingOption[] = [
  { value: ON, name: 'On' },
  { value: OFF, name: 'Off' },
];
/** `on`: the screens are this PC's, which is heard anyway. `here`: another computer's, played here as well. */
const HERE = 'here';
const ROOM = 'room';
const SOUND: SettingOption[] = [
  { value: ON, name: 'On: this PC’s screen' },
  { value: ROOM, name: 'On: this PC, from the screen' },
  { value: HERE, name: 'On: another PC’s screen' },
  { value: OFF, name: 'Off' },
];

const REMOTE_KEY = 'remote.';
const MCP_OFFER_KEY = 'mcp.';
const VOICE_OFFER_KEY = 'voice.';

/** The endpoints of the first bridge that are spoken to as further bridges. */
const tunnels = (remotes: readonly RemoteBridge[]): Set<string> =>
  new Set(remotes.flatMap((r) => (r.kind === 'tunneled' ? [r.endpoint_id] : [])));

type SpeechChoice = { protocol: SpeechToTextPrefs['protocol'] | TextToSpeechPrefs['protocol']; source: string };

const choiceValue = (choice: SpeechChoice | undefined): string => (choice ? `${choice.protocol}:${choice.source}` : OFF);

/** What the manifest has that could turn speech to text. */
function sttChoices(manifest: Manifest, remotes: readonly RemoteBridge[] = []): Array<{ protocol: SpeechToTextPrefs['protocol']; source: string }> {
  const by = { ws: ['deepgram', 'openai-realtime'], http: ['openai-batch'], tcp: ['wyoming'], udp: [] } as const;
  const bridges = tunnels(remotes);
  return [
    ...manifest.endpoints.filter((e) => !bridges.has(e.id)).flatMap((e) => by[e.protocol].map((protocol) => ({ protocol, source: e.id }))),
    ...manifest.executables.filter((e) => e.kind === 'oneshot-file').map((e) => ({ protocol: 'oneshot-file' as const, source: e.id })),
  ];
}

type TtsChoice = { protocol: TextToSpeechPrefs['protocol']; source: string };

function ttsChoices(manifest: Manifest): TtsChoice[] {
  const by = { http: 'openai-http', tcp: 'wyoming' } as const;
  return [
    ...manifest.endpoints.flatMap((e): TtsChoice[] =>
      e.protocol === 'http' || e.protocol === 'tcp' ? [{ protocol: by[e.protocol], source: e.id }] : [],
    ),
    ...manifest.executables.filter((e) => e.kind === 'oneshot-file').map((e): TtsChoice => ({ protocol: 'oneshot-file', source: e.id })),
  ];
}

/** For an entry that does not say what it is for: how its id says which way it goes. */
const SPEAKS = /tts|voice|say|speak|piper|kokoro/i;
const LISTENS = /stt|whisper|transcri|dictat/i;

/** What an entry's configuration says it is for; undefined where it says nothing. */
const providesOf = (manifest: Manifest, id: string): readonly Provides[] | undefined =>
  (manifest.executables.find((e) => e.id === id) ?? manifest.endpoints.find((e) => e.id === id))?.provides;

/**
 * The sources worth offering to speak or to write down speech: those whose entry says so (`provides`). For an
 * entry that does not say: a program that runs once can be anything (`git pull`), so it is offered only when its
 * id says it does this; an endpoint is left out when its id says the other way round, or it is an MCP server (T3
 * Code's, or one whose tools are offered). What was chosen before stays.
 */
function speechSources<T extends SpeechChoice>(choices: readonly T[], kind: 'tts' | 'stt', manifest: Manifest, prefs: MinimalBridgePrefs): T[] {
  const before = kind === 'tts' ? [prefs.tts, ...(prefs.voice_offers ?? [])] : [prefs.stt];
  const chosen = new Set(before.map((v) => v && choiceValue(v)));
  const tools = new Set(prefs.mcp_offers ?? []);
  const [own, other] = kind === 'tts' ? [SPEAKS, LISTENS] : [LISTENS, SPEAKS];
  return choices.filter((c) => {
    if (chosen.has(choiceValue(c))) return true;
    const provides = providesOf(manifest, c.source);
    if (provides) return provides.includes(kind);
    if (c.protocol === 'oneshot-file') return own.test(c.source);
    if (other.test(c.source) && !own.test(c.source)) return false;
    return !(tools.has(c.source) || c.source === 't3' || c.source.endsWith('/t3'));
  });
}

/** Every voice source the manifest offers, for the player's own personas to pick among. */
export function ttsSources(manifest: Manifest, prefs: MinimalBridgePrefs): TextToSpeechPrefs[] {
  return speechSources(ttsChoices(manifest), 'tts', manifest, prefs);
}

/** The speech to text known by `id` (services/store.ts `offerId`); the player's own words for it where it is theirs. */
export function sttPrefsOf(manifest: Manifest, prefs: MinimalBridgePrefs, id: string): SpeechToTextPrefs | null {
  if (prefs.stt && offerId(prefs.stt.source) === id) return prefs.stt;
  return sttChoices(manifest, prefs.remotes).find((c) => offerId(c.source) === id) ?? null;
}

const speechOptions = (choices: readonly SpeechChoice[]): SettingOption[] => [
  { value: OFF, name: 'Off' },
  ...choices.map((c) => ({ value: choiceValue(c), name: `${c.source} (${c.protocol})` })),
];

const presetOf = (prefs: MinimalBridgePrefs, sources: readonly string[]): string => {
  const chosen = sources.map((id) => prefs.video[id]).find(Boolean) ?? DEFAULT_STREAM_PREFS;
  const found = VIDEO_PRESETS.find((p) => p.prefs.width === chosen.width && p.prefs.height === chosen.height && p.prefs.fps === chosen.fps);
  return found?.id ?? 'custom';
};

type RemoteStatus = { id: string; state: AgentLinkState };

function facts(manifest: Manifest, remotes: readonly RemoteStatus[]): BridgeFact[] {
  const list = (items: readonly string[]): string => items.join(', ') || 'none';
  const { features } = manifest;
  return [
    { label: 'Programs', value: list(manifest.executables.map((e) => e.id)) },
    { label: 'Endpoints', value: list(manifest.endpoints.map((e) => `${e.id} (${e.protocol})`)) },
    { label: 'Screens', value: list(manifest.video.map((v) => (v.control ? `${v.id} (control)` : v.id))) },
    ...(remotes.length ? [{ label: 'Bridges', value: list(remotes.map((r) => `${r.id} (${r.state})`)) }] : []),
    { label: 'MCP address', value: manifest.mcp_ingress?.url ?? 'off' },
    {
      label: 'Also allowed',
      value: list([...(features.web_fetch ? ['reading web pages'] : []), ...(features.open_url ? ['opening links'] : []), ...(features.file_read ? ['reading files'] : [])]),
    },
  ];
}

export interface ConfigViewInput {
  /** Of all bridges together (federatedTransport.ts). */
  manifest: Manifest;
  /** Of the first bridge: its `ws` endpoints may be further bridges. */
  primary: Manifest;
  remotes: readonly RemoteStatus[];
  prefs: MinimalBridgePrefs;
  /** The agents there are to choose from, and the one in use. */
  agents: readonly string[];
  agent: string | null;
  /** The permission modes of the agent in use, and the one chosen; null while there is no agent. */
  permissions: AgentConfigSelector | null;
  problem: string;
  /** Whether "from the screen" is offered for a screen's sound (audio/lobbyOutput.ts `roomSoundTrial`). */
  roomSound?: boolean;
}

export function buildBridgeConfig({ manifest, primary, remotes, prefs, agents, agent, permissions, problem, roomSound }: ConfigViewInput): BridgeConfig {
  const settings: BridgeSetting[] = [];
  if (agents.length > 0) {
    settings.push({ key: 'agent', label: 'Agent', value: agent ?? '', options: agents.map((id) => ({ value: id, name: id })) });
  }
  const screens = manifest.video.map((v) => v.id);
  if (screens.length > 0) {
    settings.push({
      key: 'video.quality',
      label: 'Screen quality',
      value: presetOf(prefs, screens),
      options: VIDEO_PRESETS.map((p) => ({ value: p.id, name: p.name })),
    });
    // Both hold at once for the screens that play (videoAdapter.ts `prefsChanged`).
    // "From the screen" is a trial (audio/lobbyOutput.ts): where it is off, it is not offered, and one stored is plain "On".
    const sound = prefs.screen_sound !== true ? OFF : prefs.screen_sound_here === true ? HERE : prefs.screen_sound_room === true && roomSound ? ROOM : ON;
    settings.push({ key: 'video.sound', label: 'Screen sound', value: sound, options: roomSound ? SOUND : SOUND.filter((o) => o.value !== ROOM) });
  }
  const stt = speechSources(sttChoices(manifest, prefs.remotes), 'stt', manifest, prefs);
  if (stt.length > 0) settings.push({ key: 'stt', label: 'Speech to text', value: choiceValue(prefs.stt), options: speechOptions(stt) });
  const tts = speechSources(ttsChoices(manifest), 'tts', manifest, prefs);
  if (tts.length > 0) settings.push({ key: 'tts', label: 'Agent voice', value: choiceValue(prefs.tts), options: speechOptions(tts) });
  if (tts.length > 1) {
    const extraVoices = new Set((prefs.voice_offers ?? []).map((v) => `${v.protocol}:${v.source}`));
    for (const choice of tts) {
      const id = choiceValue(choice);
      if (prefs.tts && choiceValue(prefs.tts) === id) continue;
      settings.push({ key: `${VOICE_OFFER_KEY}${id}`, label: `Persona voice: ${choice.source} (${choice.protocol})`, value: extraVoices.has(id) ? ON : OFF, options: SWITCH });
    }
  }
  const speechEndpoints = new Set([prefs.stt?.source, prefs.tts?.source].filter(Boolean));
  const mcpOffered = new Set(prefs.mcp_offers ?? []);
  for (const { id, protocol, provides } of manifest.endpoints) {
    if (protocol !== 'http' || speechEndpoints.has(id)) continue;
    if (provides && !provides.includes('mcp') && !mcpOffered.has(id)) continue;
    settings.push({ key: `${MCP_OFFER_KEY}${id}`, label: `MCP tools: ${id}`, value: mcpOffered.has(id) ? ON : OFF, options: SWITCH });
  }
  const bridges = tunnels(prefs.remotes);
  for (const { id, protocol } of primary.endpoints) {
    if (protocol !== 'ws') continue;
    settings.push({ key: `${REMOTE_KEY}${id}`, label: `Bridge: ${id}`, value: bridges.has(id) ? ON : OFF, options: SWITCH });
  }
  if (permissions) {
    const options = permissions.options.map((o) => ({ value: o.value, name: o.note ? `${o.name}: ${o.note}` : o.name }));
    settings.push({ key: 'permissions', label: 'Permissions', value: permissions.current, options });
  }
  return { facts: facts(manifest, remotes), settings, problem };
}

/**
 * What a chosen value does to the preferences, for the settings that are only preferences; null for the
 * others (`agent`, `permissions`), which the agent host carries out.
 */
export function prefsChange(key: string, value: string, manifest: Manifest): ((prefs: MinimalBridgePrefs) => MinimalBridgePrefs) | null {
  if (key.startsWith(REMOTE_KEY)) {
    const id = key.slice(REMOTE_KEY.length);
    const others = (prefs: MinimalBridgePrefs): RemoteBridge[] => prefs.remotes.filter((r) => r.id !== id);
    if (value !== ON) return (prefs) => ({ ...prefs, remotes: others(prefs) });
    // The first bridge puts the other's secret into the stream itself.
    return (prefs) => ({ ...prefs, remotes: [...others(prefs), { id, kind: 'tunneled', endpoint_id: id, token: '' }] });
  }
  if (key.startsWith(MCP_OFFER_KEY)) {
    const id = key.slice(MCP_OFFER_KEY.length);
    if (!manifest.endpoints.some((e) => e.id === id && e.protocol === 'http')) return null;
    return (prefs) => {
      const others = (prefs.mcp_offers ?? []).filter((x) => x !== id);
      return { ...prefs, mcp_offers: value === ON ? [...others, id] : others };
    };
  }
  if (key.startsWith(VOICE_OFFER_KEY)) {
    const id = key.slice(VOICE_OFFER_KEY.length);
    const found = ttsChoices(manifest).find((c) => choiceValue(c) === id);
    if (!found) return null;
    return (prefs) => {
      const others = (prefs.voice_offers ?? []).filter((x) => choiceValue(x) !== id);
      return { ...prefs, voice_offers: value === ON ? [...others, found] : others };
    };
  }
  if (key === 'video.sound') {
    return (prefs) => ({ ...prefs, screen_sound: value !== OFF, screen_sound_here: value === HERE, screen_sound_room: value === ROOM });
  }
  if (key === 'video.quality') {
    const preset = VIDEO_PRESETS.find((p) => p.id === value);
    if (!preset) return null;
    return (prefs) => ({
      ...prefs,
      video: Object.fromEntries(manifest.video.map((v) => [v.id, { ...preset.prefs, app: prefs.video[v.id]?.app ?? DEFAULT_STREAM_PREFS.app }])),
    });
  }
  if (key === 'stt') {
    const found = sttChoices(manifest).find((c) => choiceValue(c) === value);
    return ({ stt: before, ...prefs }) => (found ? { ...prefs, stt: before && choiceValue(before) === value ? before : found } : prefs);
  }
  if (key === 'tts') {
    const found = ttsChoices(manifest).find((c) => choiceValue(c) === value);
    return ({ tts: before, ...prefs }) => (found ? { ...prefs, tts: before && choiceValue(before) === value ? before : found } : prefs);
  }
  return null;
}
