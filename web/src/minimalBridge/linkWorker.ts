/**
 * Turns what a link or a file holds into what a reader window shows, off the render thread: untrusted
 * HTML into bounded Markdown with its title, without a DOM, and a file into a slice of code around its
 * line. In a worker, `onmessage` serves `ReadRequest`s.
 */
import { fromBase64 } from '../shared/bytes.ts';
import { utf16Prefix } from '../speech/spokenText.ts';

export const MAX_BODY_CHARS = 12_000;
const MAX_INPUT_CHARS = 1024 * 1024;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_TITLE_CHARS = 120;
/** A `<main>` or `<article>` with less than this is not the page. */
const MIN_PRIMARY_CHARS = 80;

export interface Extracted {
  title: string | null;
  markdown: string;
  truncated: boolean;
}

/** Without control and direction characters, which could disguise what is shown. */
export function sanitizeText(text: string, lines: boolean): string {
  const clean = text.replace(/[^\P{Cc}\n\t]|[\u200B\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/gu, '');
  return lines ? clean : clean.replace(/[\n\t]+/g, ' ');
}

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…', copy: '©', reg: '®',
  trade: '™', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', larr: '←', rarr: '→', bull: '•', middot: '·', times: '×',
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#[xX][0-9a-fA-F]{1,8}|#\d{1,8}|[a-zA-Z]{2,8});/g, (all, name: string) => {
    if (name[0] !== '#') return Object.hasOwn(ENTITIES, name) ? (ENTITIES[name] as string) : all;
    const code = /^#[xX]/.test(name) ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : all;
  });
}

const collapse = (text: string): string => text.split(/\s+/).filter(Boolean).join(' ');

class Sink {
  buf = '';
  quote = 0;
  private lineStart = true;
  private space = false;

  newline(): void {
    this.space = false;
    if (this.buf && !this.buf.endsWith('\n')) this.buf += '\n';
    this.lineStart = true;
  }

  blankLine(): void {
    this.newline();
    if (this.buf && !this.buf.endsWith('\n\n')) this.buf += '\n';
  }

  raw(text: string): void {
    this.buf += text;
    this.lineStart = text.endsWith('\n');
  }

  text(raw: string): void {
    for (const part of decodeEntities(raw).split(/(\s+)/)) {
      if (!part) continue;
      if (/^\s/.test(part)) this.space ||= !this.lineStart && this.buf !== '';
      else this.marker(part);
    }
  }

  marker(text: string): void {
    if (this.space) this.buf += ' ';
    this.space = false;
    if (this.lineStart) this.buf += '> '.repeat(this.quote);
    this.lineStart = false;
    this.buf += text;
  }
}

/** Their content is never text. */
const RAW_TAGS = new Set(['script', 'style', 'noscript', 'template']);
const DROPPED_TAGS = new Set([...RAW_TAGS, 'svg', 'iframe', 'object', 'embed', 'head']);
const BLOCK_TAGS = new Set(['p', 'div', 'section', 'header', 'footer', 'aside', 'nav', 'figure', 'figcaption']);
const MARKERS: Record<string, string> = { strong: '**', b: '**', em: '*', i: '*', del: '~~', s: '~~', code: '`' };

function attribute(attrs: string, name: string): string | null {
  for (const match of attrs.matchAll(/([^\s=/]+)(?:\s*=\s*(?:"([^"]*)"?|'([^']*)'?|([^\s]+)))?/g)) {
    if (match[1]?.toLowerCase() === name) return match[2] ?? match[3] ?? match[4] ?? null;
  }
  return null;
}

function webAddress(raw: string, base: string): string | null {
  const target = decodeEntities(raw).trim();
  if (!target || target.startsWith('#')) return null;
  try {
    const url = new URL(target, base);
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname) return null;
    // Parentheses would end the Markdown link early.
    return url.href.replace(/\(/g, '%28').replace(/\)/g, '%29');
  } catch {
    return null;
  }
}

class Parser {
  readonly full = new Sink();
  readonly primary = new Sink();
  title: string | null = null;
  /** Inside something dropped: its tag and how deep. */
  skipTag = '';
  private skip = 0;
  private depth = 0;
  private titleText: string | null = null;
  private lists: Array<{ ordered: boolean; next: number }> = [];
  private links: Array<string | null> = [];
  private label = '';
  private pre: string | null = null;
  private cell = false;
  private readonly base: string;

