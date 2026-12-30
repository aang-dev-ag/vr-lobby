/**
 * The page's side of the `voice.*` frames (protocol/bridge-v2.md §3.3): how the voices of the player's
 * bridge stand, giving a puppet one, and asking for a sample. Only a bridge that says `puppet_voices`
 * is sent any of it; with another one `can` is false and `state` stays null.
 */
import { cleanText } from '../../agentUi/types.ts';
import type { BridgeMessage, PageMessage, VoiceState } from '../bridgeV2.ts';

export const VOICE_CAPABILITY = 'puppet_voices';
/** A voice's name, as the bridge takes it: it becomes part of a request or a command there. */
export const VOICE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MAX_VOICES = 256;
const MAX_PUPPETS = 64;
/** A sample that has not come by then is given up: the bridge allows a voice 30 s. */
export const SAMPLE_TIMEOUT_MS = 35_000;
/** As much sound as one sample may be, in base64 characters: the bridge makes no more than 4 MiB. */
const MAX_SAMPLE_CHARS = Math.ceil((4 * 1024 * 1024) / 3) * 4 + 4;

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

/** `voice.state`, keeping only what is sound. Names are sent back to the bridge, so they are taken as they are or not at all. */
export function readVoiceState(raw: unknown): VoiceState | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { available, voices, usual, puppets, problem } = raw as Record<string, unknown>;
  const name = (v: unknown): v is string => typeof v === 'string' && VOICE_NAME.test(v);
  const own: Record<string, string> = {};
  if (typeof puppets === 'object' && puppets !== null) {
    for (const [puppet, voice] of Object.entries(puppets).slice(0, MAX_PUPPETS)) if (puppet.length <= 64 && name(voice)) own[puppet] = voice;
  }
  const why = cleanText(problem, 200);
  return {
    available: available === true,
    voices: Array.isArray(voices) ? [...new Set(voices.filter(name))].slice(0, MAX_VOICES) : [],
    ...(name(usual) ? { usual } : {}),
    puppets: own,
    ...(why ? { problem: why } : {}),
  };
}

interface Waiting {
  resolve: (sound: Uint8Array) => void;
  reject: (why: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

type Frames = Partial<Record<BridgeMessage['type'], (msg: Record<string, unknown>) => void>>;

export interface VoiceFrames {
  link: VoiceLink;
  /** What the link does with the bridge's `voice.*` frames. */
  frames: Frames;
  /** The bridge said what it can do. */
  welcome: (capabilities: readonly string[]) => void;
  /** The bridge is gone. */
  gone: () => void;
}

/** @param send Sends a frame now; false when the bridge is not there. */
export function createVoiceFrames(send: (frame: PageMessage) => boolean): VoiceFrames {
  let state: VoiceState | null = null;
  let can = false;
  let revision = 0;
  let asked = 0;
  const waiting = new Map<string, Waiting>();

  const settle = (id: string): Waiting | undefined => {
    const sample = waiting.get(id);
    if (sample) {
      waiting.delete(id);
      clearTimeout(sample.timer);
    }
    return sample;
  };

  return {
    link: {
      get state() {
        return state;
      },
      get revision() {
        return revision;
      },
      get can() {
        return can;
      },
      set: (puppet, voice) => can && send({ type: 'voice.set', puppet, ...(voice !== null ? { voice } : {}) }),
      sample(voice) {
        if (!can) return Promise.reject(new Error('Your lobby bridge makes no samples yet: it has to update first.'));
        const id = `s${++asked}`;
        return new Promise<Uint8Array>((resolve, reject) => {
          const timer = setTimeout(() => settle(id)?.reject(new Error('No sample came from your bridge.')), SAMPLE_TIMEOUT_MS);
          waiting.set(id, { resolve, reject, timer });
          if (!send({ type: 'voice.sample', id, ...(voice !== null ? { voice } : {}) })) settle(id)?.reject(new Error('Your lobby bridge is not connected.'));
        });
      },
    },
    frames: {
      'voice.state': (msg) => {
        if (!can) return;
        state = readVoiceState(msg.state);
        revision++;
      },
      'voice.sound': (msg) => {
        const sound = (typeof msg.sound === 'object' && msg.sound !== null ? msg.sound : {}) as Record<string, unknown>;
        const sample = typeof sound.id === 'string' ? settle(sound.id) : undefined;
        if (!sample) return;
        const { audio_b64: audio } = sound;
        if (typeof audio !== 'string' || audio.length === 0 || audio.length > MAX_SAMPLE_CHARS) {
          return sample.reject(new Error(cleanText(sound.error, 200) || 'No sound came back.'));
        }
        try {
          sample.resolve(Uint8Array.from(atob(audio), (c) => c.charCodeAt(0)));
        } catch {
          sample.reject(new Error('What came back is no sound.'));
        }
      },
    },
    welcome(capabilities) {
      can = capabilities.includes(VOICE_CAPABILITY);
      state = null;
      revision++;
    },
    gone() {
      if (!can && state === null && waiting.size === 0) return;
      can = false;
      state = null;
      revision++;
      for (const id of [...waiting.keys()]) settle(id)?.reject(new Error('Your lobby bridge went away.'));
    },
  };
}
