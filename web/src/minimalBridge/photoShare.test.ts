import { describe, expect, it } from 'vitest';
import { createPhotoShare } from './photoShare.ts';

const picture = { mime: 'image/jpeg', data_b64: 'aGVsbG8=' };

function setup(woken = true) {
  const saved: string[] = [];
  const wakes: Array<[string, string, string | undefined]> = [];
  const paged: Array<Record<string, unknown>> = [];
  const names: Record<string, string> = { c1: 'Scout', c2: 'Riddler' };
  const share = createPhotoShare({
    acp: () => ({
      sessions: { open: Object.keys(names).map((key) => ({ key })) } as never,
      agentOf: (key) => (names[key] ? { id: key, name: names[key] } : null),
      instanceOf: (key) => ({ id: `p-${key}`, version: '', rev: 1, persona: names[key]!, name: names[key]! }),
    }),
    pictures: () => ({ save: (owner) => (saved.push(owner), { id: 'pic-7', source: 'shared', mime: picture.mime, size_bytes: 5, taken_at_ms: 0 }) }),
    wakes: () => ({ fire: (convo, wake) => (wakes.push([convo, wake.text, wake.player]), woken) }),
    page: { run: async (_op, args) => (paged.push(args), { delivered: args.to, failed: [] }) },
  });
  return { share, saved, wakes, paged };
}

const scout = { id: 'persona', name: 'Persona', convo: 'c1' };

describe('a photo an agent sends', () => {
  it('goes into another persona’s pictures and wakes it, and the rest is the page’s', async () => {
    const t = setup();
    const result = await t.share.send(scout, ['riddler', 'players'], picture);
    expect(result).toEqual({ delivered: ['riddler', 'my_player', 'friend'], failed: [] });
    expect(t.saved).toEqual(['convo:c2']);
    expect(t.wakes[0]![0]).toBe('c2');
    expect(t.wakes[0]![1]).toContain('Scout sent you a photo: it is "pic-7"');
    expect(t.paged).toEqual([{ ...picture, from: 'Scout', to: ['my_player', 'friend'] }]);
  });

  it('carries whose turn it was sent in', async () => {
    const t = setup();
    t.share.turn('c1', 'friend');
    await t.share.send(scout, ['Riddler'], picture);
    expect(t.wakes[0]![2]).toBe('friend');
    expect(t.paged).toEqual([]);
  });

  it('says so where the other cannot be woken', async () => {
    const t = setup(false);
    expect((await t.share.send(scout, ['Riddler'], picture)).failed).toMatchObject([{ to: 'Riddler' }]);
  });

  it('from the friend’s agent reaches the persona it names', () => {
    const t = setup();
    t.share.arrived('p-c2', { ...picture, from: 'Billy (Ann’s)' });
    expect(t.wakes).toMatchObject([['c2', expect.stringContaining('Billy (Ann’s)'), 'friend']]);
  });
});
