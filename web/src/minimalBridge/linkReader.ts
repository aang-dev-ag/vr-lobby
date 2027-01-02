/**
 * Reads web links and local files for the reader windows. The bridge only fetches the bytes (public
 * addresses only, files inside its `roots`); what they are and how they are shown is decided here.
 */
import type { LinkFetchResult } from '../agents/agentLink.ts';
import type { LinkReaderHost, MinimalTransport } from './contracts.ts';
import { read, type LineRange, type ReadRequest, type ReadResult } from './linkWorker.ts';
import { base64Length, fromBase64 } from '../shared/bytes.ts';
import { utf16Prefix } from '../speech/spokenText.ts';

const LINK_FETCH_TIMEOUT_MS = 20_000;
const MAX_URL_CHARS = 4096;
const MAX_IMAGE_BYTES = 1024 * 1024;
const NO_TEXT = 'This page has no readable text without JavaScript. Use "Open in browser" below to view it.';
const IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const TEXT_MIMES = ['application/json', 'application/xml', 'application/javascript', 'application/toml'];
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** What of a `Worker` is used. */
export interface ReadWorker {
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  postMessage(message: unknown): void;
  terminate(): void;
}

export interface LinkReaderOptions {
  transport: MinimalTransport;
  spawn?: () => ReadWorker | null;
}

const spawnWorker = (): ReadWorker | null =>
  typeof Worker === 'undefined' ? null : (new Worker(new URL('./linkWorker.ts', import.meta.url), { type: 'module' }) as unknown as ReadWorker);

