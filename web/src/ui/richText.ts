import { head, type Measure, type TextStyle } from './text.ts';

/**
 * Wrapping of text whose style changes along the way, such as a sentence with a bold word or a piece of
 * code in it. `text.ts` wraps text of one style.
 */

export interface RunStyle extends TextStyle {
  color: string;
  strike?: boolean;
  underline?: boolean;
  /** Inline code: it stands on a background. */
  code?: boolean;
  /** Clickable destination for this run, when the window handles links. */
  link?: { href: string; label: string; display: string };
}

export interface Run {
  /** A `\n` starts a new line. */
  text: string;
  style: RunStyle;
}

/** A stretch of one style in a line, `x` from the start of the line. */
export interface Segment {
  text: string;
  style: RunStyle;
  x: number;
  w: number;
}

export interface Wrapped {
  lines: Segment[][];
  /** Something did not fit in the lines it was given. */
  cut: boolean;
}

/**
 * The longest start of `text` that is at most `maxW` wide, as a count of UTF-16 units; 0 when not even one
 * character fits. It never measures much more than a line's worth, however long the text is.
 */
export function prefixThatFits(text: string, style: TextStyle, maxW: number, measure: Measure): number {
  const fits = (n: number): boolean => measure(head(text, n), style) <= maxW;
  let lo = 0;
  let hi = Math.max(8, Math.ceil(maxW / (style.size * 0.5)));
  while (hi < text.length && fits(hi)) {
    lo = hi;
    hi *= 2;
  }
  hi = Math.min(hi, text.length);
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (fits(mid)) lo = mid;
    else hi = mid - 1;
  }
  return head(text, lo).length;
}

/** How many UTF-16 units the first character of `text` takes. */
export const firstLength = (text: string): number => (text.codePointAt(0)! > 0xffff ? 2 : 1);

const sameStyle = (a: RunStyle, b: RunStyle): boolean =>
  a === b ||
  (a.size === b.size &&
    a.weight === b.weight &&
    a.italic === b.italic &&
    a.mono === b.mono &&
    a.color === b.color &&
    a.strike === b.strike &&
    a.underline === b.underline &&
    a.code === b.code &&
    a.link?.href === b.link?.href);

/**
 * The runs broken into lines of at most `maxW`, at spaces where it can and inside a word where it must, at
 * most `maxLines` of them.
 */
export function wrapRuns(runs: readonly Run[], maxW: number, maxLines: number, measure: Measure): Wrapped {
  const lines: Segment[][] = [];
  let line: Run[] = [];
  let width = 0;
  /** The space before the word that is being gathered. */
  let space: Run | null = null;
  /** A word, which may change its style on the way. */
  let word: Run[] = [];
  let cut = false;

  const full = (): boolean => lines.length >= maxLines;

  const endLine = (): void => {
    if (full()) {
      cut = true;
    } else {
      const segments: Segment[] = [];
      let x = 0;
      for (let i = 0; i < line.length; ) {
        const { style } = line[i]!;
        let text = '';
        while (i < line.length && sameStyle(line[i]!.style, style)) text += line[i++]!.text;
        const w = measure(text, style);
        segments.push({ text, style, x, w });
        x += w;
      }
      lines.push(segments);
    }
    line = [];
    width = 0;
    space = null;
  };

  const add = (run: Run, w: number): void => {
    line.push(run);
    width += w;
  };

  /** A piece of a word that is wider than a line by itself, over as many lines as it needs. */
  const breakUp = (run: Run): void => {
    let rest = run.text;
    while (rest !== '' && !full()) {
      let n = prefixThatFits(rest, run.style, maxW - width, measure);
      // Not even a character fits beside what is there already.
      if (n === 0 && line.length > 0) {
        endLine();
        continue;
      }
      n ||= firstLength(rest);
      const piece = rest.slice(0, n);
      add({ text: piece, style: run.style }, measure(piece, run.style));
      rest = rest.slice(n);
      if (rest !== '') endLine();
    }
    if (rest !== '') cut = true;
  };

  const endWord = (): void => {
    if (word.length === 0) return;
    const widths = word.map((run) => measure(run.text, run.style));
    const wordW = widths.reduce((sum, w) => sum + w, 0);
    const spaceW = space && line.length > 0 ? measure(space.text, space.style) : 0;
    if (line.length > 0 && width + spaceW + wordW > maxW) endLine();
    else if (space && line.length > 0) add(space, spaceW);
    space = null;
    if (width + wordW <= maxW) word.forEach((run, i) => add(run, widths[i]!));
    else word.forEach(breakUp);
    word = [];
  };

  for (const run of runs) {
    for (const part of run.text.split(/(\n| +)/)) {
      if (full()) return { lines, cut: cut || part !== '' || line.length > 0 || word.length > 0 };
      if (part === '') continue;
      if (part === '\n') {
        endWord();
        endLine();
      } else if (part.startsWith(' ')) {
        endWord();
        space = { text: part, style: run.style };
      } else {
        word.push({ text: part, style: run.style });
      }
    }
  }
  endWord();
  if (line.length > 0) endLine();
  return { lines, cut };
}
