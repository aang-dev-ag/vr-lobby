/**
 * Who may speak, for this player (world/agentVoice.ts): no agent while either player talks, and of the
 * agents that stand close together one at a time. Each page says when its own player talks
 * (world/voiceShare.ts); the turns it works out for what its own player hears.
 */

/** Agents this near to each other take turns. */
export const TURN_RANGE_M = 3;
/** An agent keeps its turn this long after its last sound, for the next sentence of the same answer. */
export const TURN_LINGER_MS = 1200;
/** What the microphone hears counts as the player talking once it has gone on this long, so that a cough does not. */
export const TALK_ONSET_MS = 350;
/** And they are done once it has been quiet this long: a breath between two sentences is not the end. */
export const TALK_RELEASE_MS = 1200;

/** Whether the player talks: the talk control is held, or the microphone hears them. */
export interface TalkSigns {
  held: boolean;
  heard: boolean;
}

export class PlayerTalking {
  private heardSince: number | null = null;
  private lastMs = -Infinity;

  /** What shows of it now. A page that stops saying so is taken to be quiet after a while. */
  hear({ held, heard }: TalkSigns, nowMs: number): void {
    this.heardSince = heard ? (this.heardSince ?? nowMs) : null;
    const goesOn = this.heardSince !== null && (this.now(nowMs) || nowMs - this.heardSince >= TALK_ONSET_MS);
    if (held || goesOn) this.lastMs = nowMs;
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
