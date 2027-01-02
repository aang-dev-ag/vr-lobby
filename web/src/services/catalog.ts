/**
 * Every service there is for this player: their own, from what the lobby bridge client offers to choose,
 * and what the friend shares (docs/SERVICES.md). Which computer or bridge runs one never shows.
 */
import type { BridgeConfig } from '../agents/bridgeSettings.ts';
import { sourcesOf } from './peer.ts';
import { offerId, serviceKey, services as page, type ServiceKind, type ServiceStore, type Side } from './store.ts';

export const KINDS: ReadonlyArray<{ kind: ServiceKind; label: string; what: string }> = [
  { kind: 'stt', label: 'Speech to text', what: 'writes down what you say' },
  { kind: 'tts', label: 'Voices', what: 'speaks for personas' },
  { kind: 'agent', label: 'Agents', what: 'what personas think with' },
  { kind: 'tool', label: 'Tools', what: 'extra things a persona can use' },
];

export interface Service {
  kind: ServiceKind;
  side: Side;
  /** The id the other page knows it by. */
  id: string;
  /** `<side>.<kind>.<id>`: what a setting of it is named after. */
  ref: string;
  name: string;
  shared: boolean;
  isDefault: boolean;
  /** Of this player's: the key of the bridge client's setting that chooses or offers it, and its value there. */
  source?: { value: string; offered?: string };
}

/** The setting of the bridge client that names what is in use, by kind. */
const CHOSEN = { stt: 'stt', tts: 'tts', agent: 'agent' } as const;

/** `agents.bridge/opencode` is `opencode` to the player. */
const plain = (source: string): string => source.slice(source.lastIndexOf('/') + 1);

export function serviceCatalog(config: BridgeConfig | null | undefined, store: ServiceStore = page): Service[] {
  const setting = (key: string) => config?.settings.find((s) => s.key === key);
  const names = store.choices.names;
  const isDefault = (kind: ServiceKind, side: Side, id: string, value?: string): boolean => {
    if (kind === 'tool') return false;
    const chosen = store.choices.defaults[kind];
    if (chosen) return chosen.side === side && chosen.id === id;
    // With none set, what is in use is what new personas get.
    return side === 'mine' && value !== undefined && setting(CHOSEN[kind])?.value === value;
  };
  const own = (kind: ServiceKind, source: string, value: string, offered?: string): Service => {
    const id = offerId(source);
    return {
      kind,
      side: 'mine',
      id,
      ref: `mine.${kind}.${id}`,
      name: names[serviceKey(kind, id)] ?? plain(source),
      shared: store.isShared(kind, id),
      isDefault: isDefault(kind, 'mine', id, value),
      source: { value, ...(offered !== undefined ? { offered } : {}) },
    };
  };
  const mine: Service[] = [
    ...sourcesOf(config, 'stt').map(({ value, source }) => own('stt', source, value)),
    ...sourcesOf(config, 'tts').map(({ value, source }) => own('tts', source, value, setting(`voice.${value}`) ? `voice.${value}` : undefined)),
    ...(setting('agent')?.options ?? []).map(({ value }) => own('agent', value, value)),
    ...(config?.settings ?? []).filter((s) => s.key.startsWith('mcp.')).map((s) => own('tool', s.key.slice(4), 'on', s.key)),
  ];
  const friend = store.friend;
  const theirs = (kind: ServiceKind, list: ReadonlyArray<{ id: string; name: string }> = []): Service[] =>
    list.map(({ id, name }) => ({ kind, side: 'friend', id, ref: `friend.${kind}.${id}`, name: plain(name), shared: true, isDefault: isDefault(kind, 'friend', id) }));
  return [...mine, ...theirs('stt', friend?.stt), ...theirs('tts', friend?.offers?.voices), ...theirs('agent', friend?.offers?.agents), ...theirs('tool', friend?.offers?.mcp)];
}
