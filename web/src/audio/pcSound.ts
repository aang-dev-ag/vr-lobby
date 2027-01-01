/**
 * Whose PC is heard in the room, and what of it is not played (docs/SCREEN-AUDIO-ARCHITECTURE.md §5).
 *
 * The sound of a screen of this PC is a capture of everything the PC plays, the lobby included. Two PCs that
 * each send that and play the other's would feed each other for ever. So one PC's sound is in the room at a
 * time: a page either sends its PC's sound or plays the friend's, never both, whatever the friend's page does.
 * Who it is, both pages work out from the same two claims.
 */

import { MAX_PC_SOUND_AT as MAX_AT, type PcSoundClaim } from '../protocol/controlMessages.ts';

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

/**
 * Whose PC is heard: `mine`, `theirs`, nobody's, or `both`. Both, when each page's capture of its PC leaves the
 * lobby out (`bothClean`): then nothing goes round, and no turn is taken.
 */
export type PcSoundOf = 'mine' | 'theirs' | 'none' | 'both';

/**
 * Both PCs can be heard at once: each page's sound of its PC has nothing of the lobby in it, so neither carries
 * the other's back. A friend who does not say so (an older page, or one whose capture is the whole PC's) is
 * taken to send what its lobby plays too.
 */
export function bothClean(mineClean: boolean, theirs: PcSoundClaim | null): boolean {
  return mineClean && theirs?.want === true && theirs.clean === true;
}

/** This page's side of the agreement. */
export class PcSoundTurn {
  private at: number;
  private want = false;
  private clean = false;
  private theirs: PcSoundClaim | null = null;

  constructor(private readonly store: AtStore = tabStore) {
    this.at = store.read();
  }

  /** What the friend is told. */
  get claim(): PcSoundClaim {
    return { want: this.want, at: this.at, ...(this.want && this.clean ? { clean: true } : {}) };
  }

  /** The friend's page says who is heard, and so leaves out of what it plays what it would hear twice. */
  get friendAgrees(): boolean {
    return this.theirs !== null;
  }

  /** `clean`: the sound has nothing of the lobby in it. True when that is news. */
  setWant(want: boolean, clean = false): boolean {
    if (want === this.want && clean === this.clean) return false;
    this.want = want;
    this.clean = clean;
    return true;
  }

