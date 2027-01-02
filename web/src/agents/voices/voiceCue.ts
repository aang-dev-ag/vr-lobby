/**
 * Both players hear an agent's voice at the same moment. The page whose agent speaks decides when, as it did before
 * (agents/voices/voiceFloor.ts); it waits until the friend's page has the sound, tells it to begin, and begins itself
 * when that word has got there. The friend's page begins when it is told, whatever its own turns are.
 *
 * Nothing is kept silent for it: a friend's page that never says it is ready is waited for `CUE_WAIT_MS` at most, one
 * from before cues or with voices muted not at all (agents/voices/voiceShare.ts).
 */

/** How long a voice waits for the friend's page to have it, from when it was made. */
export const CUE_WAIT_MS = 15_000;
/** One that was never told to begin is forgotten after this long: its page is gone, or left it out. */
export const CUE_LOST_MS = 120_000;
/** No voice is put off for longer than this to begin with the friend's: a measured time may be wrong. */
const MAX_LEAD_S = 0.3;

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

/**
 * How long a word to the friend's page takes until it is acted on, from how long one there and back does. That is
 * asked every few seconds (`world_voice_echo`), and the middle of the last few counts: one of them may have waited
 * behind a voice that was being sent.
 */
export class WordTime {
  private readonly last: number[] = [];

  took(thereAndBackMs: number): void {
    if (!(thereAndBackMs >= 0)) return;
    this.last.push(thereAndBackMs);
    if (this.last.length > MEASURED) this.last.shift();
  }

  /** 0 while nothing is known. */
  get seconds(): number {
    const middle = [...this.last].sort((a, b) => a - b)[Math.floor((this.last.length - 1) / 2)] ?? 0;
    return Math.min(MAX_LEAD_S, middle / 2000);
  }
}
