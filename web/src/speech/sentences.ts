/**
 * An answer as it is written, cut into what can be said of it already: whole sentences, so that the
 * first is heard while the rest is still being written.
 */
import { MAX_SPOKEN_CHARS, spokenText, utf16Prefix } from './spokenText.ts';

let next = 0;

/** Whether what is cut off here ends outside a code block. */
const outsideCode = (text: string): boolean => (text.split('```').length - 1) % 2 === 0;

/** `1.` of a numbered list is not a sentence. */
const listNumber = (before: string): boolean => /^\s*\d+\.$/.test(before.slice(before.lastIndexOf('\n') + 1));

/**
 * Where the sentences that are certainly over end: at a line's end, after `。！？`, or after `.`, `!`,
 * `?` or `…` once the next word is there and does not go on in small letters.
 */
function ends(text: string): number[] {
  const out: number[] = [];
  for (const match of text.matchAll(/[\n。！？.!?…]/g)) {
    const after = match.index + 1;
    if ('.!?…'.includes(match[0])) {
      const rest = text.slice(after).replace(/^["')*_]+/, '');
      const word = rest.trimStart();
      if (word === rest || !word || /^\p{Ll}/u.test(word) || listNumber(text.slice(0, after))) continue;
    }
    if (outsideCode(text.slice(0, after))) out.push(after);
  }
  return out;
}

/** One answer. What it gives out belongs together: it is said in order, and dropped as one. */
export class Sentences {
  readonly id = ++next;
  /** Written, and not yet given out. */
  private pending = '';
  /** Units that may still be said: as much of an answer as one said at once. */
  private left = MAX_SPOKEN_CHARS;

  /** Takes the next piece of the answer and gives the sentences that are now whole. */
  push(piece: string): string | null {
    this.pending += piece;
    const cut = ends(this.pending).at(-1);
    return cut === undefined ? null : this.take(cut);
  }

  /** The agent stops writing for now, or for good: what there is can be said. */
  flush(): string | null {
    return this.take(this.pending.length);
  }

  private take(cut: number): string | null {
    const written = this.pending.slice(0, cut);
    this.pending = this.pending.slice(cut);
    const words = utf16Prefix(spokenText(written), this.left);
    this.left -= words.length;
    return words || null;
  }

  /** A whole answer as its first sentence and the rest: the first is made, and heard, sooner. */
  static split(text: string): { id: number; parts: string[] } {
    const answer = new Sentences();
    answer.pending = text;
    const first = ends(text)[0];
    const parts = [first === undefined ? null : answer.take(first), answer.flush()];
    return { id: answer.id, parts: parts.filter((part) => part !== null) };
  }
}
