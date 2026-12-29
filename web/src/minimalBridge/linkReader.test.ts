import { describe, expect, it, vi } from 'vitest';
import { createLinkReaderHost, imageDataUri, sniffImage, splitLineSuffix, type ReadWorker } from './linkReader.ts';
import { htmlToMarkdown, read, renderFile, type ReadRequest } from './linkWorker.ts';
import { toBase64 } from './speech/bytes.ts';
import { fakeTransport } from './speech/fakeTransport.testhelper.ts';

const b64 = (text: string): string => toBase64(new TextEncoder().encode(text));
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1]);
const base = 'https://example.org/docs/page';

describe('HTML to Markdown', () => {
  const html = `<!doctype html><html><head><title>A &amp; B</title><style>p{}</style></head><body>
    <nav>Menu</nav><article><h1>Heading</h1>
    <p>Some <b>bold</b> and <em>soft</em> text with a <a href="../other?a=1&amp;b=2">link</a> &mdash; here, long enough to be chosen.</p>
    <script>document.write("</p>not text")</script>
    <ul><li>one</li><li>two<ol><li>deeper</li></ol></li></ul>
    <pre><code>fn main() {
    let a = 1 &lt; 2;
}</code></pre>
    <blockquote><p>quoted</p></blockquote>
    <table><tr><th>a</th><th>b</th></tr></table>
    <img alt="a cat" src="c.png"><a href="javascript:alert(1)">bad</a></article></body></html>`;

  it('keeps the article with its headings, links, lists and code', () => {
    const { title, markdown, truncated } = htmlToMarkdown(html, base);
    expect(title).toBe('A & B');
    expect(truncated).toBe(false);
    expect(markdown).toContain('# Heading');
    expect(markdown).toContain('Some **bold** and *soft* text with a [link](https://example.org/other?a=1&b=2) — here');
    expect(markdown).toContain('- one\n- two\n  1. deeper');
    expect(markdown).toContain('```\nfn main() {\n    let a = 1 < 2;\n}\n```');
    expect(markdown).toContain('> quoted');
    expect(markdown).toContain('a | b');
    expect(markdown).toContain('[image: a cat]');
    expect(markdown).not.toMatch(/Menu|not text|javascript|p\{\}/);
  });

  it('survives broken markup and bounds its result', () => {
    expect(htmlToMarkdown('<p>1 < 2 and <a href="/x">open', base).markdown).toContain('1');
    expect(htmlToMarkdown('<script>never closed', base).markdown).toBe('');
    expect(htmlToMarkdown('<svg><title>no</title></svg><p>x</p>', base)).toMatchObject({ title: null, markdown: 'x' });
    expect(htmlToMarkdown('&constructor; &#x41; &#xD800;', base).markdown).toBe('&constructor; A &#xD800;');
    const long = htmlToMarkdown(`<p>${'word '.repeat(100)}</p>`, base, 50);
    expect([long.markdown.length, long.truncated]).toEqual([50, true]);
  });
});

