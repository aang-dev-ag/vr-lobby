/**
 * What this player shares with the other one, what they start with by default, and what the other one shares
 * now (docs/SERVICES.md). The choices are this browser's own; what the friend shares lives as long as the
 * connection. Small and free of the DOM: the page, the persona windows and the settings menu all read it.
 */
import type { TalkStream } from '../world/agentTalk.ts';
import type { OffersV2 } from '../persona/instances.ts';

export type ServiceKind = 'stt' | 'tts' | 'agent' | 'tool';
export type Side = 'mine' | 'friend';

export interface Default {
  side: Side;
  /** The id the other page knows it by (`offerId`). */
  id: string;
  voice?: string;
  model?: string;
}

export interface Choices {
  /** `<kind>:<id>` of this player's services that the friend may use. */
  shared: string[];
  /** Services that run commands without asking: this player's requests, and the friend's. */
  unasked: { mine: string[]; friend: string[] };
  defaults: Partial<Record<Exclude<ServiceKind, 'tool'>, Default>>;
  /** Names the player gave, by `<kind>:<id>`. */
  names: Record<string, string>;
}

export interface Named {
  id: string;
  name: string;
}

/** The friend's side, as their page told it. */
export interface FriendServices {
  name: string;
  offers: OffersV2 | null;
  stt: readonly Named[];
}

export const SERVICES_KEY = 'vr-lobby.services';
/** Which instances here are the friend's, apart from the choices: no window shows it. */
const SERVED_KEY = 'vr-lobby.services.served';
const MAX_SERVED = 100;
/** Stands for speech to text where a persona's id would: `<STT_PREFIX><service id>`. No persona id has a `:`. */
export const STT_PREFIX = 'stt:';

/**
 * The id a persona names an agent or a voice by. Personas take letters, digits, - and _, at most 24
 * (persona/types.ts, here and on the other player's page), and those of another computer are
 * `mac-bridge/opencode`: they go by their end and a hash of the whole.
 */
export function offerId(source: string): string {
  if (/^[A-Za-z0-9_-]{1,24}$/.test(source)) return source;
  // FNV-1a.
  let hash = 0x811c9dc5;
  for (let i = 0; i < source.length; i++) hash = Math.imul(hash ^ source.charCodeAt(i), 0x01000193) >>> 0;
  return `${source.replace(/[^A-Za-z0-9_-]+/g, '-').slice(-15)}-${hash.toString(16).padStart(8, '0')}`;
}

export const serviceKey = (kind: ServiceKind, id: string): string => `${kind}:${id}`;

interface Store {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []);

function readDefault(v: unknown): Default | null {
  if (!isObject(v) || (v.side !== 'mine' && v.side !== 'friend') || typeof v.id !== 'string') return null;
  return {
    side: v.side,
    id: v.id,
    ...(typeof v.voice === 'string' ? { voice: v.voice } : {}),
    ...(typeof v.model === 'string' ? { model: v.model } : {}),
  };
}

function read(storage: Store | null): Choices {
  let saved: unknown = null;
  try {
    saved = JSON.parse(storage?.getItem(SERVICES_KEY) ?? 'null');
  } catch {
    // Unreadable: nothing is shared, which the player sees and can set again.
  }
  const from = isObject(saved) ? saved : {};
  const unasked = isObject(from.unasked) ? from.unasked : {};
  const defaults = isObject(from.defaults) ? from.defaults : {};
  return {
    shared: strings(from.shared),
    unasked: { mine: strings(unasked.mine), friend: strings(unasked.friend) },
    defaults: Object.fromEntries(
      (['stt', 'tts', 'agent'] as const).flatMap((kind) => {
        const found = readDefault(defaults[kind]);
        return found ? [[kind, found]] : [];
      }),
    ),
    names: Object.fromEntries(Object.entries(isObject(from.names) ? from.names : {}).filter((e): e is [string, string] => typeof e[1] === 'string')),
  };
}

function readServed(storage: Store | null): Record<string, string> {
  try {
    const saved: unknown = JSON.parse(storage?.getItem(SERVED_KEY) ?? 'null');
    return isObject(saved) ? Object.fromEntries(Object.entries(saved).filter((e): e is [string, string] => typeof e[1] === 'string')) : {};
  } catch {
    return {};
  }
}

const browserStorage = (): Store | null => {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
};

