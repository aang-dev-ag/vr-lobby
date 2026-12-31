/**
 * Whose PC is heard in the room, and what of it is not played (docs/SCREEN-AUDIO-ARCHITECTURE.md §5).
 *
 * The sound of a screen of this PC is a capture of everything the PC plays, the lobby included. Two PCs that
 * each send that and play the other's would feed each other for ever. So one PC's sound is in the room at a
 * time: a page either sends its PC's sound or plays the friend's, never both, whatever the friend's page does.
 * Who it is, both pages work out from the same two claims.
 */

import { MAX_PC_SOUND_AT as MAX_AT, type PcSoundClaim } from '../protocol/packets.ts';

/**
 * Whether this page's PC is the one heard. Of two that want it, the one whose player chose last; chosen in the
 * same moment, the host's. A friend who says nothing (an older page, or none yet) is not waited for: this page
 * then sends, and so plays none of theirs.
 */
export function holdsPcSound(mine: PcSoundClaim, theirs: PcSoundClaim | null, host: boolean): boolean {
  if (!mine.want) return false;
  if (!theirs?.want) return true;
  return mine.at === theirs.at ? host : mine.at > theirs.at;
}

/** Where the count is kept, so that a reload or a live update does not forget who chose last. */
export const AT_KEY = 'vr-lobby.pcSoundAt';

export interface AtStore {
  read(): number;
  write(at: number): void;
}

/** This tab's own: it outlives a reload and a live update, and no other tab has it. */
export const tabStore: AtStore = {
  read() {
    try {
      const at = Number(sessionStorage.getItem(AT_KEY));
      return Number.isInteger(at) && at > 0 && at <= MAX_AT ? at : 0;
    } catch {
      return 0;
    }
  },
  write(at) {
    try {
      sessionStorage.setItem(AT_KEY, String(at));
    } catch {
      // Then a reload starts at nothing, and the host's is heard when both want it.
    }
  },
};

/** Whose PC is heard: `mine`, `theirs`, or nobody's. */
export type PcSoundOf = 'mine' | 'theirs' | 'none';

/** This page's side of the agreement. */
export class PcSoundTurn {
  private at: number;
  private want = false;
  private theirs: PcSoundClaim | null = null;

  constructor(private readonly store: AtStore = tabStore) {
    this.at = store.read();
  }

  /** What the friend is told. */
  get claim(): PcSoundClaim {
    return { want: this.want, at: this.at };
  }

  /** The friend's page says who is heard, and so leaves out of what it plays what it would hear twice. */
  get friendAgrees(): boolean {
    return this.theirs !== null;
  }

  /** True when that is news. */
  setWant(want: boolean): boolean {
    if (want === this.want) return false;
    this.want = want;
    return true;
  }

  /** The player chose to be the one heard: after everything either page has chosen so far. */
  take(): void {
    this.at = Math.min(MAX_AT, Math.max(this.at, this.theirs?.at ?? 0) + 1);
    this.store.write(this.at);
  }

  /** What the friend's page said last; null from one that says nothing, and when the friend is gone. */
  hear(theirs: PcSoundClaim | null): void {
    this.theirs = theirs;
  }

  holds(host: boolean): boolean {
    return holdsPcSound(this.claim, this.theirs, host);
  }

  /** `friendSends`: a PC's sound arrives from the friend, whatever their page says. */
  of(host: boolean, friendSends: boolean): PcSoundOf {
    if (this.holds(host)) return 'mine';
    return this.theirs?.want || friendSends ? 'theirs' : 'none';
  }
}

/** The one line of the menu, and whether "Take" does anything. */
export function pcSoundLine(of: PcSoundOf, want: boolean, silent = false): { line: string; take: boolean } {
  if (of === 'mine') return { line: 'Your PC’s sound is live: your friend hears it.', take: false };
  if (of === 'none') return { line: 'No PC sound is live.', take: false };
  const live = silent ? 'Your friend’s PC sound is live, and silent while the room sounds.' : 'Your friend’s PC sound is live.';
  return want ? { line: `${live} Yours waits: press Take.`, take: true } : { line: live, take: false };
}

/**
 * The friend's PC sound holds what their lobby plays, and this page plays most of that itself: our own voice,
 * the agents, the room's sounds. Heard again from their PC it is an echo, late by the way there and back. So
 * what arrives is silenced while this page knows the room sounds, and for that long after.
 */

/** What the way back is taken to be until the connection says: capture, stream and the two buffers. */
export const TAIL_MS = 900;
export const TAIL_MIN_MS = 500;
export const TAIL_MAX_MS = 2000;
/**
 * From the friend's PC playing something to their page having its capture: the output device, the capture, the
 * stream to the bridge and on to the page. Not seen from here, so allowed for (it was 600 ms as the sender's cut).
 */
export const CAPTURE_MS = 450;
/** Shut within about 30 ms, opened within about 250 ms: neither is a click. */
export const DUCK_DOWN_S = 0.008;
export const DUCK_UP_S = 0.06;
/** How often it is asked whether the room sounds. By a timer: a covered window draws no frames. */
export const LOOK_MS = 50;

/** What the connection says of the way there and back. */
export interface EchoPath {
  /** There and back over the network. */
  rttMs: number | null;
  /** How long sound that arrives here waits before it is played; the friend's page is taken to wait as long. */
  bufferMs: number | null;
}

/**
 * How long after the room last sounded here its echo can still arrive: to the friend and back, their buffer
 * before they play it, their capture, and our buffer before we would.
 */
export function echoTailMs(path: EchoPath | null): number {
  if (!path || path.rttMs === null) return TAIL_MS;
  const tail = path.rttMs + 2 * (path.bufferMs ?? 100) + CAPTURE_MS;
  return Math.round(Math.min(TAIL_MAX_MS, Math.max(TAIL_MIN_MS, tail)));
}

export interface EchoDuck {
  /** Whether the friend's PC sound is to be silent now. */
  cut(roomSounds: boolean, tailMs: number, nowMs: number): boolean;
}

export function echoDuck(): EchoDuck {
  let until = -Infinity;
  return {
    cut(roomSounds, tailMs, nowMs) {
      if (roomSounds) until = nowMs + tailMs;
      return nowMs < until;
    },
  };
}

/** Sends a gain to silence or back, gently. */
export function fade(gain: Pick<AudioParam, 'setTargetAtTime' | 'cancelScheduledValues'>, cut: boolean, nowS: number): void {
  gain.cancelScheduledValues(nowS);
  gain.setTargetAtTime(cut ? 0 : 1, nowS, cut ? DUCK_DOWN_S : DUCK_UP_S);
}