describe('pictures and local files', () => {
  it('knows pictures by their bytes', () => {
    expect(sniffImage(PNG)).toBe('image/png');
    expect(sniffImage(new TextEncoder().encode('GIF89a..'))).toBe('image/gif');
    expect(sniffImage(new TextEncoder().encode('RIFF....WEBPVP8 '))).toBe('image/webp');
    expect(sniffImage(new TextEncoder().encode('<svg/>'))).toBeNull();
    expect(imageDataUri(toBase64(PNG))).toBe(`data:image/png;base64,${toBase64(PNG)}`);
    expect(imageDataUri('" onerror="x')).toBeNull();
  });

  it('splits line suffixes without breaking a drive letter', () => {
    expect(splitLineSuffix('src/a.ts:12')).toEqual({ path: 'src/a.ts', range: { start: 12 } });
    expect(splitLineSuffix('src/a.ts:12:5')).toEqual({ path: 'src/a.ts', range: { start: 12 } });
    expect(splitLineSuffix('src/a.ts#L3-L9')).toEqual({ path: 'src/a.ts', range: { start: 3, end: 9 } });
    expect(splitLineSuffix('C:\\a\\b.rs:7')).toEqual({ path: 'C:\\a\\b.rs', range: { start: 7 } });
    expect(splitLineSuffix('C:\\a\\b.rs')).toEqual({ path: 'C:\\a\\b.rs', range: null });
  });

  it('shows a long file around its line and refuses binary ones', () => {
    const text = new TextEncoder().encode(Array.from({ length: 2000 }, (_, i) => `line ${i + 1}`).join('\n'));
    const shown = renderFile(text, 'ts', { start: 500 });
    expect(shown?.body).toMatch(/^Lines 480-600:\n\n```ts\nline 480\n/);
    expect(shown?.truncated).toBe(true);
    expect(renderFile(new TextEncoder().encode('has ``` in it'), 'py', null)?.body).toBe('````py\nhas ``` in it\n````');
    expect(renderFile(new Uint8Array([1, 0, 2]), 'bin', null)).toBeNull();
    expect(renderFile(new Uint8Array([0xff, 0xfe]), 'txt', null)).toBeNull();
  });
});

function reader(answer: (frame: Record<string, unknown>) => Record<string, unknown>, spawn: () => ReadWorker | null = () => null) {
  const fake = fakeTransport({ request: answer });
  return { ...fake, host: createLinkReaderHost({ transport: fake.transport, spawn }) };
}

describe('the link reader', () => {
  it('fetches a page through the bridge and converts it in its worker', async () => {
    const terminate = vi.fn();
    const worker: ReadWorker = {
      onmessage: null,
      onerror: null,
      postMessage(message) {
        const { id, request } = message as { id: number; request: ReadRequest };
        queueMicrotask(() => worker.onmessage?.({ data: { id, result: read(request) } }));
      },
      terminate,
    };
    const { host, requests } = reader(
      () => ({ ok: true, final_url: base, content_type: 'text/html; charset=utf-8', body_b64: b64('<title>T</title><p>Hi</p>') }),
      () => worker,
    );
    expect(host.canFetchLinks).toBe(true);
    await expect(host.fetchLink('https://example.org/a', false)).resolves.toEqual({
      ok: true,
      kind: 'markdown',
      title: 'T',
      final_url: base,
      body: 'Hi',
    });
    expect(requests[0]).toEqual({ type: 'web.fetch', url: 'https://example.org/a' });
    host.dispose();
    expect(terminate).toHaveBeenCalled();
  });

  it('tells videos, pictures, text and what it cannot show apart', async () => {
    const answers: Record<string, Record<string, unknown>> = {
      'https://x.test/v.mp4': { ok: true, content_type: 'video/mp4' },
      'https://x.test/p.png': { ok: true, content_type: 'image/png', body_b64: toBase64(PNG) },
      'https://x.test/fake.png': { ok: true, content_type: 'image/png', body_b64: b64('<html>') },
      'https://x.test/t.txt': { ok: true, content_type: 'text/plain', body_b64: b64('a\r\nb') },
      'https://x.test/z.zip': { ok: true, content_type: 'application/zip', body_b64: '' },
    };
    const { host } = reader((frame) => answers[String(frame['url'])] ?? { ok: false, error: 'HTTP 404' });
    await expect(host.fetchLink('https://x.test/v.mp4', false)).resolves.toMatchObject({ ok: true, kind: 'video', title: 'v.mp4' });
    await expect(host.fetchLink('https://x.test/p.png', false)).resolves.toMatchObject({ ok: true, kind: 'image' });
    await expect(host.fetchLink('https://x.test/fake.png', false)).resolves.toMatchObject({ ok: false });
    await expect(host.fetchLink('https://x.test/t.txt', false)).resolves.toMatchObject({ kind: 'text', body: 'a\nb' });
    await expect(host.fetchLink('https://x.test/z.zip', false)).resolves.toMatchObject({ ok: false });
    await expect(host.fetchLink('https://x.test/gone', false)).resolves.toMatchObject({ ok: false, error: 'HTTP 404' });
  });

  it('reads a local file for its own player only', async () => {
    const { host, requests } = reader(() => ({ ok: true, body_b64: b64('const a = 1;\n'), size_bytes: 13 }));
    await expect(host.fetchLink('src/a.ts:1:7', false)).resolves.toMatchObject({ ok: false });
    await expect(host.fetchLink('../secret', true)).resolves.toMatchObject({ ok: false, error: 'That path is not allowed.' });
    await expect(host.fetchLink('file://elsewhere/a', true)).resolves.toMatchObject({ ok: false });
    expect(requests).toEqual([]);
    await expect(host.fetchLink('file:///work/src/a%20b.ts:1', true)).resolves.toMatchObject({
      ok: true,
      kind: 'markdown',
      title: 'a b.ts:1',
      body: '```ts\nconst a = 1;\n\n```',
    });
    expect(requests).toEqual([{ type: 'fs.read', path: '/work/src/a b.ts' }]);
  });

  it('does only what the manifest enables', async () => {
    const { host, state, requests } = reader(() => ({}));
    expect(host.openLinkExternal('https://example.org/')).toBe(true);
    expect(host.openLinkExternal('file:///etc/passwd')).toBe(false);
    state.manifest = { executables: [], endpoints: [], video: [], features: { web_fetch: false, open_url: false, file_read: false } };
    expect(host.canFetchLinks).toBe(false);
    expect(host.openLinkExternal('https://example.org/')).toBe(false);
    await expect(host.fetchLink('https://example.org/', false)).resolves.toMatchObject({ ok: false });
    await expect(host.fetchLink('/a/b', true)).resolves.toMatchObject({ ok: false });
    expect(requests).toHaveLength(1);
  });
});
