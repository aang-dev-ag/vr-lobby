import { describe, expect, it } from 'vitest';
import { WORLD_MAX_MESSAGE_BYTES, WORLD_VOICE_MAX_BYTES, WORLD_VOICE_PART_BYTES, type WorldVoiceMessage } from '../../world/types.ts';
import { VOICE_HEARS_REPEAT_MS, VOICE_PART_TIMEOUT_MS, VOICE_QUEUE_BYTES, VOICE_SEND_WAITING, VoiceShare } from './voiceShare.ts';

/** Two pages, each with a player who may or may not listen. What one sends, the other gets, as JSON. */
function pair(hears: [boolean, boolean] = [true, true]) {
  let now = 0;
  const heard: Array<Array<{ actor: string; bytes: Uint8Array }>> = [[], []];
  const sent: WorldVoiceMessage[][] = [[], []];
  const listening = [...hears];
  let lose: ((m: WorldVoiceMessage) => boolean) | null = null;
  const slapped: Array<Array<[string, boolean]>> = [[], []];
  const sides: VoiceShare[] = [0, 1].map(
    (i) =>
      new VoiceShare({
        send: (m) => {
          sent[i].push(m);
          expect(new TextEncoder().encode(JSON.stringify(m)).length).toBeLessThanOrEqual(WORLD_MAX_MESSAGE_BYTES);
          if (!lose?.(m)) sides[1 - i].handleMessage(JSON.parse(JSON.stringify(m)));
        },
        hears: () => listening[i],
        play: (actor, bytes) => heard[i].push({ actor, bytes }),
        hushed: (actor, own) => slapped[i].push([actor, own]),
        now: () => now,
      }),
  );
  const frames = (n: number, ms = 16): void => {
    for (let k = 0; k < n; k++) {
      now += ms;
      for (const side of sides) side.update();
    }
  };
  return { a: sides[0], b: sides[1], heard, sent, listening, frames, losing: (fn: typeof lose) => (lose = fn), slapped };
}

const sound = (length: number): Uint8Array => Uint8Array.from({ length }, (_, i) => (i * 31 + 7) % 256);

