/**
 * Who may speak, for this player (agents/voices/agentVoice.ts), and how loud. Of the agents that stand close together
 * one speaks at a time. While either player talks, agents' voices go on and are quieter (`VOICE_FADE`), and no
 * agent begins a new answer. Each page says when its own player talks (agents/voices/voiceShare.ts); the turns it works
 * out for what its own player hears.
 */

/** Agents this near to each other take turns. */
export const TURN_RANGE_M = 3;
/** An agent keeps its turn this long after its last sound, for the next sentence of the same answer. */
export const TURN_LINGER_MS = 1200;
/** What the microphone hears counts as the player talking once it has gone on this long, so that a cough does not. */
export const TALK_ONSET_MS = 350;
/** And they are done once it has been quiet this long: a breath between two sentences is not the end. */
export const TALK_RELEASE_MS = 1200;

/**
 * An agent waits this long at most to begin an answer, for what a microphone hears without a break. More is not
 * somebody talking to be waited for: music, a game's sound or a noisy room, which would keep every agent silent
 * with nothing to show why.
 */
export const TALK_HOLD_MAX_MS = 8_000;

/** Whether talk still holds the agents back: not once it has gone on for too long, until it has been quiet. */
export class TalkHold {
  private since: number | null = null;

  holds(talking: boolean, nowMs: number): boolean {
    if (!talking) {
      this.since = null;
      return false;
    }
    this.since ??= nowMs;
    return nowMs - this.since < TALK_HOLD_MAX_MS;
  }
}

/** Whether the player talks: the talk control is held, or the microphone hears them. */
export interface TalkSigns {
  held: boolean;
  heard: boolean;
  /** How loud the friend's voice arrives at this moment, as its peak (0..1). Absent: they are not heard. */
  friend?: number;
}

export class PlayerTalking {
  private heardSince: number | null = null;
  private lastMs = -Infinity;
  private heldMs = -Infinity;
  private readonly hold = new TalkHold();

  /** What shows of it now. A page that stops saying so is taken to be quiet after a while. */
  hear({ held, heard }: TalkSigns, nowMs: number): void {
    this.heardSince = heard ? (this.heardSince ?? nowMs) : null;
    const goesOn = this.heardSince !== null && (this.now(nowMs) || nowMs - this.heardSince >= TALK_ONSET_MS);
    if (held || goesOn) this.lastMs = nowMs;
    if (held) this.heldMs = nowMs;
  }

  /**
   * Whether agents wait for this player now: while the talk control is held, however long, and for what the
   * microphone hears only as long as `TALK_HOLD_MAX_MS`.
   */
  holds(nowMs: number): boolean {
    const heard = this.hold.holds(this.now(nowMs), nowMs);
    return nowMs - this.heldMs < TALK_RELEASE_MS || heard;
  }

  now(nowMs: number): boolean {
    return nowMs - this.lastMs < TALK_RELEASE_MS;
  }
}

type Point = { x: number; y: number; z: number };

export interface Turn {
  /** Where the speaker's head is. Null: it is heard in no place, and so beside everyone. */
  at: Point | null;
  /** Its sound is running. */
  playing: boolean;
  /** When it took the turn it still has: it is speaking, was cut short, or has only just ended. Null: it waits. */
  took: number | null;
}

const near = (a: Point | null, b: Point | null): boolean => !a || !b || Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) <= TURN_RANGE_M;

/** Whether a speaker may begin, or go on, beside the others: none near it is heard, or had its turn first. */
export function mayStart(mine: Turn, others: readonly Turn[]): boolean {
  const since = mine.took ?? Infinity;
  return !others.some((other) => (other.playing || (other.took !== null && other.took < since)) && near(mine.at, other.at));
}

/**
 * How agents' voices give way while a player talks: they go on, quieter, and come back (the owner, 2026-12-31:
 * a voice that stopped at every word of theirs was too much). All the numbers of it are here.
 */
export const VOICE_FADE = {
  /** As loud as a voice stays under talk, of what it was: about -12 dB, still to be followed. */
  lowGain: 0.25,
  /** It is down after about this long, and back after about this long. */
  downS: 1,
  upS: 1.2,
  /** Talk counts once it has gone on this long, so that a cough or a breath does not move the level. */
  onsetMs: 350,
  /** A break this short in what begins is the same talk: between two syllables nothing is heard. */
  gapMs: 200,
  /** The voices stay low this long after the last sound of talk, over a breath between two sentences. */
  holdMs: 900,
  /** What goes on longer than this without such a break is not talk (music, a noisy room): the voices come back. */
  maxMs: 30_000,
  /** The friend's arriving voice, as its peak (0..1): louder than `friendOn` they are heard, until under `friendOff`. */
  friendOn: 0.03,
  friendOff: 0.015,
} as const;

/** The time constant that brings a gain to within a twentieth of where it goes in `seconds`. */
export const fadeTimeConstant = (seconds: number): number => seconds / 3;

/** Whether a level is heard: once over `on`, until under `off`, so that one near the line does not flicker. */
export class LevelGate {
  private open = false;

  constructor(
    private readonly on: number = VOICE_FADE.friendOn,
    private readonly off: number = VOICE_FADE.friendOff,
  ) {}

  hear(level: number): boolean {
    this.open = level > (this.open ? this.off : this.on);
    return this.open;
  }
}

/** Whether agents' voices are low now, from whether somebody is heard talking at this moment. */
export class TalkFade {
  /** When the talk that is heard began, and when something of it was last heard. */
  private since: number | null = null;
  private lastMs = -Infinity;
  private low = false;
  /** It went on for too long: no talk until it has been quiet. */
  private spent = false;

  /** Once a frame, or as often as there is something to say. True while the voices are to be low. */
  update(talking: boolean, nowMs: number): boolean {
    if (talking) {
      if (this.since === null || (!this.low && !this.spent && nowMs - this.lastMs > VOICE_FADE.gapMs)) this.since = nowMs;
      this.lastMs = nowMs;
    }
    const quietMs = nowMs - this.lastMs;
    if (this.low || this.spent) {
      if (quietMs >= VOICE_FADE.holdMs) {
        this.low = this.spent = false;
        this.since = null;
      } else if (this.low && nowMs - (this.since ?? nowMs) >= VOICE_FADE.maxMs) {
        this.low = false;
        this.spent = true;
      }
    } else if (talking && nowMs - (this.since ?? nowMs) >= VOICE_FADE.onsetMs) {
      this.low = true;
    } else if (!talking && quietMs > VOICE_FADE.gapMs) {
      this.since = null;
    }
    return this.low;
  }
}