export function createServiceStore(storage: Store | null) {
  let choices = read(storage);
  let served = readServed(storage);
  let friend: FriendServices | null = null;
  let mine: OffersV2 | null = null;
  let borrow: ((id: string) => TalkStream) | null = null;
  const listeners = new Set<() => void>();
  const changed = (): void => {
    for (const listener of [...listeners]) listener();
  };
  const save = (next: Choices): void => {
    choices = next;
    try {
      storage?.setItem(SERVICES_KEY, JSON.stringify(next));
    } catch (err) {
      console.warn('[vr-lobby] what you share could not be saved:', err);
    }
    changed();
  };
  const toggled = (list: readonly string[], item: string, on: boolean): string[] => {
    const rest = list.filter((x) => x !== item);
    return on ? [...rest, item] : rest;
  };

  return {
    get choices(): Choices {
      return choices;
    },
    /** What the own bridge client can offer a persona, for the models and voices to choose among. */
    get mine(): OffersV2 | null {
      return mine;
    },
    setMine(next: OffersV2 | null): void {
      mine = next;
      changed();
    },
    get friend(): FriendServices | null {
      return friend;
    },
    isShared: (kind: ServiceKind, id: string): boolean => choices.shared.includes(serviceKey(kind, id)),
    share(kind: ServiceKind, id: string, on: boolean): void {
      save({ ...choices, shared: toggled(choices.shared, serviceKey(kind, id), on) });
    },
    runsUnasked: (who: Side, kind: ServiceKind, id: string): boolean => choices.unasked[who].includes(serviceKey(kind, id)),
    setUnasked(who: Side, kind: ServiceKind, id: string, on: boolean): void {
      save({ ...choices, unasked: { ...choices.unasked, [who]: toggled(choices.unasked[who], serviceKey(kind, id), on) } });
    },
    setDefault(kind: Exclude<ServiceKind, 'tool'>, to: Default | null): void {
      const { [kind]: _before, ...rest } = choices.defaults;
      save({ ...choices, defaults: to ? { ...rest, [kind]: to } : rest });
    },
    rename(kind: ServiceKind, id: string, name: string): void {
      const { [serviceKey(kind, id)]: _before, ...rest } = choices.names;
      save({ ...choices, names: name.trim() ? { ...rest, [serviceKey(kind, id)]: name.trim() } : rest });
    },
    /** The person key of the friend at whose asking the instance of this conversation was started. */
    servedFor: (convo: string): string | undefined => served[convo],
    serve(convo: string, key: string | null): void {
      const { [convo]: _before, ...rest } = served;
      served = Object.fromEntries(Object.entries(key === null ? rest : { ...rest, [convo]: key }).slice(-MAX_SERVED));
      try {
        storage?.setItem(SERVED_KEY, JSON.stringify(served));
      } catch (err) {
        console.warn('[vr-lobby] whose instance it is could not be saved:', err);
      }
    },
    /** What the friend shares, as their page says it; null when they are gone. */
    setFriend(next: FriendServices | null): void {
      friend = next;
      changed();
    },
    /** How a recording reaches the friend's speech to text, while their page is there. */
    setBorrow(next: ((id: string) => TalkStream) | null): void {
      borrow = next;
    },
    /** The friend's speech to text, where it is this player's default and shared now; else null. */
    borrowedStt(): (() => TalkStream) | null {
      const chosen = choices.defaults.stt;
      const lend = borrow;
      if (!lend || chosen?.side !== 'friend' || !friend?.stt.some((s) => s.id === chosen.id)) return null;
      return () => lend(chosen.id);
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

export type ServiceStore = ReturnType<typeof createServiceStore>;

/** The one of this page. */
export const services: ServiceStore = createServiceStore(browserStorage());

/** What of this player's offers the other page is told: what is shared, under the player's own names. */
export function sharedOffers(mine: OffersV2, store: ServiceStore = services): OffersV2 {
  const pick = <T extends Named>(kind: ServiceKind, list: readonly T[]): T[] =>
    list.filter((o) => store.isShared(kind, o.id)).map((o) => ({ ...o, name: store.choices.names[serviceKey(kind, o.id)] ?? o.name }));
  return { ...mine, agents: pick('agent', mine.agents), voices: pick('tts', mine.voices), mcp: pick('tool', mine.mcp) };
}