describe("a puppet's voice, for both players", () => {
  it('reaches a friend who listens, whole, two pieces a frame', () => {
    const { a, b, heard, sent, frames } = pair();
    a.peerJoined();
    b.peerJoined();
    const said = sound(2 * WORLD_VOICE_PART_BYTES + 500);
    expect(a.share('p1', said)).toBe(true);
    frames(1);
    expect(heard[1]).toEqual([]);
    frames(1);
    expect(heard[1]).toHaveLength(1);
    expect(heard[1][0].actor).toBe('p1');
    expect(heard[1][0].bytes).toEqual(said);
    expect(sent[0].filter((m) => m.type === 'world_voice').map((m) => (m.type === 'world_voice' ? [m.part, m.parts] : 0))).toEqual([[0, 3], [1, 3], [2, 3]]);
    // Nothing comes back to the one who said it.
    expect(heard[0]).toEqual([]);
  });

  it('carries how loud the agent set its own voice, and only where that is not as made', () => {
    const sent: unknown[] = [];
    const heard: number[] = [];
    const friend = new VoiceShare({ send: () => undefined, hears: () => true, play: (_actor, _bytes, volume) => heard.push(volume), hushed: () => undefined });
    const mine: VoiceShare = new VoiceShare({ send: (m) => (sent.push(m), void friend.handleMessage(JSON.parse(JSON.stringify(m)))), hears: () => true, play: () => undefined, hushed: () => undefined });
    mine.peerJoined();
    mine.handleMessage({ type: 'world_voice_hears', on: true });
    for (const volume of [0.5, 1]) {
      mine.share('c1', sound(10), volume);
      mine.update();
    }
    expect(heard).toEqual([0.5, 1]);
    expect(sent.at(-1)).not.toHaveProperty('volume');
  });

  it('is not sent to a friend who does not listen, nor before they said hello, nor when it is too much', () => {
    const { a, b, heard, sent, listening, frames } = pair([true, false]);
    expect(a.share('p1', sound(100))).toBe(false);
    a.peerJoined();
    b.peerJoined();
    expect(a.friendListens).toBe(false);
    expect(a.share('p1', sound(100))).toBe(false);
    frames(3);
    expect(sent[0].some((m) => m.type === 'world_voice')).toBe(false);
    // The friend turns voices on, and says so.
    listening[1] = true;
    b.hearsChanged();
    expect(a.friendListens).toBe(true);
    expect(a.share('p1', sound(WORLD_VOICE_MAX_BYTES + 1))).toBe(false);
    expect(a.share('p1', new Uint8Array(0))).toBe(false);
    expect(a.share('p1', sound(100))).toBe(true);
    frames(1);
    expect(heard[1]).toHaveLength(1);
    // And off again, in the middle of one: the rest is not sent, and nothing is played.
    a.share('p1', sound(5 * WORLD_VOICE_PART_BYTES));
    frames(1);
    listening[1] = false;
    b.hearsChanged();
    frames(10);
    expect(sent[0].filter((m) => m.type === 'world_voice')).toHaveLength(3);
    expect(heard[1]).toHaveLength(1);
  });

  it('hands over no more while much waits to leave, so that other words are not held up', () => {
    let queued = 0;
    const sent: WorldVoiceMessage[] = [];
    const mine = new VoiceShare({ send: (m) => sent.push(m), hears: () => true, play: () => undefined, hushed: () => undefined, queued: () => queued });
    mine.peerJoined();
    mine.handleMessage({ type: 'world_voice_hears', on: true });
    mine.share('p1', sound(5 * WORLD_VOICE_PART_BYTES));
    const parts = () => sent.filter((m) => m.type === 'world_voice').length;
    mine.update();
    expect(parts()).toBe(2);
    queued = VOICE_QUEUE_BYTES + 1;
    mine.update();
    expect(parts()).toBe(2);
    queued = 0;
    mine.update();
    expect(parts()).toBe(4);
  });

  it('plays nothing of a voice with a piece missing, out of order, or that stopped coming', () => {
    const { a, b, heard, frames, losing } = pair();
    a.peerJoined();
    b.peerJoined();
    losing((m) => m.type === 'world_voice' && m.part === 1);
    a.share('p1', sound(3 * WORLD_VOICE_PART_BYTES));
    frames(4);
    expect(heard[1]).toEqual([]);
    losing(null);
    // The next one is not spoilt by it.
    a.share('p1', sound(700));
    frames(1);
    expect(heard[1]).toHaveLength(1);
    // One that stops half way is forgotten, and its late end is not taken for a whole voice.
    losing((m) => m.type === 'world_voice' && m.part >= 1);
    a.share('p2', sound(2 * WORLD_VOICE_PART_BYTES));
    frames(3);
    losing(null);
    frames(1, VOICE_PART_TIMEOUT_MS + 1);
    b.handleMessage({ type: 'world_voice', actor: 'p2', say: 3, part: 1, parts: 2, data: 'AAAA' });
    expect(heard[1]).toHaveLength(1);
    // Nonsense is dealt with, and plays nothing.
    for (const bad of [{ type: 'world_voice', actor: 'p1', say: 9, part: 0, parts: 1, data: '%%%' }, { type: 'world_voice', actor: 'p1', say: 9, part: 2, parts: 1, data: 'AAAA' }, { type: 'world_voice_hears', on: 'yes' }]) {
      expect(b.handleMessage(bad)).toBe(true);
    }
    expect(b.handleMessage({ type: 'world_talk', on: true })).toBe(false);
    expect(heard[1]).toHaveLength(1);
  });

  it('gives up what is on its way of a slapped puppet’s voice, and tells the friend whose it is', () => {
    const { a, b, heard, slapped, frames } = pair();
    a.peerJoined();
    b.peerJoined();
    a.share('p1', sound(50_000));
    frames(1);
    a.hush('p1', true);
    frames(20);
    expect(heard[1]).toEqual([]);
    expect(slapped[1]).toEqual([['p1', false]]);
    b.hush('p1', false);
    expect(slapped[0]).toEqual([['p1', true]]);
  });

  it('says again whether its player listens, every few seconds, so that a page that forgot learns it', () => {
    let now = 0;
    const sent: WorldVoiceMessage[] = [];
    const heard: string[] = [];
    // The friend's page, which has been there all along and said so long ago.
    const friend: VoiceShare = new VoiceShare({ send: (m) => void fresh.handleMessage(JSON.parse(JSON.stringify(m))), hears: () => true, play: (actor) => heard.push(actor), hushed: () => undefined, now: () => now });
    // This page was just replaced by a new build on the same connection: nobody says hello again.
    const fresh: VoiceShare = new VoiceShare({ send: (m) => (sent.push(m), void friend.handleMessage(JSON.parse(JSON.stringify(m)))), hears: () => true, play: () => undefined, hushed: () => undefined, now: () => now });
    friend.peerJoined();
    // That went to the build before; this one has not heard it.
    fresh.peerClosed();
    fresh.peerJoined();
    expect(fresh.friendListens).toBe(false);
    expect(fresh.share('p1', sound(100))).toBe(false);
    now += VOICE_HEARS_REPEAT_MS - 1;
    friend.update();
    expect(fresh.friendListens).toBe(false);
    now += 1;
    friend.update();
    expect(fresh.friendListens).toBe(true);
    expect(fresh.share('p1', sound(100))).toBe(true);
    fresh.update();
    expect(heard).toEqual(['p1']);
    // Not more often than that, and not at all without a friend.
    const told = (): number => sent.filter((m) => m.type === 'world_voice_hears').length;
    const before = told();
    for (let i = 0; i < 10; i++) fresh.update();
    expect(told()).toBe(before);
    now += VOICE_HEARS_REPEAT_MS;
    fresh.update();
    fresh.update();
    expect(told()).toBe(before + 1);
    fresh.peerClosed();
    now += 3 * VOICE_HEARS_REPEAT_MS;
    fresh.update();
    expect(told()).toBe(before + 1);
  });

  it('forgets everything when the friend leaves, and sends only a few that wait', () => {
    const { a, b, heard, sent, frames } = pair();
    a.peerJoined();
    b.peerJoined();
    for (let i = 0; i < VOICE_SEND_WAITING + 4; i++) a.share(`p${i}`, sound(100 + i));
    frames(40);
    // The first, and the last that may wait: those in between gave way.
    expect(heard[1].map((h) => h.actor)).toEqual(['p0', ...Array.from({ length: VOICE_SEND_WAITING }, (_, i) => `p${i + 4}`)]);
    a.share('p1', sound(4 * WORLD_VOICE_PART_BYTES));
    frames(1);
    a.peerClosed();
    b.peerClosed();
    const before = sent[0].length;
    frames(5);
    expect(sent[0]).toHaveLength(before);
    expect(a.share('p1', sound(100))).toBe(false);
  });
});
