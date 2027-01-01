/**
 * Personas as they come from outside: from the other player and from browser storage. These bounds
 * keep the page's own copies sane.
 */
import type { GuestChat, GuestInstance, GuestOp } from './guestInstances.ts';
import type { LendCall, Lent, McpPick, Offers, Persona } from '../world/linkFrames.ts';
import { normalizePersonaColor } from './colors.ts';
import type { OffersV2, PersonaV2 } from './instances.ts';

export const MAX_PERSONAS = 24;
export const MAX_NAME = 24;
export const MAX_INSTRUCTIONS = 8000;
export const MAX_SAY = 4000;

/** What is left of a persona that was deleted, so that the other copy goes too. */
export interface Tombstone {
  id: string;
  rev: number;
  deleted: true;
}
export type Entry = PersonaV2 | Tombstone;
export const isDeleted = (e: Entry): e is Tombstone => 'deleted' in e;

/** The messages between the two pages (docs/PERSONAS.md §5). */
export type PeerMessage =
  | { t: 'hello'; v: number; key: string; nonce: string }
  | { t: 'proof'; sig: string }
  | { t: 'offers'; offers: OffersV2 | null }
  /** The speech to text the sender shares. A build without it drops the message. */
  | { t: 'services'; stt: Array<{ id: string; name: string }> }
  | { t: 'def'; persona: Entry }
  /**
   * `yours`: the receiver's instances on the sender's computer; a build that sends none cannot act on `instance`.
   * `parts`: the sender takes what is said to its personas while it is spoken (`voice-part`); a build that says
   * nothing of it takes a recording only whole (`voice`).
   */
  | { t: 'state'; running: Array<{ id: string; name: string; rev: number; bodies?: string[] }>; granted: Array<{ id: string; rev: number }>; yours?: GuestInstance[]; parts?: true; photos?: true }
  /** What the sender wants done with their instances on the receiver's computer. */
  | { t: 'instance'; op: GuestOp; persona?: PersonaV2; convo?: string }
  | ({ t: 'chat' } & GuestChat)
  | { t: 'ask'; persona: PersonaV2 }
  /** `own`: the receiver pressed Send themselves, on their picture of the sender's window. */
  | { t: 'say'; id: string; text: string; own?: true; instance?: string }
  /** What was said to one of its bodies, as sound for the owner's bridge to write down (voiceRelay.ts). */
  | { t: 'voice'; req: string; id: string; body: string; audio: string }
  /** What it was written down as, or why not. */
  /**
   * The same while it is spoken: part `n` of the recording `req`, from 0 on. `end`: `said` with the last part, which
   * may be empty; `dropped` when the rest will not come, and no part is in it.
   */
  | { t: 'voice-part'; req: string; id: string; body: string; n: number; audio: string; end?: 'said' | 'dropped' }
  /** What it was written down as, or why not. `again`: its parts did not all arrive, and it is wanted whole. */
  | { t: 'heard'; req: string; text?: string; error?: string; again?: true }
  | { t: 'line'; id: string; name: string; text: string }
  /**
   * A picture one of the sender's agents sends: to the receiver, or with `persona` to a persona that runs on their
   * computer. Sent only to a page whose `state` said `photos`.
   */
  | { t: 'photo'; mime: string; data: string; from: string; note?: string; persona?: string }
  | { t: 'borrow'; req: string; persona: PersonaV2; call: LendCall }
  | ({ t: 'lent' } & Lent);

type Raw = Record<string, unknown>;
export const isObject = (v: unknown): v is Raw => typeof v === 'object' && v !== null && !Array.isArray(v);
const plain = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max && /^[A-Za-z0-9_-]+$/.test(v);
const revision = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
/** One line of text. */
export const line = (v: string, max: number): string => v.replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, ' ').trim().slice(0, max).trim();
/** Text with its line breaks. */
export const block = (v: string, max: number): string => v.replace(/\r\n?/g, '\n').replace(/[^\P{Cc}\n\t]/gu, '').slice(0, max);

export function readEntry(v: unknown): Entry | null {
  if (!isObject(v) || !plain(v.id, 24) || !/^[a-z0-9_-]+$/.test(v.id) || !revision(v.rev)) return null;
  if (v.deleted === true) return { id: v.id, rev: v.rev, deleted: true };
  return readPersona(v);
}

export const isEffort = (v: unknown): v is string => typeof v === 'string' && v !== '' && v.length <= 64 && !/\p{Cc}/u.test(v);