/** The kind of picture, by its first bytes. */
export function sniffImage(head: Uint8Array): string | null {
  const starts = (...bytes: number[]): boolean => bytes.every((byte, i) => head[i] === byte);
  const ascii = (from: number, to: number): string => String.fromCharCode(...head.subarray(from, to));
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (starts(0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a') return 'image/gif';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/** A `data:` URI of a picture, or null when the bytes are none. */
export function imageDataUri(base64: string): string | null {
  if (!BASE64.test(base64)) return null;
  const mime = sniffImage(fromBase64(base64.slice(0, 16)));
  return mime ? `data:${mime};base64,${base64}` : null;
}

/** Splits an optional `:line`, `:line:col`, `#Lline` or `#Lstart-Lend` off a local path. */
export function splitLineSuffix(raw: string): { path: string; range: LineRange | null } {
  const hash = /^(.*)#L([1-9]\d*)(?:-L?(\d+))?$/.exec(raw);
  if (hash) {
    const start = Number(hash[2]);
    const end = hash[3] === undefined ? undefined : Number(hash[3]);
    if (end === undefined || end >= start) return { path: hash[1] ?? '', range: { start, ...(end !== undefined ? { end } : {}) } };
  }
  // Not the colon of a Windows drive.
  const colon = /^(.{2,}?):([1-9]\d*)(?::\d+)?$/.exec(raw);
  return colon ? { path: colon[1] ?? '', range: { start: Number(colon[2]) } } : { path: raw, range: null };
}

/** The path a `file://` address or a plain path means, or why it means none. */
function localPath(raw: string): { path: string } | { why: string } {
  let path = raw;
  if (/^file:\/\//i.test(raw)) {
    try {
      const url = new URL(raw);
      if (url.host && url.host !== 'localhost') return { why: 'Remote file:// addresses cannot be opened.' };
      path = decodeURIComponent(url.pathname).replace(/^\/(?=[A-Za-z]:)/, '');
    } catch {
      return { why: 'That file:// address could not be parsed.' };
    }
  }
  if (!path || path.includes('\0') || path.split(/[\\/]/).includes('..')) return { why: 'That path is not allowed.' };
  return { path };
}

const failed = (error: string, url?: string): LinkFetchResult => ({ ok: false, error, ...(url ? { final_url: url } : {}) });

function titleOf(url: string): string {
  try {
    const parsed = new URL(url);
    const last = parsed.pathname.split('/').at(-1);
    return utf16Prefix(last || parsed.host, 80);
  } catch {
    return utf16Prefix(url, 80);
  }
}

export function createLinkReaderHost(options: LinkReaderOptions): LinkReaderHost {
  const { transport } = options;
  const spawn = options.spawn ?? spawnWorker;
  let worker: ReadWorker | null = null;
  let serial = 0;
  const waiting = new Map<number, (result: ReadResult | null) => void>();

  const stopWorker = (): void => {
    for (const done of waiting.values()) done(null);
    waiting.clear();
    worker?.terminate();
    worker = null;
  };

  /** In the worker; in place where there is none. Null when it failed. */
  const convert = (request: ReadRequest): Promise<ReadResult | null> => {
    if (!worker) {
      worker = spawn();
      if (!worker) return Promise.resolve(read(request));
      worker.onmessage = ({ data }) => {
        const answer = data as { id: number; result?: ReadResult };
        waiting.get(answer.id)?.(answer.result ?? null);
        waiting.delete(answer.id);
      };
      worker.onerror = stopWorker;
    }
    const id = ++serial;
    return new Promise((resolve) => {
      waiting.set(id, resolve);
      worker?.postMessage({ id, request });
    });
  };

  const features = () => (transport.state === 'connected' ? (transport.manifest?.features ?? null) : null);

  const image = (base64: string, title: string, url: string): LinkFetchResult => {
    if (base64Length(base64) > MAX_IMAGE_BYTES) return failed('Image is larger than 1 MiB.', url);
    const uri = imageDataUri(base64);
    return uri
      ? { ok: true, kind: 'image', title, final_url: url, body: uri }
      : failed('Image bytes did not match a supported format.', url);
  };

  const web = async (url: string): Promise<LinkFetchResult> => {
    if (!features()?.web_fetch) return failed('This bridge does not fetch web pages.', url);
    const response = await transport.request<'web.fetch'>({ type: 'web.fetch', url });
    const final = response.final_url ?? url;
    if (!response.ok) return failed(response.error ?? 'Could not fetch that page.', final);
    const [type = '', ...params] = (response.content_type ?? 'text/plain').split(';');
    const mime = type.trim().toLowerCase() || 'text/plain';
    const title = titleOf(final);
    if (mime.startsWith('video/')) return { ok: true, kind: 'video', title, final_url: final };
    const body = response.body_b64 ?? '';
    if (IMAGE_MIMES.includes(mime)) {
      return response.truncated ? failed('Image is larger than 1 MiB.', final) : image(body, title, final);
    }
    const isHtml = mime === 'text/html' || mime === 'application/xhtml+xml';
    if (!isHtml && !mime.startsWith('text/') && !TEXT_MIMES.includes(mime)) {
      return failed(`Unsupported content type (${mime.slice(0, 100)}). Use Open in browser instead.`, final);
    }
    const charset = params.map((p) => /^\s*charset\s*=\s*"?([\w.:-]+)/i.exec(p)?.[1]).find(Boolean) ?? 'utf-8';
    const common = { body_b64: body, charset, cut: response.truncated === true };
    const made = await convert(isHtml ? { op: 'html', url: final, ...common } : { op: 'text', ...common });
    if (!made) return failed('That page could not be read.', final);
    const markdown = isHtml || mime === 'text/markdown' || mime === 'text/x-markdown';
    return {
      ok: true,
      kind: markdown ? 'markdown' : 'text',
      title: made.title ?? title,
      final_url: final,
      body: isHtml && !made.body.trim() ? NO_TEXT : made.body,
      ...(made.truncated ? { truncated: true } : {}),
    };
  };

  const file = async (raw: string): Promise<LinkFetchResult> => {
    if (!features()?.file_read) return failed('This bridge does not read local files.', raw);
    const { path: suffixed, range } = splitLineSuffix(raw);
    const found = localPath(suffixed);
    if ('why' in found) return failed(found.why, raw);
    const { path } = found;
    const response = await transport.request<'fs.read'>({ type: 'fs.read', path });
    if (!response.ok) return failed(response.error ?? 'That file cannot be read.', raw);
    const name = path.split(/[\\/]/).at(-1) || path;
    const title = range ? `${name}:${range.start}` : name;
    const extension = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '';
    const body = response.body_b64 ?? '';
    if (/^(?:png|jpe?g|webp|gif)$/.test(extension)) return image(body, title, path);
    const cut = (response.size_bytes ?? 0) > base64Length(body);
    const made = await convert({ op: 'file', body_b64: body, extension, range, cut });
    if (!made?.ok) return failed('Binary file cannot be shown as text.', path);
    return {
      ok: true,
      kind: 'markdown',
      title,
      final_url: path,
      body: made.body,
      ...(made.truncated ? { truncated: true } : {}),
    };
  };

  return {
    get canFetchLinks() {
      const enabled = features();
      return Boolean(enabled?.web_fetch || enabled?.file_read);
    },
    async fetchLink(url, allowLocal) {
      const target = url.trim();
      if (!target || target.length > MAX_URL_CHARS) return failed('That link cannot be opened.');
      const isWeb = /^https?:\/\//i.test(target);
      if (!isWeb && !allowLocal) return failed("Local file links from another player's window cannot be opened on this computer.", target);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          isWeb ? web(target) : file(target),
          new Promise<LinkFetchResult>((resolve) => {
            timer = setTimeout(() => resolve(failed('Timed out waiting for the bridge to load this link.')), LINK_FETCH_TIMEOUT_MS);
          }),
        ]);
      } catch (err) {
        return failed(err instanceof Error ? utf16Prefix(err.message, 300) : 'Could not load this link.', target);
      } finally {
        clearTimeout(timer);
      }
    },
    openLinkExternal(url) {
      if (!features()?.open_url || !/^https?:\/\//i.test(url)) return false;
      transport.request<'url.open'>({ type: 'url.open', url }).catch((err: unknown) => console.warn('[vr-lobby] the link was not opened', err));
      return true;
    },
    dispose: stopWorker,
  };
}
