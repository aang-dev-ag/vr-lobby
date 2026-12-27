/**
 * Everything an agent writes is shown to the player as plain text. These take out what could make
 * it look like something else: control characters, zero-width characters and bidirectional
 * controls, the same set as `protocol/agent-ui.md` §3.
 */

const HIDDEN = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;
const BREAKS = /[\t\n\r\u2028\u2029]+/g;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** At most `max` UTF-16 units, never ending in half a character. @param {string} text @param {number} max */
export function clip(text, max) {
  if (text.length <= max) return text;
  let end = Math.max(0, max - 1);
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return `${text.slice(0, end)}…`;
}

/** Text of several lines: line breaks stay, everything hidden goes. @param {unknown} value @param {number} max */
export function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  // Cut before cleaning, so that a huge string costs no more than what is kept of it.
  const text = value.length > max * 2 ? value.slice(0, max * 2) : value;
  return clip(text.replace(/\r\n?/g, '\n').replace(HIDDEN, '').replace(LONE_SURROGATE, ''), max);
}

/** One line: line breaks and tabs become a blank. @param {unknown} value @param {number} max */
export function cleanLine(value, max) {
  if (typeof value !== 'string') return '';
  const text = value.length > max * 2 ? value.slice(0, max * 2) : value;
  return clip(text.replace(BREAKS, ' ').replace(HIDDEN, '').replace(LONE_SURROGATE, '').trim(), max);
}
