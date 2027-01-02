/**
 * The loudspeaker: when a live update brings changes, a chime sounds, a voice says that the lobby was
 * updated, and the newest change is written where the player can read it. Each page does this for itself.
 *
 * The line is a recording (announcement.mp3, Kokoro's `af_heart` voice), because a headset's browser may
 * have no voice of its own.
 */
import clipUrl from './announcement.mp3';
import type { Change } from './log.ts';
import { roomPlays } from '../ui/roomPlaying.ts';
import { zoneOutput } from '../audio/zoneBus.ts';

export const ANNOUNCED_KEY = 'vr-lobby.changeAnnounced';

/** How long the page has to have been ready: the VR session and the sound move over one after the other. */
const SETTLE_MS = 2000;

/** The three notes before an announcement, G4 C5 E5. */
const CHIME_HZ = [392, 523.25, 659.25];
const NOTE_GAP_S = 0.28;
const NOTE_S = 0.9;
const CHIME_GAIN = 0.16;
const VOICE_AT_S = CHIME_HZ.length * NOTE_GAP_S + 0.5;
/** How long the chime sounds. */
const CHIME_MS = (CHIME_HZ.length * NOTE_GAP_S + NOTE_S) * 1000;

/** What this player chose, in the Sound tab of the wrist menu's settings. */
export interface AnnounceSettings {
  on: boolean;
  /** Loudness against the recording as it is. */
  volume: number;
}

export interface AnnouncerOptions {
  settings: () => AnnounceSettings;
  /** The page's audio; null while there is none, or while the player is away in a game. */
  audio: () => AudioContext | null;
  caption: (text: string) => void;
}

/** A voice through a horn: no lows, no highs, and one short echo off the far wall. */
function loudspeaker(ctx: AudioContext, out: AudioNode): AudioNode {
  const low = ctx.createBiquadFilter();
  low.type = 'highpass';
  low.frequency.value = 350;
  const high = ctx.createBiquadFilter();
  high.type = 'lowpass';
  high.frequency.value = 3800;
  const delay = ctx.createDelay();
  delay.delayTime.value = 0.13;
  const echo = ctx.createGain();
  echo.gain.value = 0.25;
  low.connect(high);
  high.connect(out);
  high.connect(delay).connect(echo).connect(out);
  return low;
}

export function playChime(ctx: AudioContext, out: AudioNode): void {
  const start = ctx.currentTime + 0.05;
  CHIME_HZ.forEach((hz, i) => {
    const t = start + i * NOTE_GAP_S;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.setValueAtTime(hz, t);
    gain.gain.setValueAtTime(0, t);
    gain.gain.linearRampToValueAtTime(CHIME_GAIN, t + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + NOTE_S);
    osc.connect(gain).connect(out);
    osc.start(t);
    osc.stop(t + NOTE_S);
  });
}

export async function playAnnouncement(ctx: AudioContext, out: AudioNode): Promise<void> {
  const start = ctx.currentTime + 0.05;
  playChime(ctx, out);
  roomPlays('the announcer', CHIME_MS);
  const res = await fetch(clipUrl);
  const voice = ctx.createBufferSource();
  voice.buffer = await ctx.decodeAudioData(await res.arrayBuffer());
  voice.connect(loudspeaker(ctx, out));
  voice.start(Math.max(ctx.currentTime, start + VOICE_AT_S));
  // The friend's page announces the same update about now: it is left out of their PC's sound.
  roomPlays('the announcer', (VOICE_AT_S + (voice.buffer?.duration ?? 0) + 1) * 1000);
}

export class Announcer {
  private due: Change | null = null;
  private readySince: number | null = null;
  /** Everything it plays goes through this, so that a change of mind is heard at once. */
  private out: GainNode | null = null;
  /** The loudness last seen, to try out a new one. */
  private volume: number;

  constructor(
    updated: boolean,
    newest: Change | undefined,
    private readonly opts: AnnouncerOptions,
    storage: Pick<Storage, 'getItem' | 'setItem'> | null,
    private readonly play: typeof playAnnouncement = playAnnouncement,
    private readonly tryOut: typeof playChime = playChime,
  ) {
    this.volume = opts.settings().volume;
    if (!newest) return;
    // An update that changes nothing a player sees brings no new entry, and is not announced.
    let announced: string | null = null;
    try {
      announced = storage?.getItem(ANNOUNCED_KEY) ?? null;
      storage?.setItem(ANNOUNCED_KEY, newest.id);
    } catch {
      // Private browsing: every update is announced.
    }
    if (updated && announced !== newest.id) this.due = newest;
  }

  /** The page's sound at `level`; null while there is none to be had. */
  private sound(level: number): { ctx: AudioContext; out: GainNode } | null {
    const ctx = this.opts.audio();
    if (ctx?.state !== 'running') return null;
    if (this.out?.context !== ctx) {
      this.out = ctx.createGain();
      this.out.connect(zoneOutput(ctx, 'world'));
    }
    this.out.gain.value = level;
    return { ctx, out: this.out };
  }

  /** Once a frame. `ready`: the player is where they will hear and see it. */
  update(ready: boolean, nowMs: number): void {
    const { on, volume } = this.opts.settings();
    const level = on ? volume : 0;
    if (this.out) this.out.gain.value = level;
    if (volume !== this.volume) {
      this.volume = volume;
      const sound = on ? this.sound(level) : null;
      if (sound) this.tryOut(sound.ctx, sound.out);
    }
    if (!this.due) return;
    // Switched off: it is not kept for later either.
    if (!on) {
      this.due = null;
      return;
    }
    const sound = ready ? this.sound(level) : null;
    if (!sound) {
      this.readySince = null;
      return;
    }
    this.readySince ??= nowMs;
    if (nowMs - this.readySince < SETTLE_MS) return;
    const { title } = this.due;
    this.due = null;
    this.opts.caption(`Lobby updated: ${title}`);
    void this.play(sound.ctx, sound.out).catch((err) => console.warn('[vr-lobby] The announcement could not be played:', err));
  }
}
