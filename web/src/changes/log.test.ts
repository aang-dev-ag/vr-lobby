import { describe, expect, it } from 'vitest';
import { parseChanges, unseenChanges } from './log.ts';

const record = (...fields: string[]) => `${fields.join('\0')}\x1e\n`;

describe('the list of changes', () => {
  const changes = parseChanges(
    record('c3', '2026-12-29T01:00:00Z', 'agent', 'web: a board of changes', 'Turn your wrist.', 'Sam') +
      record('c2', '2026-12-28T01:00:00Z', 'agent', 'Dictate into text fields [skip ci]', '', '') +
      record('c1', '2026-12-27T01:00:00Z', 'agent', 'bridge: say less', '', ''),
  );

  it('reads commits, with what to try and the player where they say', () => {
    expect(changes[0]).toEqual({ id: 'c3', at: '2026-12-29T01:00:00Z', who: 'Sam', title: 'A board of changes', tryIt: 'Turn your wrist.' });
    expect(changes[1]).toMatchObject({ who: 'agent', title: 'Dictate into text fields', tryIt: '' });
    expect(changes).toHaveLength(3);
    expect(parseChanges('')).toEqual([]);
  });

  it('tells which ones are new to this player', () => {
    expect(unseenChanges(changes, null)).toEqual([]);
    expect(unseenChanges(changes, 'c3')).toEqual([]);
    expect(unseenChanges(changes, 'c1').map((c) => c.id)).toEqual(['c3', 'c2']);
    expect(unseenChanges(changes, 'gone')).toHaveLength(3);
  });
});
