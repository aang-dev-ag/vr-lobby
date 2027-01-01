import { describe, expect, it } from 'vitest';
import type { SignalingMessage } from '../protocol/signalingMessages.ts';
import { LINK_QUIET_MS, NEWCOMER_MAX_QUEUED, NewcomerGate, linkAlive, type CallerEvent } from './newcomer.ts';

const hello = (name: string): SignalingMessage => ({ type: 'hello', version: 2, peer_id: 1, display_name: name, platform: 'web' });

function room() {
  const link = { alive: false };
  const accepted: Array<{ conn: string; queued: SignalingMessage[] }> = [];
  const dropped: string[] = [];
  const callers: Array<[CallerEvent, number]> = [];
  let tick: (() => void) | null = null;
  const gate = new NewcomerGate<string>({
    alive: () => link.alive,
    accept: (conn, queued) => accepted.push({ conn, queued }),
    drop: (conn) => dropped.push(conn),
    onCaller: (event, caller) => callers.push([event, caller]),
    setInterval: (run) => (tick = run),
    clearInterval: () => (tick = null),
  });
  return { link, accepted, dropped, callers, gate, tick: () => tick?.(), polling: () => tick !== null };
}

describe('linkAlive', () => {
  it('needs the connection up and something heard lately', () => {
    expect(linkAlive({ linked: true, lastHeardMs: 1000 }, 1000 + LINK_QUIET_MS - 1)).toBe(true);
    expect(linkAlive({ linked: true, lastHeardMs: 1000 }, 1000 + LINK_QUIET_MS)).toBe(false);
    expect(linkAlive({ linked: false, lastHeardMs: 1000 }, 1001)).toBe(false);
  });
});

describe('NewcomerGate', () => {
  it('lets the first one in at once', () => {
    const r = room();
    expect(r.gate.arrive('friend')).toBe(true);
    expect(r.accepted).toEqual([{ conn: 'friend', queued: [] }]);
    expect(r.callers).toEqual([['accepted', 1]]);
    expect(r.gate.friend).toBe('friend');
  });

  it('keeps a friend whose connection is alive, and holds whoever dials meanwhile', () => {
    const r = room();
    r.gate.arrive('friend');
    r.link.alive = true;
    expect(r.gate.arrive('stranger')).toBe(false);
    expect(r.gate.friend).toBe('friend');
    expect(r.accepted).toHaveLength(1);
    expect(r.dropped).toEqual([]);
    expect(r.callers.at(-1)).toEqual(['held', 2]);
    // However long they wait: the friend's place is theirs while they are there.
    for (let i = 0; i < 100; i++) r.tick();
    expect(r.gate.friend).toBe('friend');
    expect(r.gate.message('friend', hello('friend'))).toBe(true);
    expect(r.gate.message('stranger', hello('stranger'))).toBe(false);
  });

  it('replaces a connection that is not alive at once', () => {
    const r = room();
    r.gate.arrive('old page');
    r.link.alive = false;
    expect(r.gate.arrive('new page')).toBe(true);
    expect(r.gate.friend).toBe('new page');
    expect(r.dropped).toEqual(['old page']);
    expect(r.callers.at(-1)).toEqual(['replaced', 2]);
  });

  it('lets the one who waits in when the connection goes quiet, with what they said', () => {
    const r = room();
    r.gate.arrive('old page');
    r.link.alive = true;
    r.gate.arrive('new page');
    r.gate.message('new page', hello('friend'));
    expect(r.polling()).toBe(true);
    r.tick();
    expect(r.gate.friend).toBe('old page');
    // The old page crashed: nothing comes from it any more.
    r.link.alive = false;
    r.tick();
    expect(r.gate.friend).toBe('new page');
    expect(r.accepted.at(-1)).toEqual({ conn: 'new page', queued: [hello('friend')] });
    expect(r.dropped).toEqual(['old page']);
    expect(r.callers.slice(-2)).toEqual([['held', 2], ['promoted', 2]]);
    expect(r.polling()).toBe(false);
    expect(r.gate.waiting).toBe(false);
  });

  it('lets the one who waits in the moment the friend’s connection ends', () => {
    const r = room();
    r.gate.arrive('old page');
    r.link.alive = true;
    r.gate.arrive('new page');
    expect(r.gate.closed('old page')).toBe(true);
    expect(r.gate.friend).toBe('new page');
    expect(r.callers.at(-1)).toEqual(['promoted', 2]);
  });

  it('a friend who reloads is back at once: their old page closed its connection', () => {
    const r = room();
    r.gate.arrive('before reload');
    r.link.alive = true;
    // The page closes on its way out, and the channels with it.
    expect(r.gate.closed('before reload')).toBe(true);
    r.link.alive = false;
    expect(r.gate.friend).toBeNull();
    expect(r.gate.arrive('after reload')).toBe(true);
    expect(r.callers.at(-1)).toEqual(['accepted', 2]);
  });

  it('forgets one who waited and left', () => {
    const r = room();
    r.gate.arrive('friend');
    r.link.alive = true;
    r.gate.arrive('stranger');
    expect(r.gate.closed('stranger')).toBe(false);
    expect(r.callers.at(-1)).toEqual(['gone', 2]);
    expect(r.polling()).toBe(false);
    r.link.alive = false;
    r.gate.review();
    expect(r.gate.friend).toBe('friend');
  });

  it('holds only the newest of those who wait', () => {
    const r = room();
    r.gate.arrive('friend');
    r.link.alive = true;
    r.gate.arrive('second');
    r.gate.arrive('third');
    expect(r.dropped).toEqual(['second']);
    expect(r.callers.slice(-3)).toEqual([['held', 2], ['gone', 2], ['held', 3]]);
    r.link.alive = false;
    r.tick();
    expect(r.gate.friend).toBe('third');
  });

  it('keeps no more of what one who waits says than fits a join', () => {
    const r = room();
    r.gate.arrive('friend');
    r.link.alive = true;
    r.gate.arrive('talker');
    for (let i = 0; i < NEWCOMER_MAX_QUEUED + 10; i++) r.gate.message('talker', hello(`${i}`));
    r.link.alive = false;
    r.tick();
    expect(r.accepted.at(-1)!.queued).toHaveLength(NEWCOMER_MAX_QUEUED);
  });

  it('is told of the same connection twice without counting it twice', () => {
    const r = room();
    expect(r.gate.arrive('friend')).toBe(true);
    expect(r.gate.arrive('friend')).toBe(true);
    expect(r.callers).toEqual([['accepted', 1]]);
  });

  it('drops the one who waits when the lobby closes', () => {
    const r = room();
    r.gate.arrive('friend');
    r.link.alive = true;
    r.gate.arrive('stranger');
    r.gate.dispose();
    expect(r.dropped).toEqual(['stranger']);
    expect(r.polling()).toBe(false);
  });
});
