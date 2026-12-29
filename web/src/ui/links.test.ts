import { describe, expect, it } from 'vitest';
import { isDirectVideoUrl, parseLinkTarget, splitPlainLinks } from './links.ts';

describe('links', () => {
  it('parses web links and normalizes bare www addresses', () => {
    expect(parseLinkTarget('https://example.org/docs?a=1')).toEqual({
      kind: 'web',
      href: 'https://example.org/docs?a=1',
      display: 'example.org/docs?a=1',
    });
    expect(parseLinkTarget('http://example.org/')).toEqual({
      kind: 'web',
      href: 'http://example.org/',
      display: 'example.org',
    });
    expect(parseLinkTarget('www.example.org/guide')).toEqual({
      kind: 'web',
      href: 'https://www.example.org/guide',
      display: 'www.example.org/guide',
    });
  });

  it('resolves relative links only against an http(s) baseUrl', () => {
    expect(parseLinkTarget('../api.html', { baseUrl: 'https://example.org/docs/guide/index.html' })).toEqual({
      kind: 'web',
      href: 'https://example.org/docs/api.html',
      display: 'example.org/docs/api.html',
    });
    expect(parseLinkTarget('/relative/path.ts')).toBeNull();
    expect(parseLinkTarget('file:///etc/passwd', { baseUrl: 'https://example.org/', allowLocal: true })).toBeNull();
  });

  it('accepts local file paths only when allowLocal is true and forbids traversal', () => {
    expect(parseLinkTarget('file:///Users/a/notes.md')).toBeNull();
    expect(parseLinkTarget('file:///Users/a/notes.md', { allowLocal: true })).toEqual({
      kind: 'file',
      href: 'file:///Users/a/notes.md',
      display: 'file:///Users/a/notes.md',
    });
    expect(parseLinkTarget('web/src/ui/markdown.ts:42', { allowLocal: true })?.kind).toBe('file');
    expect(parseLinkTarget('C:\\proj\\main.rs', { allowLocal: true })?.kind).toBe('file');
    expect(parseLinkTarget('../secret.txt', { allowLocal: true })).toBeNull();
    expect(parseLinkTarget('file://evil.example/share', { allowLocal: true })).toBeNull();
  });

  it('rejects unsafe schemes, credentials, and control characters', () => {
    for (const bad of [
      '',
      'javascript:alert(1)',
      'data:text/html,<script>',
      'blob:https://example.org/1',
      'mailto:user@example.org',
      'ftp://example.org/file',
      '//evil.example/x',
      'https://user:pass@example.org/',
      'https://example.org/\nfoo',
    ]) {
      expect(parseLinkTarget(bad, { allowLocal: true }), bad).toBeNull();
    }
  });

  it('detects direct https video URLs', () => {
    expect(isDirectVideoUrl('https://cdn.example.org/demo.mp4?token=1')).toBe(true);
    expect(isDirectVideoUrl('https://cdn.example.org/demo.webm')).toBe(true);
    expect(isDirectVideoUrl('http://cdn.example.org/demo.mp4')).toBe(false);
    expect(isDirectVideoUrl('https://example.org/page.html')).toBe(false);
  });

  it('splits plain text around bare URLs while trimming trailing punctuation cleanly', () => {
    expect(splitPlainLinks('See https://example.org/a_(b), and www.example.com.')).toEqual([
      { text: 'See ' },
      { text: 'https://example.org/a_(b)', href: 'https://example.org/a_(b)' },
      { text: ', and ' },
      { text: 'www.example.com', href: 'https://www.example.com/' },
      { text: '.' },
    ]);
    expect(splitPlainLinks('(https://example.org/x).')).toEqual([
      { text: '(' },
      { text: 'https://example.org/x', href: 'https://example.org/x' },
      { text: ').' },
    ]);
  });
});