  constructor(base: string) {
    this.base = base;
  }

  get skipping(): boolean {
    return this.skip > 0 && this.skipTag !== 'head';
  }

  private each(apply: (sink: Sink) => void): void {
    apply(this.full);
    if (this.depth > 0) apply(this.primary);
  }

  text(text: string): void {
    if (this.titleText !== null) this.titleText += text;
    else if (this.skip > 0) return;
    else if (this.pre !== null) this.pre += decodeEntities(text);
    else if (this.links.length) this.label += text;
    else this.each((s) => s.text(text));
  }

  open(tag: string, attrs: string, selfClosing: boolean): void {
    if (tag === 'title' && !selfClosing && this.title === null && (this.skip === 0 || this.skipTag === 'head')) {
      this.titleText = '';
      return;
    }
    if (tag === 'body' && this.skip > 0 && this.skipTag === 'head') {
      this.titleText = null;
      this.skip = 0;
      return;
    }
    if (this.skip > 0) {
      if (tag === this.skipTag && !selfClosing) this.skip++;
      return;
    }
    if (DROPPED_TAGS.has(tag)) {
      if (!selfClosing) {
        this.skip = 1;
        this.skipTag = tag;
      }
      return;
    }
    if (tag === 'main' || tag === 'article') {
      this.each((s) => s.blankLine());
      if (!selfClosing) this.depth++;
      return;
    }
    if (this.pre !== null) {
      if (tag === 'br') this.pre += '\n';
      return;
    }
    this.openContent(tag, attrs, selfClosing);
  }

  private openContent(tag: string, attrs: string, selfClosing: boolean): void {
    if (/^h[1-6]$/.test(tag)) {
      const marker = `${'#'.repeat(Math.min(4, Number(tag[1])))} `;
      this.each((s) => {
        s.blankLine();
        s.marker(marker);
      });
    } else if (BLOCK_TAGS.has(tag)) this.each((s) => s.blankLine());
    else if (Object.hasOwn(MARKERS, tag)) this.mark(MARKERS[tag] as string);
    else if (tag === 'br') this.each((s) => s.newline());
    else if (tag === 'hr') {
      this.each((s) => {
        s.blankLine();
        s.raw('---\n\n');
      });
    } else if (tag === 'pre' && !selfClosing) this.pre = '';
    else if (tag === 'blockquote' && !selfClosing) {
      this.each((s) => {
        s.blankLine();
        s.quote++;
      });
    } else this.openStructure(tag, attrs, selfClosing);
  }

  private openStructure(tag: string, attrs: string, selfClosing: boolean): void {
    if ((tag === 'ul' || tag === 'ol') && !selfClosing) {
      this.each((s) => s.newline());
      this.lists.push({ ordered: tag === 'ol', next: 1 });
    } else if (tag === 'li') this.item();
    else if (tag === 'tr') {
      this.cell = false;
      this.each((s) => s.newline());
    } else if (tag === 'td' || tag === 'th') {
      if (this.cell) this.each((s) => s.marker(' | '));
      this.cell = true;
    } else if (tag === 'a' && !selfClosing) {
      const href = attribute(attrs, 'href');
      this.links.push(href === null ? null : webAddress(href, this.base));
    } else if (tag === 'img') {
      const alt = collapse(decodeEntities(attribute(attrs, 'alt') ?? ''));
      if (!alt) return;
      if (this.links.length) this.label += `[image: ${alt}]`;
      else this.each((s) => s.marker(`[image: ${alt}]`));
    }
  }

  private mark(marker: string): void {
    if (this.links.length) this.label += marker;
    else this.each((s) => s.marker(marker));
  }

  private item(): void {
    const indent = '  '.repeat(Math.max(0, this.lists.length - 1));
    const list = this.lists.at(-1);
    const marker = list?.ordered ? `${indent}${list.next++}. ` : `${indent}- `;
    this.each((s) => {
      s.newline();
      s.marker(marker);
    });
  }

  private closeLink(): void {
    const target = this.links.pop();
    if (target === undefined || this.links.length) return;
    const label = collapse(decodeEntities(this.label)).replace(/[[\]]/g, '');
    this.label = '';
    if (label) this.each((s) => s.marker(target ? `[${label}](${target})` : label));
  }

