import { describe, expect, it } from 'vitest';
import type { PluginRoomSpec } from './api.ts';
import { DEFAULT_PORTAL_AT, parsePluginModule, parseRoom } from './model.ts';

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
