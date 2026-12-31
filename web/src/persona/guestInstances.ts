/**
 * Instances that run on one player's computer at the other's asking: what their pages say about them.
 * A page of before sends none of this and drops what it is sent of it.
 */
import type { PersonaV2 } from './instances.ts';

/** `add` names the persona, every other one the instance by its conversation. */
export type GuestOp = 'add' | 'back' | 'away' | 'delete' | 'read';

/** One of the other player's instances on the computer that runs it. */
export interface GuestInstance {
  /** The persona it is one of. */
  id: string;
  convo: string;
  name: string;
  away?: true;
}

export type GuestState = 'working' | 'asking' | 'starting' | 'ready' | 'error';

export interface GuestLine {
  from: 'player' | 'agent';
  text: string;
}

export interface GuestChat {
  convo: string;
  lines: GuestLine[];
  state?: GuestState;
}

/** The page's own window to its persona host. */
export interface GuestFrame {
  type: 'persona.guest';
  op: GuestOp;
  persona?: PersonaV2;
  instance?: string;
}

/** The host's answer to a `read`. */
export type HistoryMessage = { type: 'persona.history' } & GuestChat;

export const MAX_GUEST_LINES = 30;
export const MAX_GUEST_LINE = 2000;
const MAX_INSTANCES = 32;
const STATES: readonly unknown[] = ['working', 'asking', 'starting', 'ready', 'error'];

type Raw = Record<string, unknown>;
const object = (v: unknown): v is Raw => typeof v === 'object' && v !== null && !Array.isArray(v);
const short = (v: unknown, max: number): v is string => typeof v === 'string' && v !== '' && v.length <= max;

export function readGuestInstances(v: unknown): GuestInstance[] | null {
  if (!Array.isArray(v)) return null;
  return v.slice(0, MAX_INSTANCES).flatMap((x) =>
    object(x) && short(x.id, 24) && short(x.convo, 64) && short(x.name, 80)
      ? [{ id: x.id, convo: x.convo, name: x.name, ...(x.away === true ? { away: true as const } : {}) }]
      : [],
  );
}

export function readGuestChat(v: Raw): GuestChat | null {
  if (!short(v.convo, 64) || !Array.isArray(v.lines)) return null;
  const lines = v.lines.slice(-MAX_GUEST_LINES).flatMap((x): GuestLine[] =>
    object(x) && typeof x.text === 'string' ? [{ from: x.from === 'agent' ? 'agent' : 'player', text: x.text.slice(0, MAX_GUEST_LINE) }] : [],
  );
  return { convo: v.convo, lines, ...(STATES.includes(v.state) ? { state: v.state as GuestState } : {}) };
}
