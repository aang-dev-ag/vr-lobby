import { describe, expect, it } from 'vitest';
import { CHAT_WINDOW_MAX_CHARS, CHAT_WINDOW_MAX_LINES, CHAT_WINDOW_MAX_TEXT, isControlMessage, type ControlMessage, type ControlOf } from '../../protocol/controlMessages.ts';
import type { ChatMessage } from '../agentChat.ts';
import { ChatShareSender, MAX_KEPT_LINES, mergeLines, sharedLines, type SharedWindow } from './chatShare.ts';

const agent = { id: 'acp', name: 'Claude Code' };
let serial = 0;
const said = (text: string, more: Partial<ChatMessage> = {}): ChatMessage => ({ id: ++serial, at_ms: 0, from: 'player', text, ...more });
const answer = (text: string): ChatMessage => ({ id: ++serial, at_ms: 0, from: 'agent', text, agent });

describe('a conversation window shown to the other player', () => {
  it('is told in names they can read, without what was the owner\'s business', () => {
    const chat = [
      said('make a ball', { taken_by: agent }),
      said('from friend', { speaker: 'Bob', speaker_side: 'friend' }),
      answer('Done.'),
      said('auto mode on', { host: 'permissions: auto mode asked for' }),
      said('lost', { undelivered: true }),
    ];
    expect(sharedLines(chat, 'Abe')).toEqual([
      { agent: false, who: 'Abe', text: 'make a ball', id: chat[0].id, at_ms: 0, speaker: 'owner' },
      { agent: false, who: 'Bob', text: 'from friend', id: chat[1].id, at_ms: 0, speaker: 'friend' },
      { agent: true, who: 'Claude Code', text: 'Done.', id: chat[2].id, at_ms: 0, speaker: 'agent' },
    ]);
    expect(sharedLines([said('hi')], '')[0].who).toBe('Player');
  });

  it('fits into one message: the latest lines, long ones cut', () => {
    const many = Array.from({ length: CHAT_WINDOW_MAX_LINES + 5 }, (_, i) => said(`line ${i}`));
    const lines = sharedLines(many, 'A');
    expect(lines).toHaveLength(CHAT_WINDOW_MAX_LINES);
    expect(lines.at(-1)!.text).toBe(`line ${CHAT_WINDOW_MAX_LINES + 4}`);
    const long = sharedLines(Array.from({ length: 10 }, () => said('x'.repeat(CHAT_WINDOW_MAX_TEXT + 50))), 'A');
    expect(long.every((l) => l.text.length === CHAT_WINDOW_MAX_TEXT)).toBe(true);
    expect(long.reduce((n, l) => n + l.text.length, 0)).toBeLessThanOrEqual(CHAT_WINDOW_MAX_CHARS);
    expect(isControlMessage({ type: 'chat_window', peer_id: 0, key: 'c1', open: true, title: 't', pos: [0, 1, 2], yaw: 0, lines: long })).toBe(true);
  });

  it('is sent once in full, then its place as it moves, its lines when they change, and its going', () => {
    const sender = new ChatShareSender();
    const sent: ControlMessage[] = [];
    const send = (m: ControlMessage): void => {
      expect(isControlMessage(m)).toBe(true);
      sent.push(m);
    };
    const chat = [said('hello')];
    const w: SharedWindow = { key: 'c2', title: 'Red ball', pos: [0, 1.4, -1], yaw: 0, chat, size: [27, 14], up: 0, topId: chat[0].id };
    sender.tick(0, [], 0, 'Abe', send);
    expect(sent).toEqual([]);
    sender.tick(0, [w], 0, 'Abe', send);
    expect(sent).toEqual([{
      type: 'chat_window',
      peer_id: 0,
      key: 'c2',
      open: true,
      title: 'Red ball',
      pos: [0, 1.4, -1],
      yaw: 0,
      size: [27, 14],
      shared_scroll: false,
      lines: [{ agent: false, who: 'Abe', text: 'hello', id: chat[0].id, at_ms: 0, speaker: 'owner' }],
    }]);
    // Nothing new, nothing sent; moved, but not more often than ten times a second, and without its lines.
    sender.tick(16, [w], 0, 'Abe', send);
    sender.tick(32, [{ ...w, pos: [0.5, 1.4, -1] }], 0, 'Abe', send);
    expect(sent).toHaveLength(1);
    sender.tick(120, [{ ...w, pos: [0.5, 1.4, -1], yaw: 0.3 }], 0, 'Abe', send);
    expect(sent[1]).toEqual({ type: 'chat_window', peer_id: 0, key: 'c2', open: true, title: 'Red ball', pos: [0.5, 1.4, -1], yaw: 0.3, size: [27, 14], shared_scroll: false });
    // Made larger, and scrolled while sharedScroll is off: size sent, `up` omitted.
    sender.tick(121, [{ ...w, pos: [0.5, 1.4, -1], yaw: 0.3, size: [40, 20], up: 3.456 }], 0, 'Abe', send);
    expect(sent).toHaveLength(2);
    sender.tick(230, [{ ...w, pos: [0.5, 1.4, -1], yaw: 0.3, size: [40, 20], up: 3.456 }], 0, 'Abe', send);
    const resized = sent.pop();
    expect(resized).toMatchObject({ size: [40, 20], shared_scroll: false });
    expect(resized && 'up' in resized).toBe(false);
    expect(sent).toHaveLength(2);
    // Turning sharedScroll on sends `shared_scroll: true` and `up`.
    sender.tick(340, [{ ...w, pos: [0.5, 1.4, -1], yaw: 0.3, size: [40, 20], up: 3.456, sharedScroll: true }], 0, 'Abe', send);
    expect(sent.pop()).toMatchObject({ size: [40, 20], shared_scroll: true, up: 3.46 });
    // Something was said: at once, with the lines.
    sender.tick(350, [{ ...w, pos: [0.5, 1.4, -1], yaw: 0.3, chat: [...chat, answer('Hi.')] }], 0, 'Abe', send);
    expect(sent[2]).toMatchObject({ lines: [{ who: 'Abe' }, { who: 'Claude Code', text: 'Hi.' }] });
    // No longer shared, or put away.
    sender.tick(360, [], 0, 'Abe', send);
    expect(sent[3]).toEqual({ type: 'chat_window', peer_id: 0, key: 'c2', open: false });
    // To a player who is new everything is told again.
    sender.tick(370, [w], 0, 'Abe', send);
    sender.reset();
    sender.tick(380, [w], 0, 'Abe', send);
    expect(sent.slice(4).map((m) => 'lines' in m && m.lines !== undefined)).toEqual([true, true]);
  });

  it('gets its older lines as it is scrolled towards them, and the reader puts them in order', () => {
    const sender = new ChatShareSender();
    const sent: Array<Extract<ControlOf<'chat_window'>, { open: true }>> = [];
    const send = (m: ControlMessage): void => {
      expect(isControlMessage(m)).toBe(true);
      if (m.type === 'chat_window' && m.open) sent.push(m);
    };
    const chat = Array.from({ length: 130 }, (_, i) => said(`line ${i}`));
    const at = (i: number, sharedScroll = true): SharedWindow => ({ key: 'c1', title: 'Long', pos: [0, 1, 0], yaw: 0, chat, size: [27, 14], up: 0, topId: chat[i].id, sharedScroll });
    let had: ReturnType<typeof sharedLines> = [];
    const read = (): void => {
      for (const m of sent.splice(0)) if (m.lines) had = mergeLines(had, m.lines, m.older === true);
    };
    sender.tick(0, [at(125)], 0, 'A', send);
    expect(sent[0].older).toBeUndefined();
    read();
    expect(had.map((l) => l.text)).toEqual(chat.slice(-CHAT_WINDOW_MAX_LINES).map((m) => m.text));
    // With sharedScroll off, scrolling the owner's window does not push older lines on its own.
    sender.tick(150, [at(105, false)], 0, 'A', send);
    sent.length = 0;
    // With sharedScroll on, nearer than 20 lines to the oldest they have, the 40 before it follow.
    sender.tick(200, [at(115)], 0, 'A', send);
    expect(sent.filter((m) => m.older)).toEqual([]);
    sent.length = 0;
    sender.tick(400, [at(105)], 0, 'A', send);
    expect(sent).toHaveLength(1);
    expect(sent[0].older).toBe(true);
    expect(sent[0].lines!.map((l) => l.text)).toEqual(chat.slice(50, 90).map((m) => m.text));
    read();
    // Explicit independent-scroll fetch serves lines strictly older than `beforeId`.
    sender.sendOlder(at(125, false), had[0].id!, 0, 'A', send);
    expect(sent).toHaveLength(1);
    expect(sent[0].older).toBe(true);
    expect(sent[0].lines!.map((l) => l.text)).toEqual(chat.slice(10, 50).map((m) => m.text));
    read();
    sender.sendOlder(at(125, false), had[0].id!, 0, 'A', send);
    expect(sent).toHaveLength(1);
    expect(sent[0].lines!.map((l) => l.text)).toEqual(chat.slice(0, 10).map((m) => m.text));
    read();
    expect(had.map((l) => l.text)).toEqual(chat.map((m) => m.text));
    // Something new is said: the newest again, and what the reader had from further back stays.
    const more = [...chat, answer('newest')];
    sender.tick(1200, [{ ...at(0), chat: more }], 0, 'A', send);
    expect(sent[0].older).toBeUndefined();
    read();
    expect(had).toHaveLength(131);
    expect(had.at(-1)!.text).toBe('newest');
    sender.tick(1400, [{ ...at(0), chat: more }], 0, 'A', send);
    expect(sent).toEqual([]);
  });

  it('keeps a reader\'s lines in order and within bounds', () => {
    const l = (id: number): { agent: boolean; who: string; text: string; id: number } => ({ agent: false, who: 'A', text: String(id), id });
    expect(mergeLines([l(5), l(6)], [l(3), l(4), l(5)], true).map((x) => x.id)).toEqual([3, 4, 5, 6]);
    // The newest replace what there was from there on: a conversation that began anew has lower numbers.
    expect(mergeLines([l(50), l(60)], [l(1), l(2)], false).map((x) => x.id)).toEqual([1, 2]);
    expect(mergeLines([l(1), l(2), l(3)], [l(3), l(4)], false).map((x) => x.id)).toEqual([1, 2, 3, 4]);
    expect(mergeLines([l(1)], [], false)).toEqual([]);
    // From a page that sends no numbers the newest are all there is.
    const plain = [{ agent: true, who: 'B', text: 'x' }];
    expect(mergeLines([l(1)], plain, false)).toEqual(plain);
    expect(mergeLines(plain, [l(1)], true)).toEqual(plain);
    const many = Array.from({ length: MAX_KEPT_LINES + 30 }, (_, i) => l(i));
    const kept = mergeLines(many.slice(30), many.slice(0, 30), true);
    expect(kept).toHaveLength(MAX_KEPT_LINES);
    expect(kept[0].id).toBe(30);
  });

  it('is refused when it is not as agreed', () => {
    const ok = { type: 'chat_window', peer_id: 1, key: '', open: true, title: 'All', pos: [0, 0, 0], yaw: 1 };
    expect(isControlMessage(ok)).toBe(true);
    expect(isControlMessage({ type: 'chat_window', peer_id: 1, key: 'c1', open: false })).toBe(true);
    for (const bad of [
      { ...ok, key: 'x1' }, { ...ok, pos: [0, 0] }, { ...ok, pos: [0, Infinity, 0] }, { ...ok, yaw: 'left' }, { ...ok, title: 'x'.repeat(81) }, { ...ok, peer_id: 999 },
      { ...ok, lines: [{ agent: true, who: 'A' }] }, { ...ok, size: [10, 14] }, { ...ok, size: [27.5, 14] }, { ...ok, size: [27] }, { ...ok, up: -1 }, { ...ok, up: NaN }, { ...ok, older: 'yes' }, { ...ok, lines: [{ agent: true, who: 'A', text: 'x', id: 1.5 }] }, { ...ok, lines: Array.from({ length: CHAT_WINDOW_MAX_LINES + 1 }, () => ({ agent: true, who: 'A', text: '' })) },
      { ...ok, lines: [{ agent: true, who: 'A', text: 'x'.repeat(CHAT_WINDOW_MAX_TEXT + 1) }] },
    ]) expect(isControlMessage(bad)).toBe(false);
    expect(isControlMessage({ ...ok, size: [48, 30], up: 12.5 })).toBe(true);
    // Scrolling another player's window.
    const scroll = { type: 'chat_scroll', peer_id: 1, owner: 0, key: 'c2', up: 4 };
    expect(isControlMessage(scroll)).toBe(true);
    for (const bad of [{ ...scroll, owner: -1 }, { ...scroll, key: 'nope' }, { ...scroll, up: -2 }, { ...scroll, up: '4' }]) expect(isControlMessage(bad)).toBe(false);
  });
});
