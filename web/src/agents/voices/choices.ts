/**
 * The voice the player chose for each of their agents, kept by the page so that it outlasts a reload
 * and a restart of the bridge, which itself keeps a puppet's voice only while it runs and the puppet
 * stands. The page says it again whenever the bridge or the body is new.
 *
 * A choice goes by what an agent is still known by afterwards (`Talkable.home`), never by the puppet's
 * id or the conversation's key, which are numbered anew.
 */
import type { VoiceState } from '../linkFrames.ts';
import { VOICE_NAME } from './voiceLink.ts';

export const VOICE_CHOICES_KEY = 'vr-lobby.puppetVoices';
/** So many choices are kept; the oldest goes first. */
export const MAX_VOICE_CHOICES = 64;
/** After the page told the bridge a voice, what the bridge says is not taken for an agent's choice for this long. */
export const SETTLE_MS = 2500;

export type Choices = Record<string, string>;

export function readChoices(stored: string | null): Choices {
  let raw: unknown;
  try {
    raw = JSON.parse(stored ?? '');
  } catch {
    return {};
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  const out: Choices = {};
  for (const [home, voice] of Object.entries(raw).slice(-MAX_VOICE_CHOICES)) {
    if (home.length > 0 && home.length <= 200 && typeof voice === 'string' && VOICE_NAME.test(voice)) out[home] = voice;
  }
  return out;
}

/** With `home` given `voice`, or none (null). The newest is last, and the oldest goes when there are too many. */
export function withChoice(choices: Choices, home: string, voice: string | null): Choices {
  const { [home]: _before, ...rest } = choices;
  if (voice === null) return rest;
  const entries = [...Object.entries(rest), [home, voice] as const].slice(-MAX_VOICE_CHOICES);
  return Object.fromEntries(entries);
}

/** One of the player's agents that has a body in the room. */
export interface VoiceBody {
  puppet: string;
  /** What it is known by after a reload; without one its choice lasts as long as the page. */
  home: string;
  name: string;
}

/** The home a body's choice is kept under. */
export const homeOf = (body: Pick<VoiceBody, 'home' | 'puppet'>): string => body.home || `puppet:${body.puppet}`;

export interface SyncInput {
  /** As the bridge last said; `available` and the frames being known are the caller's to check. */
  state: VoiceState;
  bodies: readonly VoiceBody[];
  choices: Choices;
  /** What the bridge holds of each puppet as far as the page and the bridge have agreed: null for the usual voice. */
  agreed: ReadonlyMap<string, string | null>;
  /** The page told the bridge something so recently that its answer may not be here yet. */
  settling: boolean;
}

export interface SyncResult {
  /** To tell the bridge. */
  send: Array<{ puppet: string; voice: string | null }>;
  choices: Choices;
  agreed: Map<string, string | null>;
}

/** Whether the bridge would speak in `voice`: it lists it, or lists nothing and tries any name. */
export const offered = (state: VoiceState, voice: string): boolean => state.voices.length === 0 || state.voices.includes(voice);

/**
 * Brings the bridge and the page's choices together. A puppet that is new to this connection is told the
 * player's choice; one whose voice changed at the bridge since (its agent used `puppet_voice`) has that
 * taken over as the choice, since the player asked the agent for it.
 */
export function syncVoices({ state, bodies, choices, agreed, settling }: SyncInput): SyncResult {
  const send: SyncResult['send'] = [];
  let next = choices;
  // A puppet that is gone is forgotten: the bridge drops its voice too, and another may get its id.
  const now = new Map([...agreed].filter(([puppet]) => bodies.some((b) => b.puppet === puppet)));
  for (const body of bodies) {
    const home = homeOf(body);
    const want = next[home] ?? null;
    const has = state.puppets[body.puppet] ?? null;
    if (!now.has(body.puppet)) {
      if (want !== null && want !== has && offered(state, want)) {
        send.push({ puppet: body.puppet, voice: want });
        now.set(body.puppet, want);
      } else {
        // No choice of the player's: what the bridge has, an agent chose, and it is kept from here on.
        if (want === null && has !== null) next = withChoice(next, home, has);
        now.set(body.puppet, has);
      }
    } else if (!settling && has !== now.get(body.puppet)) {
      next = withChoice(next, home, has);
      now.set(body.puppet, has);
    }
  }
  return { send, choices: next, agreed: now };
}
