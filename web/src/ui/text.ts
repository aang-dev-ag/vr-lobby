/**
 * Measuring and breaking text for a canvas. Shared by everything that draws words in the room, with the
 * width supplied from outside so that it runs without one.
 */

export interface TextStyle {
  size: number;
  weight: number;
  italic?: boolean;
  /** In the monospace font, for code. */
  mono?: boolean;
}
/** Width of `text` in logical pixels when drawn in `style`. */
export type Measure = (text: string, style: TextStyle) => number;

export const ELLIPSIS = '…';

/** The longest start of `text` that is whole UTF-16 characters and `n` units at most. */
export function head(text: string, n: number): string {
  const code = text.charCodeAt(n - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? n - 1 : n);
}

/** `text` if it fits in `maxW`, else its start with `…`. */
export function fitText(text: string, style: TextStyle, maxW: number, measure: Measure): string {
  if (measure(text, style) <= maxW) return text;
  let lo = 0;
  let hi = text.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (measure(head(text, mid).trimEnd() + ELLIPSIS, style) <= maxW) lo = mid;
    else hi = mid - 1;
  }
  return head(text, lo).trimEnd() + ELLIPSIS;
}

/** `text` if it fits in `maxW`, else `…` with its end: for a line that grows while it is read. */
export function fitTail(text: string, style: TextStyle, maxW: number, measure: Measure): string {
  if (measure(text, style) <= maxW) return text;
  let lo = 1;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (measure(ELLIPSIS + text.slice(mid).trimStart(), style) <= maxW) hi = mid;
    else lo = mid + 1;
  }
  const code = text.charCodeAt(lo);
  return ELLIPSIS + text.slice(code >= 0xdc00 && code <= 0xdfff ? lo + 1 : lo).trimStart();
}

/** A word wider than the line is broken where it has to be: its full lines go to `lines`, the rest is returned. */
function breakWord(word: string, style: TextStyle, maxW: number, limit: number, measure: Measure, lines: string[]): string {
  let rest = word;
  while (lines.length < limit && rest.length > 1 && measure(rest, style) > maxW) {
    let lo = 1;
    let hi = rest.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (measure(head(rest, mid), style) <= maxW) lo = mid;
      else hi = mid - 1;
    }
    const piece = head(rest, lo) || rest.slice(0, 2);
    lines.push(piece);
    rest = rest.slice(piece.length);
  }
  return rest;
}

/**
 * `text` broken into lines of at most `maxW`, at spaces where it can and inside a word where it must;
 * `\n` starts a new line. What does not fit in `maxLines` is cut and the last line ends in `…`.
 */
export function wrapText(text: string, style: TextStyle, maxW: number, maxLines: number, measure: Measure): string[] {
  // One line more than asked for, to know whether something was left over.
  const limit = maxLines + 1;
  const all: string[] = [];
  for (const paragraph of text.split('\n')) {
    if (all.length >= limit) break;
    let line = '';
    for (const word of paragraph.split(' ')) {
      if (all.length >= limit) break;
      if (word === '') continue;
      const candidate = line === '' ? word : `${line} ${word}`;
      if (measure(candidate, style) <= maxW) {
        line = candidate;
        continue;
      }
      if (line !== '') all.push(line);
      line = breakWord(word, style, maxW, limit, measure, all);
    }
    all.push(line);
  }
  while (all.length > 1 && all[all.length - 1] === '') all.pop();
  if (all.length <= maxLines) return all;
  const lines = all.slice(0, maxLines);
  let last = lines[maxLines - 1];
  while (last.length > 0 && measure(last.trimEnd() + ELLIPSIS, style) > maxW) last = head(last, last.length - 1);
  lines[maxLines - 1] = last.trimEnd() + ELLIPSIS;
  return lines;
}

/**
 * The newest end of `text`, on at most `maxLines` lines filled from the end; a leading "…" says that there was
 * more. For what is being said, read while it grows.
 */
export function wrapTail(text: string, style: TextStyle, maxW: number, maxLines: number, measure: Measure): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let at = words.length;
  while (at > 0 && lines.length < maxLines) {
    let line = words[--at]!;
    while (at > 0 && measure(`${ELLIPSIS}${words[at - 1]} ${line}`, style) <= maxW) line = `${words[--at]} ${line}`;
    // A word, or a run without spaces, that is wider than the line by itself keeps its end.
    while (line.length > 1 && measure(ELLIPSIS + line, style) > maxW) {
      const code = line.charCodeAt(1);
      line = line.slice(code >= 0xdc00 && code <= 0xdfff ? 2 : 1);
    }
    lines.unshift(line);
  }
  // Words were left out, or the first one shown was cut.
  if (at > 0 || (lines.length > 0 && lines.join(' ').length < words.join(' ').length)) lines[0] = ELLIPSIS + lines[0];
  return lines;
}

/**
 * `text` broken into all its lines, or, where those are more than `maxLines`, its first and its last ones
 * with a line between them that says how much is missing. For what the player decides on: the end of a
 * command matters as much as its start.
 */
export function wrapEnds(text: string, style: TextStyle, maxW: number, maxLines: number, measure: Measure): string[] {
  const all = wrapText(text, style, maxW, Number.MAX_SAFE_INTEGER, measure);
  if (all.length <= maxLines) return all;
  const tail = Math.max(1, Math.ceil((maxLines - 1) / 2));
  const start = Math.max(0, maxLines - 1 - tail);
  const missing = all.slice(start, all.length - tail).reduce((n, line) => n + line.length, 0);
  return [...all.slice(0, start), `[… ${missing} characters not shown …]`, ...all.slice(all.length - tail)];
}

/** `text` if it fits in `maxW`, else its two ends with `…` between them. */
export function fitEnds(text: string, style: TextStyle, maxW: number, measure: Measure): string {
  if (measure(text, style) <= maxW) return text;
  const start = fitText(text, style, maxW / 2, measure);
  return start + fitTail(text, style, maxW - measure(start, style), measure).slice(ELLIPSIS.length);
}
