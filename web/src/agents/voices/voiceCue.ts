/**
 * Both players hear an agent's voice at the same moment. The page whose agent speaks decides when, as it did before
 * (agents/voices/voiceFloor.ts); it waits until the friend's page has the sound, tells it at what moment to begin,
 * and begins itself at that moment. The moment is said by the friend's clock, and lies as far ahead as a word has
 * lately needed to get there and be acted on, so that a page that is busy for a while begins no later than the other.
 * The friend's page begins when it is told, whatever its own turns are.
 *
 * Nothing is kept silent for it: a friend's page that never says it is ready is waited for `CUE_WAIT_MS` at most, one
 * from before cues or with voices muted not at all (agents/voices/voiceShare.ts).
 */

/** How long a voice waits for the friend's page to have it, from when it was made. */
export const CUE_WAIT_MS = 15_000;
/** One that was never told to begin is forgotten after this long: its page is gone, or left it out. */
export const CUE_LOST_MS = 120_000;
/** No voice is put off for longer than this to begin with the friend's: a measured time may be wrong. */
export const MAX_LEAD_S = 0.3;

/** A voice of this side's that the friend has too. */
export interface VoiceCue {
  /** Its number, by which the friend's page knows it. */
  say: number;
  /** Whether it may begin: the friend has it, or is not waited for. */
  ready(): boolean;
  /** It begins now, `from` so many seconds into it. Gives the seconds to begin later here, for the word to get there. */
  started(from: number): number;
}

/** So many of the last measurements are kept. */
const MEASURED = 5;
/** So much is added to the longest way of late: the next may be a little longer. */
const SPARE_MS = 20;

interface Measured {
  thereAndBackMs: number;
  /** How far the friend's clock was ahead, were both ways equally long. Null: their page does not say. */
  aheadMs: number | null;
  /** How long the way there took, by the two clocks as they were. */
  there: number;
}

/**
 * What is known of the way to the friend's page and of its clock, from a word there and back (`world_voice_echo`). That
 * is asked a few times at once when they join, and every few seconds after.
 */
export class WordTime {
  private readonly last: Measured[] = [];

  /** It was sent at `sentMs`, was with the friend at `theirMs` by their clock, and is back at `nowMs`. */
  took(sentMs: number, theirMs: number | undefined, nowMs: number): void {
    const thereAndBackMs = nowMs - sentMs;
    if (!(thereAndBackMs >= 0)) return;
    this.last.push({ thereAndBackMs, aheadMs: theirMs === undefined ? null : theirMs - (sentMs + nowMs) / 2, there: (theirMs ?? 0) - sentMs });
    if (this.last.length > MEASURED) this.last.shift();
  }

  /** Whether it is to be asked again soon. */
  get fresh(): boolean {
    return this.last.length < MEASURED;
  }

  /** How far the friend's clock is ahead of this one. The quickest way there and back tells it best: it waited for least. */
  get aheadMs(): number | null {
    let best: Measured | null = null;
    for (const one of this.last) if (one.aheadMs !== null && (!best || one.thereAndBackMs < best.thereAndBackMs)) best = one;
    return best?.aheadMs ?? null;
  }

  /** How many seconds ahead a voice is to begin. 0 while nothing is known. */
  get seconds(): number {
    const ahead = this.aheadMs;
    if (ahead !== null) {
      const longest = Math.max(...this.last.filter((one) => one.aheadMs !== null).map((one) => one.there - ahead));
      return Math.min(MAX_LEAD_S, Math.max(0, longest + SPARE_MS) / 1000);
    }
    // Their page begins as soon as it is told: the middle of the last few is when that will be.
    const middle = this.last.map((one) => one.thereAndBackMs).sort((a, b) => a - b)[Math.floor((this.last.length - 1) / 2)] ?? 0;
    return Math.min(MAX_LEAD_S, middle / 2000);
  }
}
