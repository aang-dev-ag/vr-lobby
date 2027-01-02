/**
 * One recording as a backend reads it: it grows while the player speaks. Keeping it until its text
 * is there, and sending it again, is the `ListenStream`'s work.
 */

/** The most `next` gives at once: half a second. */
const PIECE = 8000;

export class Utterance {
  private parts: Int16Array[] = [];
  private joined = new Int16Array(0);
  private wake: Array<() => void> = [];
  private read = 0;
  length = 0;
  done = false;
  /** Resolves once the recording has ended. */
  readonly finished: Promise<void>;
  private end: () => void = () => {};

  constructor() {
    this.finished = new Promise((resolve) => (this.end = resolve));
  }

  push(samples: Int16Array): void {
    if (this.done || samples.length === 0) return;
    this.parts.push(samples.slice());
    this.length += samples.length;
    this.notify();
  }

  finish(): void {
    this.done = true;
    this.end();
    this.notify();
  }

  /** A copy of the samples from `from` to `to`, or what there is of them. */
  slice(from = 0, to = this.length): Int16Array<ArrayBuffer> {
    if (this.parts.length) {
      // Grown by doubling, so that a long recording is not copied again for every piece.
      let at = this.length - this.parts.reduce((sum, part) => sum + part.length, 0);
      if (this.length > this.joined.length) {
        const grown = new Int16Array(Math.max(this.length, this.joined.length * 2));
        grown.set(this.joined.subarray(0, at));
        this.joined = grown;
      }
      for (const part of this.parts) {
        this.joined.set(part, at);
        at += part.length;
      }
      this.parts = [];
    }
    const end = Math.min(to, this.length);
    return this.joined.slice(Math.min(from, end), end);
  }

  /** The next piece, or null once the recording has ended and all of it has been read. */
  async next(): Promise<Int16Array<ArrayBuffer> | null> {
    while (this.read >= this.length) {
      if (this.done) return null;
      await new Promise<void>((resolve) => this.wake.push(resolve));
    }
    const piece = this.slice(this.read, this.read + PIECE);
    this.read += piece.length;
    return piece;
  }

  private notify(): void {
    const wake = this.wake;
    this.wake = [];
    for (const resolve of wake) resolve();
  }
}