  private closePre(): void {
    const code = (this.pre ?? '').replace(/^\n+|\n+$/g, '');
    this.pre = null;
    const block = `${fence(code, '')}\n\n`;
    this.each((s) => {
      s.blankLine();
      s.raw(block);
    });
  }

  close(tag: string): void {
    if (this.titleText !== null && (tag === 'title' || tag === 'head')) {
      const title = sanitizeText(collapse(decodeEntities(this.titleText)), false);
      this.titleText = null;
      if (title) this.title = utf16Prefix(title, MAX_TITLE_CHARS);
      if (tag === 'title') return;
    }
    if (this.skip > 0) {
      if (tag === this.skipTag) this.skip--;
      return;
    }
    if (this.pre !== null) {
      if (tag === 'pre') this.closePre();
      return;
    }
    if (tag === 'main' || tag === 'article') {
      this.depth = Math.max(0, this.depth - 1);
      this.each((s) => s.blankLine());
    } else if (/^h[1-6]$/.test(tag) || BLOCK_TAGS.has(tag)) this.each((s) => s.blankLine());
    else if (Object.hasOwn(MARKERS, tag)) this.mark(MARKERS[tag] as string);
    else if (tag === 'blockquote') {
      this.each((s) => {
        s.blankLine();
        s.quote = Math.max(0, s.quote - 1);
      });
    } else if (tag === 'ul' || tag === 'ol') {
      this.lists.pop();
      this.each((s) => s.blankLine());
    } else if (tag === 'li' || tag === 'tr') this.each((s) => s.newline());
    else if (tag === 'a') this.closeLink();
  }

  /** What is left open at the end is still shown. */
  end(): void {
    if (this.pre !== null) this.closePre();
    while (this.links.length) this.closeLink();
  }
}

/** The `>` that ends the tag, not one inside quotes. */
function tagEnd(html: string, from: number): number {
  let quote = '';
  for (let i = from; i < html.length; i++) {
    const c = html[i] as string;
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '>') return i;
  }
  return -1;
}

/** One `<…>` at `at`; gives where to read on. */
function readTag(parser: Parser, html: string, at: number): number {
  if (html.startsWith('<!--', at)) {
    const end = html.indexOf('-->', at + 4);
    return end < 0 ? html.length : end + 3;
  }
  const end = tagEnd(html, at + 1);
  if (html[at + 1] === '!' || html[at + 1] === '?') return end < 0 ? html.length : end + 1;
  if (end < 0) {
    parser.text(html.slice(at));
    return html.length;
  }
  const match = /^\s*(\/?)([A-Za-z][^\s/]*)([\s\S]*?)(\/?)\s*$/.exec(html.slice(at + 1, end));
  if (!match) {
    if (!/^\s*\/?\s*$/.test(html.slice(at + 1, end))) parser.text(html.slice(at, end + 1));
    return end + 1;
  }
  const [, closing, name = '', attrs = '', selfClosing] = match;
  const tag = name.toLowerCase();
  if (closing) parser.close(tag);
  else if (!selfClosing && RAW_TAGS.has(tag) && !parser.skipping) {
    const close = new RegExp(`</${tag}(?=[\\s>])[^>]*>`, 'ig');
    close.lastIndex = end + 1;
    return close.exec(html) ? close.lastIndex : html.length;
  } else parser.open(tag, attrs, selfClosing === '/');
  return end + 1;
}

