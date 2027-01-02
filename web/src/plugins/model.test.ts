import { describe, expect, it } from 'vitest';
import type { PluginRoomSpec } from './api.ts';
import { canShare } from './kept.ts';
import { DEFAULT_PORTAL_AT, fileNameOf, isLocalAddress, parsePluginModule, parseRoom, readAddress } from './model.ts';

describe('the address of a plugin', () => {
  it('is written down in one way, and is the file where GitHub shows a page about it', () => {
    expect(readAddress('  example.org/tv.js#top ')).toBe('https://example.org/tv.js');
    expect(readAddress('https://github.com/me/tv/blob/main/dist/tv.js')).toBe('https://raw.githubusercontent.com/me/tv/main/dist/tv.js');
    expect(readAddress('https://github.com/me/tv/releases/tv.js')).toBe('https://github.com/me/tv/releases/tv.js');
    expect(readAddress('http://localhost:8080/tv.js')).toBe('http://localhost:8080/tv.js');
    expect(fileNameOf('https://example.org/a/tv.js?x=1')).toBe('tv.js');
    expect(fileNameOf('https://example.org/')).toBe('example.org');
  });

  it('is refused with words for the player', () => {
    for (const typed of ['', 'http://example.org/tv.js', 'ftp://example.org/tv.js', 'https://me:secret@example.org/tv.js', 'https://', `https://example.org/${'a'.repeat(3000)}`]) {
      expect(() => readAddress(typed), typed).toThrow(/address/i);
    }
  });

  it('goes to the friend only when it works there', () => {
    const hash = 'a'.repeat(64);
    expect(canShare('https://example.org/tv.js', hash)).toBe(true);
    for (const url of ['https://localhost/tv.js', 'http://127.0.0.1:1/tv.js', 'http://example.org/tv.js', 'nonsense']) expect(canShare(url, hash), url).toBe(false);
    expect(canShare('https://example.org/tv.js', 'short')).toBe(false);
    expect(isLocalAddress('http://[::1]:80/')).toBe(true);
    expect(isLocalAddress('https://localhost.example.org/')).toBe(false);
  });
});

describe('the file and its rooms', () => {
  const good = { apiVersion: 1, id: 'tv', name: 'TV Room', activate() {} };
  it('has to be a plugin for this lobby', () => {
    expect(parsePluginModule({ default: good })).toBe(good);
    for (const [change, why] of [
      [{ apiVersion: 2 }, /version 2/],
      [{ id: 'TV Room' }, /id/],
      [{ name: ' ' }, /name/],
      [{ activate: 1 }, /activate/],
    ] as const) {
      expect(() => parsePluginModule({ default: { ...good, ...change } })).toThrow(why);
    }
    expect(() => parsePluginModule({})).toThrow(/default export/);
  });

  it('gets a room an id from its name, and a place for its portal', () => {
    const environment = { mount() {} };
    expect(parseRoom({ name: 'TV Room', environment })).toMatchObject({ id: 'tv-room', name: 'TV Room', portalAt: DEFAULT_PORTAL_AT });
    expect(parseRoom({ name: 'TV', environment, portalAt: [1, 0, NaN] })).toMatchObject({ portalAt: DEFAULT_PORTAL_AT });
    for (const spec of [{ name: '!!', environment }, { name: 'Lobby', environment }, { name: 'TV' }]) expect(() => parseRoom(spec as PluginRoomSpec)).toThrow();
  });
});
