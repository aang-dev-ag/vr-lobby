/** What the two pages say about services, and what a new persona starts with (docs/SERVICES.md). */
import type { OffersV2 } from '../persona/instances.ts';
import type { BridgeConfig } from '../world/bridgeSettings.ts';
import { offerId, serviceKey, services, type Default, type Named, type ServiceStore } from './store.ts';

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The friend's speech to text, as their page said it: untrusted in shape, so read field by field. */
export function readStt(value: unknown): Named[] {
  return (Array.isArray(value) ? value : []).slice(0, 16).flatMap((o) =>
    isObject(o) && typeof o.id === 'string' && /^[A-Za-z0-9_-]{1,24}$/.test(o.id) && typeof o.name === 'string'
      ? [{ id: o.id, name: o.name.replace(/[\p{Cc}\s]+/gu, ' ').trim().slice(0, 80) }]
      : [],
  );
}

/** The options of a setting of the bridge client that stand for a service: `<protocol>:<source>`. */
export function sourcesOf(config: BridgeConfig | null | undefined, key: 'stt' | 'tts'): Array<{ value: string; source: string }> {
  const options = config?.settings.find((s) => s.key === key)?.options ?? [];
  return options.flatMap(({ value }) => (value.includes(':') ? [{ value, source: value.slice(value.indexOf(':') + 1) }] : []));
}

export function sharedStt(config: BridgeConfig | null | undefined, store: ServiceStore = services): Named[] {
  return sourcesOf(config, 'stt').flatMap(({ source }) => {
    const id = offerId(source);
    return store.isShared('stt', id) ? [{ id, name: store.choices.names[serviceKey('stt', id)] ?? source }] : [];
  });
}

export interface PersonaSides {
  me: string | null;
  mine: OffersV2 | null;
  friend: string | null;
  theirs: OffersV2 | null;
}

interface Pick {
  owner: string;
  offer: string;
  model?: string;
  voice?: string;
}

/** The agent and voice a new persona starts with: this player's defaults where they are there now. */
export function personaDefaults(sides: PersonaSides, store: ServiceStore = services): { agent: Pick | null; voice: Pick | null } {
  const of = (chosen: Default): { owner: string; offers: OffersV2 } | null => {
    const owner = chosen.side === 'mine' ? sides.me : sides.friend;
    const offers = chosen.side === 'mine' ? sides.mine : sides.theirs;
    return owner && offers ? { owner, offers } : null;
  };
  const picked = (kind: 'agent' | 'tts'): Pick | null => {
    const chosen = store.choices.defaults[kind];
    const side = chosen && of(chosen);
    if (!chosen || !side) return null;
    if (kind === 'agent') {
      const offer = side.offers.agents.find((a) => a.id === chosen.id);
      if (!offer) return null;
      const model = chosen.model !== undefined && offer.models.includes(chosen.model) ? chosen.model : undefined;
      return { owner: side.owner, offer: offer.id, ...(model !== undefined ? { model } : {}) };
    }
    const offer = side.offers.voices.find((v) => v.id === chosen.id);
    if (!offer) return null;
    return { owner: side.owner, offer: offer.id, ...(chosen.voice !== undefined && offer.voices.includes(chosen.voice) ? { voice: chosen.voice } : {}) };
  };
  const own = sides.mine?.agents[0];
  const other = sides.theirs?.agents[0];
  const first = own && sides.me ? { owner: sides.me, offer: own.id } : other && sides.friend ? { owner: sides.friend, offer: other.id } : null;
  return { agent: picked('agent') ?? first, voice: picked('tts') };
}
