/**
 * Parsing and classification of clickable links in room windows and agent chats. Pure leaf module:
 * never touches the DOM or network, and strictly rejects unsafe schemes.
 */

export type LinkKind = 'web' | 'file';

export interface ParsedLink {
  kind: LinkKind;
  /** Canonical target passed to `onLink` and the bridge. */
  href: string;
  /** Safe short label shown on hover and in window headers. */
  display: string;
}

const MAX_LINK_CHARS = 4096;
const BAD_SCHEMES = /^\s*(?:javascript|data|blob|vbscript|mailto|about|ftp):/i;
const WINDOWS_ABS = /^[A-Za-z]:[/\\]/;
const HAS_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const VIDEO_EXT = /\.(?:mp4|webm|ogv|m4v)$/i;
const RELATIVE_FILE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._@+-]+)*(?:\.[A-Za-z0-9]{1,12})?(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)?$/;

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function webUrl(raw: string, baseUrl?: string): ParsedLink | null {
  let url: URL;
  try {
    url = baseUrl ? new URL(raw, baseUrl) : new URL(raw);
  } catch {
    return null;
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.hostname === '') return null;
  if (url.username !== '' || url.password !== '') return null;
  const href = url.href;
  const display = `${url.host}${url.pathname === '/' && !url.search ? '' : url.pathname + url.search}`;
  return { kind: 'web', href, display: display.slice(0, 120) };
}

function isLocalCandidate(raw: string): boolean {
  if (/^file:\/\//i.test(raw)) {
    const after = raw.slice(7);
    return after.startsWith('/') || /^localhost\//i.test(after);
  }
  if (raw.startsWith('/')) return !raw.startsWith('//') && /^\/[A-Za-z0-9._@~-]/.test(raw);
  if (WINDOWS_ABS.test(raw)) return true;
  if (HAS_SCHEME.test(raw)) return false;
  if (!RELATIVE_FILE.test(raw)) return false;
  if (raw.split('/').includes('..')) return false;
  return raw.includes('/') || /\.[A-Za-z0-9]{1,12}(?::\d+|#L\d+)?/.test(raw);
}

/**
 * Parses a link target into a safe web or local file link, or null when disallowed.
 * Relative URLs resolve against `opts.baseUrl` when it is an `http(s)` URL; local file paths are
 * accepted only when `opts.allowLocal` is true and no `opts.baseUrl` is set.
 */
export function parseLinkTarget(raw: string, opts: { baseUrl?: string | undefined; allowLocal?: boolean | undefined } = {}): ParsedLink | null {
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed.length > MAX_LINK_CHARS || hasControlChars(trimmed)) return null;
  if (BAD_SCHEMES.test(trimmed) || trimmed.startsWith('//')) return null;

  if (/^https?:\/\//i.test(trimmed)) return webUrl(trimmed);
  if (/^www\.[A-Za-z0-9-]+\.[A-Za-z]/i.test(trimmed)) return webUrl(`https://${trimmed}`);

  if (opts.baseUrl && /^https?:\/\//i.test(opts.baseUrl)) {
    if (/^file:\/\//i.test(trimmed)) return null;
    return webUrl(trimmed, opts.baseUrl);
  }

  if (opts.allowLocal === true && isLocalCandidate(trimmed)) {
    if (trimmed.split(/[\\/]/).includes('..')) return null;
    return { kind: 'file', href: trimmed, display: trimmed.slice(0, 120) };
  }
  return null;
}

/** True for an `https://` URL pointing straight at a video file browsers play natively. */
export function isDirectVideoUrl(href: string): boolean {
  try {
    const url = new URL(href);
    return url.protocol === 'https:' && VIDEO_EXT.test(url.pathname);
  } catch {
    return false;
  }
}

const PLAIN_URL = /(?:https?:\/\/[^\s<>()]+(?:\([^\s<>()]*\)[^\s<>()]*)*|(?<=^|[\s([<"'])www\.[A-Za-z0-9-]+\.[A-Za-z][^\s<>()]*)/gi;

function trimTrailingPunctuation(raw: string): string {
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1]!;
    if (ch === '.' || ch === ',' || ch === ';' || ch === ':' || ch === '!' || ch === '?') {
      end--;
      continue;
    }
    if (ch === ')') {
      const part = raw.slice(0, end);
      const opens = (part.match(/\(/g) ?? []).length;
      const closes = (part.match(/\)/g) ?? []).length;
      if (closes > opens) {
        end--;
        continue;
      }
    }
    break;
  }
  return raw.slice(0, end);
}

/** Splits plain text into literal stretches and bare `http(s)://` / `www.` links. */
export function splitPlainLinks(text: string): Array<{ text: string; href?: string }> {
  const out: Array<{ text: string; href?: string }> = [];
  PLAIN_URL.lastIndex = 0;
  let at = 0;
  for (let match = PLAIN_URL.exec(text); match !== null; match = PLAIN_URL.exec(text)) {
    const raw = trimTrailingPunctuation(match[0]);
    if (raw === '') continue;
    const parsed = parseLinkTarget(raw);
    if (!parsed) continue;
    if (match.index > at) out.push({ text: text.slice(at, match.index) });
    out.push({ text: raw, href: parsed.href });
    at = match.index + raw.length;
    PLAIN_URL.lastIndex = at;
  }
  if (at < text.length) out.push({ text: text.slice(at) });
  return out;
}