/** Strip protocol-2-only fields so a v1 peer sees the exact v1 shape and digest. */
export function downgradePersonaV1(p: PersonaV2): Persona {
  const { effort: _effort, ...agent } = p.agent;
  const { color: _color, ...rest } = p;
  return { ...rest, agent };
}

/** Strip protocol-2-only `efforts` from agent offers for v1 peers. */
export function downgradeOffersV1(o: OffersV2): Offers {
  return {
    ...o,
    agents: o.agents.map(({ efforts: _efforts, ...agent }) => agent),
  };
}

export function readPersona(v: unknown): PersonaV2 | null {
  if (!isObject(v) || !plain(v.id, 24) || !revision(v.rev)) return null;
  const { agent, voice, room_tools: room, mcp, name, instructions } = v;
  if (typeof name !== 'string' || typeof instructions !== 'string') return null;
  if (!isObject(agent) || !plain(agent.owner, 44) || !plain(agent.offer, 24)) return null;
  if (!Array.isArray(room) || room.length > 12 || !room.every((g) => plain(g, 24))) return null;
  if (!Array.isArray(mcp) || mcp.length > 16) return null;
  const picks: McpPick[] = [];
  for (const pick of mcp) {
    if (!isObject(pick) || !plain(pick.owner, 44) || !plain(pick.offer, 24)) return null;
    if (!Array.isArray(pick.tools) || pick.tools.length > 64 || !pick.tools.every((t) => plain(t, 64))) return null;
    picks.push({ owner: pick.owner, offer: pick.offer, tools: [...pick.tools] as string[] });
  }
  const model = typeof agent.model === 'string' && agent.model !== '' && agent.model.length <= 160 ? agent.model : undefined;
  const effort = isEffort(agent.effort) ? agent.effort : undefined;
  const color = normalizePersonaColor(v.color);
  const persona: PersonaV2 = {
    id: v.id,
    rev: v.rev,
    name: line(name, MAX_NAME) || 'Persona',
    instructions: block(instructions, MAX_INSTRUCTIONS),
    agent: {
      owner: agent.owner,
      offer: agent.offer,
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
    },
    room_tools: [...room] as string[],
    mcp: picks,
    ...(color !== undefined ? { color } : {}),
  };
  if (isObject(voice) && plain(voice.owner, 44) && plain(voice.offer, 24)) {
    persona.voice = { owner: voice.owner, offer: voice.offer, ...(plain(voice.voice, 64) ? { voice: voice.voice } : {}) };
  }
  return persona;
}

export function readOffers(v: unknown): OffersV2 | null {
  if (!isObject(v)) return null;
  const list = (x: unknown): Raw[] => (Array.isArray(x) ? x.filter(isObject).slice(0, 16) : []);
  const names = (x: unknown): string[] => (Array.isArray(x) ? x.filter((s): s is string => typeof s === 'string' && s.length <= 160).slice(0, 256) : []);
  const head = (o: Raw): { id: string; name: string } | null =>
    plain(o.id, 24) && typeof o.name === 'string' ? { id: o.id, name: line(o.name, 80) } : null;
  return {
    agents: list(v.agents).flatMap((o) => {
      const h = head(o);
      if (!h) return [];
      const efforts = names(o.efforts).filter(isEffort);
      return [{ ...h, models: names(o.models), ...(efforts.length > 0 ? { efforts } : {}) }];
    }),
    voices: list(v.voices).flatMap((o) => {
      const h = head(o);
      return h ? [{ ...h, voices: names(o.voices).filter((n) => plain(n, 64)) }] : [];
    }),
    mcp: list(v.mcp).flatMap((o) => {
      const h = head(o);
      if (!h) return [];
      const tools = (Array.isArray(o.tools) ? o.tools.filter(isObject).slice(0, 64) : []).flatMap((t) =>
        plain(t.name, 64)
          ? [{ name: t.name, description: typeof t.description === 'string' ? line(t.description, 1000) : '', input_schema: isObject(t.input_schema) ? t.input_schema : { type: 'object' } }]
          : [],
      );
      return [{ ...h, tools, ...(typeof o.error === 'string' ? { error: line(o.error, 200) } : {}) }];
    }),
    room_tools: list(v.room_tools).flatMap((o) => (plain(o.id, 24) && typeof o.label === 'string' ? [{ id: o.id, label: line(o.label, 40) }] : [])),
  };
}
