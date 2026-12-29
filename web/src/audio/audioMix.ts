/**
 * How loud the sound of each shared screen is here (docs/SCREEN-AUDIO-ARCHITECTURE.md §2). Kept in this
 * browser under `vr-lobby.audio`; what is stored is read tolerantly, and a part this build does not know is
 * kept as it was.
 */

export interface ChannelMix {
  /** 0 to `MAX_SCREEN_GAIN`; 1 is the sound as it was sent. */
  gain: number;
  muted: boolean;
}

export interface AudioMix {
  /** The friend's screen. */
  remoteScreen: ChannelMix;
  /** One's own screen, heard from where it stands in the room. */
  localScreen: ChannelMix;
}

export const AUDIO_MIX_KEY = 'vr-lobby.audio';
export const MAX_SCREEN_GAIN = 1.5;

/**
 * The friend's screen starts a little under their voice. One's own starts silent: the computer that is shown
 * is usually heard by itself, and would be heard twice.
 */
export const DEFAULT_AUDIO_MIX: AudioMix = {
  remoteScreen: { gain: 0.8, muted: false },
  localScreen: { gain: 0.5, muted: true },
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function channel(raw: unknown, fallback: ChannelMix): ChannelMix {
  if (!isObject(raw)) return { ...fallback };
  const gain = typeof raw.gain === 'number' && Number.isFinite(raw.gain) ? Math.min(MAX_SCREEN_GAIN, Math.max(0, raw.gain)) : fallback.gain;
  return { gain, muted: typeof raw.muted === 'boolean' ? raw.muted : fallback.muted };
}

function stored(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function parseAudioMix(raw: string): AudioMix {
  const kept = stored(raw);
  return {
    remoteScreen: channel(kept.remoteScreen, DEFAULT_AUDIO_MIX.remoteScreen),
    localScreen: channel(kept.localScreen, DEFAULT_AUDIO_MIX.localScreen),
  };
}

/** What to store for `mix`, on top of what was stored before. */
export function serializeAudioMix(mix: AudioMix, before = ''): string {
  return JSON.stringify({ ...stored(before), v: 1, remoteScreen: mix.remoteScreen, localScreen: mix.localScreen });
}

/** The gain a channel plays at: none while it is muted. */
export const levelOf = (c: ChannelMix): number => (c.muted ? 0 : c.gain);
