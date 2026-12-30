import { describe, expect, it } from 'vitest';
import { CONNECTION_EVENT_MAX_CHARS, CONNECTION_LOG_MAX, ConnectionLog, ago } from './connectionLog.ts';

function store(initial: string | null = null) {
  let value = initial;
  return { read: () => value, write: (v: string) => (value = v), get value() { return value; } };
}

describe('ConnectionLog', () => {
  it('keeps what happened, in order, across a reload', () => {
    const s = store();
    let now = 1000;
    const log = new ConnectionLog(s, () => now);
    log.add('lobby opened');
    now = 2000;
    log.add('caller #1 let in');
    const again = new ConnectionLog(s, () => now);
    expect(again.events).toEqual([{ at: 1000, what: 'lobby opened' }, { at: 2000, what: 'caller #1 let in' }]);
  });

  it('keeps only the newest, and cuts a long entry', () => {
    const s = store();
    const log = new ConnectionLog(s, () => 0);
    for (let i = 0; i < CONNECTION_LOG_MAX + 25; i++) log.add(`event ${i}`);
    log.add('x'.repeat(CONNECTION_EVENT_MAX_CHARS * 2));
    expect(log.events).toHaveLength(CONNECTION_LOG_MAX);
    expect(log.events[0]!.what).toBe('event 26');
    expect(log.events.at(-1)!.what).toHaveLength(CONNECTION_EVENT_MAX_CHARS);
    expect(new ConnectionLog(s).events).toHaveLength(CONNECTION_LOG_MAX);
  });

  it('starts empty from storage that holds something else', () => {
    expect(new ConnectionLog(store('{"not":"a list"}')).events).toEqual([]);
    expect(new ConnectionLog(store('nonsense')).events).toEqual([]);
    expect(new ConnectionLog(store('[{"at":"then","what":1},{"at":5,"what":"kept"}]')).events).toEqual([{ at: 5, what: 'kept' }]);
  });

  it('goes on without storage that takes nothing', () => {
    const log = new ConnectionLog({ read: () => null, write: () => { throw new Error('full'); } }, () => 0);
    log.add('still here');
    expect(log.events).toHaveLength(1);
  });

  it('says the newest first, with how long ago', () => {
    let now = 0;
    const log = new ConnectionLog(store(), () => now);
    log.add('first');
    now = 5000;
    log.add('second');
    now = 65_000;
    expect(log.recent(5)).toEqual(['60 s ago: second', '65 s ago: first']);
    expect(log.recent(1)).toEqual(['60 s ago: second']);
    expect(log.text(['Now: together']).split('\n').slice(0, 2)).toEqual(['Now: together', '']);
    expect(log.text().split('\n')).toHaveLength(2);
  });
});

describe('ago', () => {
  it('rounds to what is worth saying', () => {
    expect(ago(400)).toBe('0 s');
    expect(ago(119_000)).toBe('119 s');
    expect(ago(600_000)).toBe('10 min');
    expect(ago(3 * 3600_000)).toBe('3 h');
  });
});
