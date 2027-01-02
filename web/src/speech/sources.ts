/**
 * What a bridge offers that can speak or write down speech, as its manifest lists it, and which of it is worth
 * offering to choose. Pure.
 */
import type { MinimalBridgePrefs, RemoteBridge, SpeechToTextPrefs, TextToSpeechPrefs } from '../minimalBridge/contracts.ts';
import type { Manifest, Provides } from '../minimalBridge/wire.ts';
import { offerId } from '../services/store.ts';

/** The endpoints of the first bridge that are spoken to as further bridges. */
export const tunnels = (remotes: readonly RemoteBridge[]): Set<string> =>
  new Set(remotes.flatMap((r) => (r.kind === 'tunneled' ? [r.endpoint_id] : [])));

/** What the settings store where nothing is chosen. */
export const NO_SOURCE = 'off';

export type SpeechChoice = { protocol: SpeechToTextPrefs['protocol'] | TextToSpeechPrefs['protocol']; source: string };

export const choiceValue = (choice: SpeechChoice | undefined): string => (choice ? `${choice.protocol}:${choice.source}` : NO_SOURCE);

/** What the manifest has that could turn speech to text. */
export function sttChoices(manifest: Manifest, remotes: readonly RemoteBridge[] = []): Array<{ protocol: SpeechToTextPrefs['protocol']; source: string }> {
  const by = { ws: ['deepgram', 'openai-realtime'], http: ['openai-batch'], tcp: ['wyoming'], udp: [] } as const;
  const bridges = tunnels(remotes);
  return [
    ...manifest.endpoints.filter((e) => !bridges.has(e.id)).flatMap((e) => by[e.protocol].map((protocol) => ({ protocol, source: e.id }))),
    ...manifest.executables.filter((e) => e.kind === 'oneshot-file').map((e) => ({ protocol: 'oneshot-file' as const, source: e.id })),
  ];
}

type TtsChoice = { protocol: TextToSpeechPrefs['protocol']; source: string };

export function ttsChoices(manifest: Manifest): TtsChoice[] {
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
export function speechSources<T extends SpeechChoice>(choices: readonly T[], kind: 'tts' | 'stt', manifest: Manifest, prefs: MinimalBridgePrefs): T[] {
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
