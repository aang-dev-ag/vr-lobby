import { describe, expect, it } from 'vitest';
import { CHAT_WINDOW_MAX_CHARS, CHAT_WINDOW_MAX_LINES, CHAT_WINDOW_MAX_TEXT, isControlMessage, type ControlOf } from '../../protocol/controlMessages.ts';
import type { TraceEntry } from '../agentTrace.ts';
import { ChatTraceSender } from './chatTraceShare.ts';

type Msg = ControlOf<'chat_trace'>;

describe('ChatTraceSender', () => {
  it('sends nothing when peer does not advertise chat_trace support', () => {
    const sender = new ChatTraceSender();
    const sent: Msg[] = [];
    const trace: TraceEntry[] = [{ seq: 1, at_ms: 10, kind: 'thought', text: 'thinking' }];
    sender.tick(0, [{ key: 'c1', trace }], 0, false, (m) => sent.push(m));
    expect(sent).toEqual([]);
  });

  it('chunks initial snapshot with reset on first packet and respects line/char bounds', () => {
    const sender = new ChatTraceSender();
    const sent: Msg[] = [];
    const send = (m: Msg): void => {
      expect(isControlMessage(m)).toBe(true);
      sent.push(m);
    };
    const trace: TraceEntry[] = Array.from({ length: CHAT_WINDOW_MAX_LINES + 5 }, (_, i) => ({
      seq: i + 1,
      at_ms: i,
      kind: 'tool',
      text: `step ${i}`,
    }));
    sender.tick(0, [{ key: 'c1', trace }], 0, true, send);
    expect(sent).toHaveLength(2);
    expect(sent[0]!.reset).toBe(true);
    expect(sent[0]!.pieces).toHaveLength(CHAT_WINDOW_MAX_LINES);
    expect(sent[1]!.reset).toBeUndefined();
    expect(sent[1]!.pieces).toHaveLength(5);
    expect(sent[1]!.pieces[4]!.seq).toBe(CHAT_WINDOW_MAX_LINES + 5);

    const longSender = new ChatTraceSender();
    const longSent: Msg[] = [];
    const big: TraceEntry[] = Array.from({ length: 10 }, (_, i) => ({
      seq: i + 1,
      at_ms: i,
      kind: 'thought',
      text: 'x'.repeat(CHAT_WINDOW_MAX_TEXT + 100),
    }));
    longSender.tick(0, [{ key: 'c1', trace: big }], 0, true, (m) => {
      expect(isControlMessage(m)).toBe(true);
      longSent.push(m);
    });
    for (const msg of longSent) {
      expect(msg.pieces.every((p) => p.text.length <= CHAT_WINDOW_MAX_TEXT)).toBe(true);
      expect(msg.pieces.reduce((n, p) => n + p.text.length, 0)).toBeLessThanOrEqual(CHAT_WINDOW_MAX_CHARS);
    }
  });

  it('coalesces deltas for 250 ms, appends growing thoughts, and replaces updated tool entries', () => {
    const sender = new ChatTraceSender();
    const sent: Msg[] = [];
    const send = (m: Msg): void => {
      expect(isControlMessage(m)).toBe(true);
      sent.push(m);
    };
    const start: TraceEntry[] = [
      { seq: 1, at_ms: 10, kind: 'thought', text: 'First ' },
      { seq: 2, at_ms: 20, kind: 'tool', text: 'Read file.ts' },
    ];
    sender.tick(0, [{ key: 'c1', trace: start }], 0, true, send);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.reset).toBe(true);

    // Within 250 ms window: coalesced, nothing sent.
    const growing: TraceEntry[] = [
      { seq: 1, at_ms: 10, kind: 'thought', text: 'First thought' },
      { seq: 2, at_ms: 20, kind: 'tool', text: 'Read file.ts (done)' },
    ];
    sender.tick(100, [{ key: 'c1', trace: growing }], 0, true, send);
    expect(sent).toHaveLength(1);

    // After 250 ms: thought sends delta with append: true, tool replaces in place.
    sender.tick(260, [{ key: 'c1', trace: growing }], 0, true, send);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.reset).toBeUndefined();
    expect(sent[1]!.pieces).toEqual([
      { seq: 1, at_ms: 10, kind: 'thought', text: 'thought', append: true },
      { seq: 2, at_ms: 20, kind: 'tool', text: 'Read file.ts (done)' },
    ]);

    // Empty initial trace emits a reset packet so friend clears stale entries.
    const emptySender = new ChatTraceSender();
    const emptySent: Msg[] = [];
    emptySender.tick(0, [{ key: 'c2', trace: [] }], 0, true, (m) => emptySent.push(m));
    expect(emptySent).toEqual([{ type: 'chat_trace', peer_id: 0, key: 'c2', reset: true, pieces: [] }]);
  });
});