/** The readable Markdown and the title of an HTML document, bounded to `maxChars`. */
export function htmlToMarkdown(html: string, baseUrl: string, maxChars = MAX_BODY_CHARS): Extracted {
  const source = html.slice(0, MAX_INPUT_CHARS);
  const parser = new Parser(baseUrl);
  let at = 0;
  while (at < source.length) {
    const lt = source.indexOf('<', at);
    if (lt < 0) {
      parser.text(source.slice(at));
      break;
    }
    if (lt > at) parser.text(source.slice(at, lt));
    at = readTag(parser, source, lt);
  }
  parser.end();
  const chosen = parser.primary.buf.trim().length >= MIN_PRIMARY_CHARS ? parser.primary.buf : parser.full.buf;
  const tidy = chosen
    .replace(/\r\n?/g, '\n')
    .replace(/[^\S\n]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const clean = sanitizeText(tidy, true);
  return { title: parser.title, markdown: utf16Prefix(clean, maxChars), truncated: clean.length > maxChars };
}

/** `text` in a code block whose fence nothing in it can close. */
export function fence(text: string, language: string): string {
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const marks = '`'.repeat(longest + 1);
  return `${marks}${language}\n${text}\n${marks}`;
}

export interface LineRange {
  start: number;
  end?: number;
}

const LANGUAGES: Record<string, string> = {
  rs: 'rust', ts: 'ts', mts: 'ts', cts: 'ts', tsx: 'tsx', js: 'js', mjs: 'js', cjs: 'js', jsx: 'jsx', json: 'json',
  toml: 'toml', yaml: 'yaml', yml: 'yaml', css: 'css', html: 'html', htm: 'html', sh: 'sh', bash: 'sh', zsh: 'sh',
  py: 'py', sql: 'sql', xml: 'xml', svg: 'xml',
};

export interface FileText {
  body: string;
  truncated: boolean;
}

/** A text file as a reader window shows it; a long one around its line. Null for a binary file. */
export function renderFile(bytes: Uint8Array, extension: string, range: LineRange | null, cut = false): FileText | null {
  const truncated = cut || bytes.length > MAX_FILE_BYTES;
  const head = bytes.subarray(0, MAX_FILE_BYTES);
  if (head.includes(0)) return null;
  let text: string;
  try {
    // Where it was cut, the last character may be half there.
    text = new TextDecoder('utf-8', { fatal: true }).decode(head, { stream: truncated });
  } catch {
    return null;
  }
  const clean = sanitizeText(text.replace(/\r\n?/g, '\n'), true);
  const language = Object.hasOwn(LANGUAGES, extension) ? (LANGUAGES[extension] as string) : '';
  if ((extension === 'md' || extension === 'markdown') && !range) {
    return { body: utf16Prefix(clean, MAX_BODY_CHARS), truncated: truncated || clean.length > MAX_BODY_CHARS };
  }
  if (range && clean.length > MAX_BODY_CHARS - 100) {
    const lines = clean.replace(/\n$/, '').split('\n');
    const from = Math.min(lines.length, Math.max(0, range.start - 21));
    const to = Math.max(from, Math.min(lines.length, range.end ?? range.start + 100));
    const slice = utf16Prefix(lines.slice(from, to).join('\n'), MAX_BODY_CHARS - 120);
    return { body: `Lines ${from + 1}-${to}:\n\n${fence(slice, language)}`, truncated: true };
  }
  const max = MAX_BODY_CHARS - 24;
  return { body: fence(utf16Prefix(clean, max), language), truncated: truncated || clean.length > max };
}

export type ReadRequest =
  | { op: 'html'; body_b64: string; charset: string; url: string; cut: boolean }
  | { op: 'text'; body_b64: string; charset: string; cut: boolean }
  | { op: 'file'; body_b64: string; extension: string; range: LineRange | null; cut: boolean };

export interface ReadResult {
  /** False for a file that is not text. */
  ok: boolean;
  title: string | null;
  body: string;
  truncated: boolean;
}

function decode(base64: string, charset: string): string {
  const bytes = fromBase64(base64);
  try {
    return new TextDecoder(charset || 'utf-8').decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

export function read(request: ReadRequest): ReadResult {
  if (request.op === 'file') {
    const file = renderFile(fromBase64(request.body_b64), request.extension, request.range, request.cut);
    return file ? { ok: true, title: null, ...file } : { ok: false, title: null, body: '', truncated: false };
  }
  const text = decode(request.body_b64, request.charset);
  if (request.op === 'html') {
    const { title, markdown, truncated } = htmlToMarkdown(text, request.url);
    return { ok: true, title, body: markdown, truncated: request.cut || truncated };
  }
  const clean = sanitizeText(text.replace(/\r\n?/g, '\n'), true);
  return { ok: true, title: null, body: utf16Prefix(clean, MAX_BODY_CHARS), truncated: request.cut || clean.length > MAX_BODY_CHARS };
}

interface WorkerScope {
  onmessage: ((ev: { data: { id: number; request: ReadRequest } }) => void) | null;
  postMessage(message: unknown): void;
}

// Only in a worker: the page and the tests import the helpers.
if ('WorkerGlobalScope' in globalThis) {
  const scope = globalThis as unknown as WorkerScope;
  scope.onmessage = ({ data }) => {
    try {
      scope.postMessage({ id: data.id, result: read(data.request) });
    } catch (err) {
      scope.postMessage({ id: data.id, error: String(err) });
    }
  };
}
