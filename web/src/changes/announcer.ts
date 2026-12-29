/**
 * The loudspeaker: when a live update brings changes, a chime sounds, a voice says that the lobby was
 * updated, and the newest change is written where the player can read it. Each page does this for itself.
 *
 * The line is a recording (announcement.mp3, Kokoro's `af_heart` voice), because a headset's browser may
 * have no voice of its own.
 */
import clipUrl from './announcement.mp3';
import type { Change } from './log.ts';

export const ANNOUNCED_KEY = 'vr-lobby.changeAnnounced';

/** How long the page has to have been ready: the VR session and the sound move over one after the other. */
const SETTLE_MS = 2000;

/** The three notes before an announcement, G4 C5 E5. */
const CHIME_HZ = [392, 523.25, 659.25];
const NOTE_GAP_S = 0.28;
const NOTE_S = 0.9;
const CHIME_GAIN = 0.16;
const VOICE_AT_S = CHIME_HZ.length * NOTE_GAP_S + 0.5;

export interface AnnouncerOptions {
  /** The page's audio; null while there is none, or while the player is away in a game. */
  audio: () => AudioContext | null;
  caption: (text: string) => void;
}

/** A voice through a horn: no lows, no highs, and one short echo off the far wall. */
function loudspeaker(ctx: AudioContext): AudioNode {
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
  high.connect(ctx.destination);
  high.connect(delay).connect(echo).connect(ctx.destination);
  return low;
}

export async function playAnnouncement(ctx: AudioContext): Promise<void> {
  const start = ctx.currentTime + 0.05;
  CHIME_HZ.forEach((hz, i) => {
    const t = start + i * NOTE_GAP_S;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.setValueAtTime(hz, t);
    gain.gain.setValueAtTime(0, t);
    gain.gain.linearRampToValueAtTime(CHIME_GAIN, t + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + NOTE_S);
    osc.connect(gain).connect(ctx.destination);
    osc.start(t);
    osc.stop(t + NOTE_S);
  });
  const res = await fetch(clipUrl);
  const voice = ctx.createBufferSource();
  voice.buffer = await ctx.decodeAudioData(await res.arrayBuffer());
  voice.connect(loudspeaker(ctx));
  voice.start(Math.max(ctx.currentTime, start + VOICE_AT_S));
}

export class Announcer {
  private due: Change | null = null;
  private readySince: number | null = null;

  constructor(
    updated: boolean,
    newest: Change | undefined,
    private readonly opts: AnnouncerOptions,
    storage: Pick<Storage, 'getItem' | 'setItem'> | null,
    private readonly play: (ctx: AudioContext) => Promise<void> = playAnnouncement,
  ) {
    if (!newest) return;
    try {
      // An update that changes nothing a player sees brings no new entry, and is not announced.
      if (updated && storage?.getItem(ANNOUNCED_KEY) !== newest.id) this.due = newest;
      storage?.setItem(ANNOUNCED_KEY, newest.id);
    } catch {
      // Private browsing: every update is announced.
      if (updated) this.due = newest;
    }
  }

  /** Once a frame. `ready`: the player is where they will hear and see it. */
  update(ready: boolean, nowMs: number): void {
    if (!this.due) return;
    const ctx = ready ? this.opts.audio() : null;
    if (ctx?.state !== 'running') {
      this.readySince = null;
      return;
    }
    this.readySince ??= nowMs;
    if (nowMs - this.readySince < SETTLE_MS) return;
    const { title } = this.due;
    this.due = null;
    this.opts.caption(`Lobby updated: ${title}`);
    void this.play(ctx).catch((err) => console.warn('[vr-lobby] The announcement could not be played:', err));
  }
}