  /** Both PCs are heard at once: neither's sound has the lobby in it. */
  get both(): boolean {
    return this.want && bothClean(this.clean, this.theirs);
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

  /** What the friend's page said last. */
  get friend(): PcSoundClaim | null {
    return this.theirs;
  }

  holds(host: boolean): boolean {
    return holdsPcSound(this.claim, this.theirs, host);
  }

  /** `friendSends`: a PC's sound arrives from the friend, whatever their page says. */
  of(host: boolean, friendSends: boolean): PcSoundOf {
    if (this.both) return 'both';
    if (this.holds(host)) return 'mine';
    return this.theirs?.want || friendSends ? 'theirs' : 'none';
  }
}

/** A PC's sound that has not sounded for this long is quiet: the menu says so, and the friend's page is told. */
export const QUIET_MS = 3000;

/**
 * What is the matter with the PC sound that is live: `quiet`, nothing sounds from it; `missing`, the friend's
 * does not arrive here; `unheard`, ours sounds here and the friend's page says it does not there.
 */
export type PcSoundTrouble = 'quiet' | 'missing' | 'unheard';

/** The one line of the menu, and whether "Take" does anything. It says what is, from the side that receives too. */
export function pcSoundLine(of: PcSoundOf, want: boolean, silent: string | null = null, trouble?: PcSoundTrouble): { line: string; take: boolean } {
  if (of === 'both') {
    if (trouble === 'quiet') return { line: 'Both PCs are heard at once, but nothing sounds from yours now.', take: false };
    return { line: 'Both PCs are heard at once: your friend hears yours, and you hear theirs.', take: false };
  }
  if (of === 'mine') {
    if (trouble === 'quiet') return { line: 'Your PC is the one heard, but nothing sounds from it now.', take: false };
    if (trouble === 'unheard') return { line: 'Your PC is the one heard, but your friend’s page says nothing of it sounds there.', take: false };
    return { line: 'Your PC’s sound is live: your friend hears it.', take: false };
  }
  if (of === 'none') return { line: 'No PC sound is live.', take: false };
  let live = silent ? `Your friend’s PC sound is live, and quieter while ${silent} is heard.` : 'Your friend’s PC sound is live.';
  if (trouble === 'missing') live = 'Your friend’s PC is the one heard, but no sound of it arrives here.';
  else if (trouble === 'quiet') live = 'Your friend’s PC is the one heard, but nothing sounds from it now.';
  return want ? { line: `${live} Yours waits: press Take.`, take: true } : { line: live, take: false };
}

/**
 * The friend's PC sound holds what their lobby plays, and this page plays most of that itself: our own voice,
 * the agents, the room's sounds. Heard again from their PC it is an echo, late by the way there and back. So
 * what arrives is turned down while this page knows the room sounds, and for that long after.
 *
 * Turned down, not off (the owner, 2026-12-31: with it off, neither heard the other's PC at all, since something
 * in a room nearly always sounds). At `DUCK_GAIN` the friend's game or music goes on underneath, and the copy
 * of a voice, which arrives well under the voice itself, is some 20 dB lower again: not made out as an echo.
 * And never for long: what sounds without a break for `CUT_MAX_MS` is not waited for any more.
 */

/** How loud the friend's PC sound stays while the room sounds, of what it was: -20 dB. */
export const DUCK_GAIN = 0.1;
/** One turning down lasts this long at most; the next begins after the room has been quiet for the tail. */
export const CUT_MAX_MS = 10_000;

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

/** What the connection says of the way there and back, and of how much sound of screens it has carried. */
export interface EchoPath {
  /** Bytes of screens' sound sent and received so far; null where that is not known. */
  sentBytes?: number | null;
  gotBytes?: number | null;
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
  /** Whether the friend's PC sound is to be low now. */
  cut(roomSounds: boolean, tailMs: number, nowMs: number): boolean;
  /** The room has sounded for too long without a break: it is not turned down until it has been quiet. */
  readonly spent: boolean;
}

export function echoDuck(): EchoDuck {
  let until = -Infinity;
  let since: number | null = null;
  let last = -Infinity;
  let spent = false;
  return {
    cut(roomSounds, tailMs, nowMs) {
      if (roomSounds) last = nowMs;
      else if (nowMs - last >= tailMs) {
        spent = false;
        since = null;
      }
      if (roomSounds && !spent) {
        since ??= nowMs;
        if (nowMs - since >= CUT_MAX_MS) {
          spent = true;
          until = -Infinity;
        } else until = nowMs + tailMs;
      }
      return nowMs < until;
    },
    get spent() {
      return spent;
    },
  };
}

/** Sends a gain down or back, gently. */
export function fade(gain: Pick<AudioParam, 'setTargetAtTime' | 'cancelScheduledValues'>, cut: boolean, nowS: number): void {
  gain.cancelScheduledValues(nowS);
  gain.setTargetAtTime(cut ? DUCK_GAIN : 1, nowS, cut ? DUCK_DOWN_S : DUCK_UP_S);
}

/**
 * Everything a page knows of the PC sound, for saying why it is or is not heard (Settings > Sound, and so the
 * agents' `settings_get`).
 */
export interface PcSoundState {
  of: PcSoundOf;
  /** This PC's sound: there is none to send, it waits for the friend's, or it is sent. */
  ours: 'none' | 'waits' | 'sent';
  /** How long it has been sent, and how long the capture that is sent has not sounded. */
  sentForMs: number;
  sentQuietMs: number;
  /** The connection carries what is sent: its bytes grow. Null where that is not known. */
  sentFlows: boolean | null;
  /** For a friend whose page is older, it is cut now while somebody talks. */
  sentCut: boolean;
  /** This PC's sound has nothing of the lobby in it: the browser captures it and leaves this page out. */
  clean?: boolean;
  /** The friend's page says whose PC is heard. */
  friendAgrees: boolean;
  /** What the friend's page says of ours: it sounds there, or not. Absent from one that does not say. */
  friendHeard: boolean | undefined;
  /**
   * The friend's PC sound: none arrives, theirs waits while ours is heard, their page says it shares one and
   * none arrives, it arrives and is not played, or it is played.
   */
  theirs: 'none' | 'waits' | 'said' | 'unplayed' | 'played';
  gotQuietMs: number;
  gotFlows: boolean | null;
  /** What sounds in the room, for which the friend's PC sound is low now. */
  low: string | null;
  /** The room has sounded for too long: it is not turned down any more. */
  spent: boolean;
  build: string;
  friendBuild: string | undefined;
}

const sounding = (quietMs: number): string => (quietMs < QUIET_MS ? 'sounds now' : `has been silent for ${Math.round(quietMs / 1000)} s`);
const carried = (flows: boolean | null): string => (flows === null ? '' : flows ? ' The connection carries it.' : ' The connection carries none of it.');

/** What is the matter, for the menu's one line. */
export function pcSoundTrouble(s: PcSoundState): PcSoundTrouble | undefined {
  if (s.of === 'both') return s.sentQuietMs >= QUIET_MS ? 'quiet' : undefined;
  if (s.of === 'mine') return s.sentQuietMs >= QUIET_MS ? 'quiet' : s.friendHeard === false && s.sentForMs >= QUIET_MS ? 'unheard' : undefined;
  if (s.of !== 'theirs') return undefined;
  if (s.theirs === 'said' || s.theirs === 'none') return 'missing';
  return s.theirs === 'played' && s.gotQuietMs >= QUIET_MS ? 'quiet' : undefined;
}

/** It all in plain sentences: who is heard, what is sent, what arrives, what is turned down and why, and the builds. */
export function pcSoundReport(s: PcSoundState): string[] {
  const who = { both: 'Both PCs are heard in the room at once: neither’s sound has the lobby in it.', mine: 'Your PC is the one heard in the room.', theirs: 'Your friend’s PC is the one heard in the room.', none: 'No PC’s sound is in the room.' };
  const lines = [who[s.of]];
  if (s.ours === 'none') lines.push('This page has no sound of your PC to send: no screen of your PC that has sound is shown to your friend.');
  else if (s.ours === 'waits') lines.push(`Your PC’s sound is not sent, because your friend’s is the one heard: “Make your PC the one heard” changes that.${s.clean ? ' Both are heard at once when your friend presses “Share this PC’s sound” too.' : ''}`);
  else {
    lines.push(`Your PC’s sound is sent to your friend${s.clean ? ' without the lobby in it' : ''}, and it ${sounding(s.sentQuietMs)}.${carried(s.sentFlows)}`);
    if (s.sentQuietMs >= QUIET_MS) lines.push(s.clean ? 'Silent means that nothing plays on your PC, or that “Also share system audio” was not ticked.' : 'Silent means that nothing plays on your PC, or that the capture the bridge sends of it carries nothing.');
    if (s.clean) {
      if (s.of !== 'both') lines.push('Your friend’s PC can be heard at the same time once they press “Share this PC’s sound” too.');
    } else if (!s.friendAgrees) lines.push(`Your friend’s page does not say whose PC is heard (an older build, or it has not answered), so yours is cut while somebody talks${s.sentCut ? ', as it is now' : ''}.`);
    else if (s.friendHeard === true) lines.push('Your friend’s page says it arrives there and sounds.');
    else if (s.friendHeard === false) lines.push('Your friend’s page says that nothing of it sounds there.');
  }
  if (s.of === 'both') lines.push('Your friend’s PC sound is played here as it arrives, from their screen.');
  else if (s.theirs === 'played') {
    lines.push(`Your friend’s PC sound arrives here, and it ${sounding(s.gotQuietMs)}.${carried(s.gotFlows)}`);
    if (s.low) lines.push(`It is turned down now, while ${s.low} is heard.`);
    else lines.push(s.spent ? 'It plays as loud as it is: the room has sounded for over 10 s without a break, and it is no longer turned down for that.' : 'It plays as loud as it is.');
  } else if (s.theirs === 'unplayed') lines.push('Your friend’s PC sound arrives here and is not played, because yours is the one heard.');
  else if (s.theirs === 'waits') lines.push('Your friend’s PC sound waits, and is not sent here while yours is the one heard.');
  else if (s.theirs === 'said') lines.push('Your friend’s page says it shares its PC’s sound, but none arrives here.');
  else lines.push('No sound of your friend’s PC arrives here.');
  lines.push(`This page is build ${s.build}; ${s.friendBuild ? `your friend’s is build ${s.friendBuild}` : 'your friend’s page does not say its build: it is older, or not connected'}.`);
  return lines;
}
