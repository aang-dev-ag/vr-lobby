/**
 * An answer as it is written, cut into what can be said of it already: whole sentences, so that the
 * first is heard while the rest is still being written.
 */
import { MAX_SPOKEN_CHARS, spokenText, utf16Prefix } from './spokenText.ts';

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

/** As long as one piece given to a voice is at most: about 10 s of speech, which LuxTTS makes in one pass. */
export const DEFAULT_CHUNK_CHARS = 150;

const CLAUSE_END = /(?<=[,;:])\s+/;

/** Splits a single oversized piece on clause boundaries, then word boundaries. */
function splitLong(text: string, maxChars: number): string[] {
  const clean = text.trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];
  const out: string[] = [];
  let current = '';
  const flush = (): void => {
    if (current) {
      out.push(current);
      current = '';
    }
  };
  for (const clause of clean.split(CLAUSE_END).map((s) => s.trim()).filter(Boolean)) {
    if (clause.length <= maxChars) {
      const candidate = current ? `${current} ${clause}` : clause;
      if (candidate.length <= maxChars) {
        current = candidate;
      } else {
        flush();
        current = clause;
      }
      continue;
    }
    flush();
    for (const word of clause.split(/\s+/).filter(Boolean)) {
      if (!current) {
        current = word;
      } else if (current.length + 1 + word.length <= maxChars) {
        current = `${current} ${word}`;
      } else {
        out.push(current);
        current = word;
      }
    }
  }
  flush();
  return out;
}

/** Packs pieces up to `maxChars`, splitting any single piece that exceeds it. */
function pack(pieces: readonly string[], maxChars: number): string[] {
  const out: string[] = [];
  let current = '';
  for (const piece of pieces) {
    for (const part of splitLong(piece, maxChars)) {
      if (!current) {
        current = part;
      } else if (current.length + 1 + part.length <= maxChars) {
        current = `${current} ${part}`;
      } else {
        out.push(current);
        current = part;
      }
    }
  }
  if (current) out.push(current);
  return out;
}

/** Cuts already-cleaned spoken text into chunks of at most `maxChars` characters. */
export function chunkSpoken(text: string, maxChars = DEFAULT_CHUNK_CHARS, firstAlone = false): string[] {
  const sentences: string[] = [];
  let prev = 0;
  for (const end of ends(text)) {
    const slice = text.slice(prev, end).trim();
    if (slice) sentences.push(slice);
    prev = end;
  }
  const tail = text.slice(prev).trim();
  if (tail) sentences.push(tail);
  if (!sentences.length) return [];
  if (firstAlone) return [...splitLong(sentences[0]!, maxChars), ...pack(sentences.slice(1), maxChars)];
  return pack(sentences, maxChars);
}

/** One answer. What it gives out belongs together: it is said in order, and dropped as one. */
export class Sentences {
  /** Written, and not yet given out. */
  private pending = '';
  /** Units that may still be said: as much of an answer as one said at once. */
  private left = MAX_SPOKEN_CHARS;
  /** Whether anything of it was given out already. */
  private emitted = false;
  /** So many units of what was written were given out, or were nothing to say. */
  taken = 0;

  /** Takes the next piece of the answer and gives the sentences that are now whole. */
  push(piece: string): string | null {
    this.pending += piece;
    const cut = ends(this.pending).at(-1);
    return cut === undefined ? null : this.take(cut);
  }

  /** Takes the next piece and cuts any completed sentences into TTS-sized chunks. */
  pushChunks(piece: string, maxChunkChars = DEFAULT_CHUNK_CHARS): string[] {
    const spoken = this.push(piece);
    if (!spoken) return [];
    const chunks = chunkSpoken(spoken, maxChunkChars, !this.emitted);
    if (chunks.length) this.emitted = true;
    return chunks;
  }

  /** The agent stops writing for now, or for good: what there is can be said. */
  flush(): string | null {
    return this.take(this.pending.length);
  }

  /** Flushes the remaining text and cuts it into TTS-sized chunks. */
  flushChunks(maxChunkChars = DEFAULT_CHUNK_CHARS): string[] {
    const spoken = this.flush();
    if (!spoken) return [];
    const chunks = chunkSpoken(spoken, maxChunkChars, !this.emitted);
    if (chunks.length) this.emitted = true;
    return chunks;
  }

  private take(cut: number): string | null {
    const written = this.pending.slice(0, cut);
    this.pending = this.pending.slice(cut);
    this.taken += written.length;
    const words = utf16Prefix(spokenText(written), this.left);
    this.left -= words.length;
    return words || null;
  }

  /** A whole answer as its first sentence standalone and the rest packed into `maxChunkChars` chunks. */
  static split(text: string, maxChunkChars = DEFAULT_CHUNK_CHARS): { parts: string[] } {
    const answer = new Sentences();
    answer.pending = text;
    const raw: string[] = [];
    let prev = 0;
    for (const end of ends(text)) {
      const part = answer.take(end - prev);
      if (part) raw.push(part);
      prev = end;
    }
    const tail = answer.flush();
    if (tail) raw.push(tail);
    if (!raw.length) return { parts: [] };
    return { parts: [...splitLong(raw[0]!, maxChunkChars), ...pack(raw.slice(1), maxChunkChars)] };
  }
}
