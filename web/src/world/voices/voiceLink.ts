/**
 * What the page asks of the voices of the player's bridge: how they stand, giving a puppet one, and
 * a sample of one. With a link that has none of it `can` is false and `state` stays null.
 */
import type { VoiceState } from '../linkFrames.ts';

/** A voice's name, as the bridge takes it: it becomes part of a request or a command there. */
export const VOICE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export interface VoiceLink {
  /** How the voices stand at the player's bridge. Null: it has not said, or does not know these frames. */
  readonly state: VoiceState | null;
  /** Grows whenever `state` or `can` changes. */
  readonly revision: number;
  /** The bridge takes the player's choice and makes samples. */
  readonly can: boolean;
  /** Gives a puppet a voice of its own; null: the usual one again. False when it could not be sent. */
  set(puppet: string, voice: string | null): boolean;
  /** A short fixed sentence in `voice` (null: the usual one), as sound. Rejects with why there is none. */
  sample(voice: string | null): Promise<Uint8Array>;
}

/** For a link to a bridge that has none of this. */
export const NO_VOICE_LINK: VoiceLink = {
  state: null,
  revision: 0,
  can: false,
  set: () => false,
  sample: () => Promise.reject(new Error('This bridge makes no samples.')),
};
