import { describe, expect, it } from 'vitest';
import { OUTBOX_HIGH_WATER_BYTES, Outbox } from './outbox.ts';

function channel() {
  const sent: string[] = [];
  const dc = { readyState: 'open', bufferedAmount: 0, send: (text: string) => void (sent.push(text), (dc.bufferedAmount += text.length)) };
  return { dc, sent, as: dc as unknown as RTCDataChannel };
}
const big = (c: string): string => c.repeat(OUTBOX_HIGH_WATER_BYTES);

describe('what waits to go out', () => {
  it('goes at once while there is room, then waits in order and loses nothing', () => {
    const { dc, sent, as } = channel();
    const out = new Outbox(() => as);
    for (const text of ['a', big('b'), 'c', 'd']) out.send(text);
    expect(sent.length).toBe(2);
    expect(out.queued).toBe(OUTBOX_HIGH_WATER_BYTES + 3);
    dc.bufferedAmount = 0;
    out.drained();
    out.send('e');
    expect(sent.slice(2)).toEqual(['c', 'd', 'e']);
  });

  it('is gone on with by the next build, and forgotten with the channel', () => {
    const { dc, sent, as } = channel();
    const old = new Outbox(() => as);
    for (const text of [big('b'), 'c']) old.send(`${text}!`);
    const next = new Outbox(() => as);
    dc.bufferedAmount = 0;
    next.adopt(old.take());
    expect(sent.at(-1)).toBe('c!');
    expect(old.take()).toEqual([]);
    dc.readyState = 'closed';
    next.send('x');
    expect(sent.at(-1)).toBe('c!');
  });
});
