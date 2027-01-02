/** What a voice should say of what an agent wrote: no markup, code, addresses or emoji, one line. */

/** What is said aloud at most: a caption is short, and so is its sound. In UTF-16 units. */
export const MAX_SPOKEN_CHARS = 1200;

const SCHEME = /(?:https?|file|ftp):\/\//i;
/** A bare `www.` address: at the start of a word, or after a bracket or quote. */
const WWW = /(?<=^|[([<"'])www\.[A-Za-z0-9][^)\]>"']*?\.[^)\]>"']*?[A-Za-z]/i;
// The signs of rights and trade marks are pictographs too, but are read as words.
const EMOJI = /(?![©®™])(?:\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator}|\u{200D}|\u{FE0F}|\u{20E3}|[\u{E0020}-\u{E007F}])/gu;

/** The start of `text`, at most `max` units long, with no character cut in two. */
export function utf16Prefix(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/** What stands before an address: in writing without spaces that is the sentence it is in. */
function beforeAddress(word: string): string {
  const found = [SCHEME.exec(word), WWW.exec(word)].flatMap((match) => (match ? [match.index] : []));
  return found.length ? word.slice(0, Math.min(...found)) : word;
}

export function spokenText(text: string): string {
  // Every second piece between fences is inside a block; a fence that is never closed opens none.
  const pieces = text.split('```');
  const unclosed = pieces.length % 2 === 0;
  const plain = pieces.filter((_, i) => i % 2 === 0 || (unclosed && i === pieces.length - 1)).join(' ');
  const words = plain
    // `[words](address)` as its words.
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .split(/\s+/)
    .map(beforeAddress)
    .join(' ');
  const line = words
    // Emphasis goes without a trace, so that no space is left before a comma.
    .replace(/[*_~`]/g, '')
    .replace(/[#>|\p{Cc}]/gu, ' ')
    .replace(EMOJI, '')
    .replace(/\s+/g, ' ')
    .trim();
  return utf16Prefix(line, MAX_SPOKEN_CHARS);
}
