import { describe, expect, it } from 'vitest';
import { AgentTraces, readTrace, TRACE_MAX_ENTRIES, TRACE_MAX_TEXT } from './agentTrace.ts';

describe('agent traces', () => {
  it('leaves out what is not an entry', () => {
    expect(readTrace([null, { seq: 1, kind: 'thought', text: 'a\u0007b' }, { seq: 2, kind: 'secret', text: 'x' }, { seq: 'x', kind: 'note', text: 'x' }])).toEqual([
      { seq: 1, at_ms: 0, kind: 'thought', text: 'a b' },
    ]);
    expect(readTrace('nothing')).toEqual([]);
  });

  it('goes on from an entry, or takes its place, and starts over on reset', () => {
    const traces = new AgentTraces();
    traces.apply('c1', [{ seq: 1, at_ms: 5, kind: 'thought', text: 'Let me ' }]);
    traces.apply('c1', [{ seq: 1, at_ms: 9, kind: 'thought', text: 'look.', append: true }, { seq: 2, at_ms: 10, kind: 'tool', text: 'Read' }]);
    traces.apply('c1', [{ seq: 2, at_ms: 12, kind: 'tool', text: 'Read · completed' }]);
    expect(traces.get('c1')).toEqual([
      { seq: 1, at_ms: 5, kind: 'thought', text: 'Let me look.' },
      { seq: 2, at_ms: 10, kind: 'tool', text: 'Read · completed' },
    ]);
    traces.apply('c1', [{ seq: 7, at_ms: 1, kind: 'note', text: 'new' }], true);
    expect(traces.get('c1')).toHaveLength(1);
    expect(traces.get('c2')).toEqual([]);
  });

  it('joins thoughts it is told of in pieces, and keeps only so much', () => {
    const traces = new AgentTraces();
    traces.add('a1', 'thought', 'one ', 1);
    traces.add('a1', 'thought', 'two', 2);
    expect(traces.get('a1')).toMatchObject([{ kind: 'thought', text: 'one two' }]);
    traces.add('a1', 'thought', 'x'.repeat(2 * TRACE_MAX_TEXT), 3);
    expect(traces.get('a1')[0].text).toHaveLength(TRACE_MAX_TEXT);
    for (let i = 0; i < TRACE_MAX_ENTRIES + 5; i++) traces.add('a1', 'note', `n${i}`, i);
    expect(traces.get('a1')).toHaveLength(TRACE_MAX_ENTRIES);
  });
});
