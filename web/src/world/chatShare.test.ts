import { describe, expect, it } from 'vitest';
import { CHAT_WINDOW_MAX_CHARS, CHAT_WINDOW_MAX_LINES, CHAT_WINDOW_MAX_TEXT, isControlMessage, type ControlMessage } from '../protocol/packets.ts';
import type { ChatMessage } from './agentChat.ts';
import { ChatShareSender, sharedLines, type SharedWindow } from './chatShare.ts';

const agent = { id: 'acp', name: 'Claude Code' };
let serial = 0;
const said = (text: string, more: Partial<ChatMessage> = {}): ChatMessage => ({ id: ++serial, at_ms: 0, from: 'player', text, ...more });
const answer = (text: string): ChatMessage => ({ id: ++serial, at_ms: 0, from: 'agent', text, agent });

describe('a conversation window shown to the other player', () => {
  it('is told in names they can read, without what was the owner\'s business', () => {
    const chat = [said('make a ball', { taken_by: agent }), answer('Done.'), said('auto approve on', { host: 'auto-approve is on' }), said('lost', { undelivered: true })];
    expect(sharedLines(chat, 'Abe')).toEqual([
      { agent: false, who: 'Abe', text: 'make a ball' },
      { agent: true, who: 'Claude Code', text: 'Done.' },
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
    const w: SharedWindow = { key: 'c2', title: 'Red ball', pos: [0, 1.4, -1], yaw: 0, chat, size: [27, 14], up: 0 };
    sender.tick(0, [], 0, 'Abe', send);
    expect(sent).toEqual([]);
    sender.tick(0, [w], 0, 'Abe', send);
    expect(sent).toEqual([{ type: 'chat_window', peer_id: 0, key: 'c2', open: true, title: 'Red ball', pos: [0, 1.4, -1], yaw: 0, size: [27, 14], up: 0, lines: [{ agent: false, who: 'Abe', text: 'hello' }] }]);
    // Nothing new, nothing sent; moved, but not more often than ten times a second, and without its lines.
    sender.tick(16, [w], 0, 'Abe', send);
    sender.tick(32, [{ ...w, pos: [0.5, 1.4, -1] }], 0, 'Abe', send);
    expect(sent).toHaveLength(1);
    sender.tick(120, [{ ...w, pos: [0.5, 1.4, -1], yaw: 0.3 }], 0, 'Abe', send);
    expect(sent[1]).toEqual({ type: 'chat_window', peer_id: 0, key: 'c2', open: true, title: 'Red ball', pos: [0.5, 1.4, -1], yaw: 0.3, size: [27, 14], up: 0 });
    // Made larger, and scrolled: told like a move, without the lines.
    sender.tick(121, [{ ...w, pos: [0.5, 1.4, -1], yaw: 0.3, size: [40, 20], up: 3.456 }], 0, 'Abe', send);
    expect(sent).toHaveLength(2);
    sender.tick(230, [{ ...w, pos: [0.5, 1.4, -1], yaw: 0.3, size: [40, 20], up: 3.456 }], 0, 'Abe', send);
    expect(sent.pop()).toMatchObject({ size: [40, 20], up: 3.46 });
    expect(sent).toHaveLength(2);
    // Something was said: at once, with the lines.
    sender.tick(130, [{ ...w, pos: [0.5, 1.4, -1], yaw: 0.3, chat: [...chat, answer('Hi.')] }], 0, 'Abe', send);
    expect(sent[2]).toMatchObject({ lines: [{ who: 'Abe' }, { who: 'Claude Code', text: 'Hi.' }] });
    // No longer shared, or put away.
    sender.tick(140, [], 0, 'Abe', send);
    expect(sent[3]).toEqual({ type: 'chat_window', peer_id: 0, key: 'c2', open: false });
    // To a player who is new everything is told again.
    sender.tick(150, [w], 0, 'Abe', send);
    sender.reset();
    sender.tick(160, [w], 0, 'Abe', send);
    expect(sent.slice(4).map((m) => 'lines' in m && m.lines !== undefined)).toEqual([true, true]);
  });

  it('is refused when it is not as agreed', () => {
    const ok = { type: 'chat_window', peer_id: 1, key: '', open: true, title: 'All', pos: [0, 0, 0], yaw: 1 };
    expect(isControlMessage(ok)).toBe(true);
    expect(isControlMessage({ type: 'chat_window', peer_id: 1, key: 'c1', open: false })).toBe(true);
    for (const bad of [
      { ...ok, key: 'x1' }, { ...ok, pos: [0, 0] }, { ...ok, pos: [0, Infinity, 0] }, { ...ok, yaw: 'left' }, { ...ok, title: 'x'.repeat(81) }, { ...ok, peer_id: 999 },
      { ...ok, lines: [{ agent: true, who: 'A' }] }, { ...ok, size: [10, 14] }, { ...ok, size: [27.5, 14] }, { ...ok, size: [27] }, { ...ok, up: -1 }, { ...ok, up: NaN }, { ...ok, lines: Array.from({ length: CHAT_WINDOW_MAX_LINES + 1 }, () => ({ agent: true, who: 'A', text: '' })) },
      { ...ok, lines: [{ agent: true, who: 'A', text: 'x'.repeat(CHAT_WINDOW_MAX_TEXT + 1) }] },
    ]) expect(isControlMessage(bad)).toBe(false);
    expect(isControlMessage({ ...ok, size: [48, 30], up: 12.5 })).toBe(true);
    // Scrolling another player's window.
    const scroll = { type: 'chat_scroll', peer_id: 1, owner: 0, key: 'c2', up: 4 };
    expect(isControlMessage(scroll)).toBe(true);
    for (const bad of [{ ...scroll, owner: -1 }, { ...scroll, key: 'nope' }, { ...scroll, up: -2 }, { ...scroll, up: '4' }]) expect(isControlMessage(bad)).toBe(false);
  });
});
