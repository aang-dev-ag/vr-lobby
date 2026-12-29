import { describe, expect, it } from 'vitest';
import { FRIEND_LOG_LIMIT, FriendLog } from './friendLog.ts';

function setup(stored = '') {
  const clock = { at: 1000 };
  const storage = { value: stored, read: () => storage.value, write: (v: string) => void (storage.value = v) };
  const open = (connected = false) => new FriendLog(storage, connected, () => clock.at);
  return { clock, storage, open };
}

const brief = (log: FriendLog) => log.events.map((e) => [e.kind, e.at]);

describe('friend log', () => {
  it('records a join and a leave, dated when the connection went quiet', () => {
    const { clock, open } = setup();
    const log = open();
    log.connected('Ada');
    clock.at = 2000;
    log.dropped();
    clock.at = 8000;
    log.left();
    log.left();
    expect(brief(log)).toEqual([['joined', 1000], ['left', 2000]]);
  });

  it('does not count a blip, and tells apart a connection this page ended', () => {
    const { clock, open } = setup();
    const log = open();
    log.connected('Ada');
    log.dropped();
    log.connected('Ada');
    clock.at = 3000;
    log.closed();
    expect(brief(log)).toEqual([['joined', 1000], ['closed', 3000]]);
  });

  it('keeps its entries over a reload, and the connection over a live update', () => {
    const { open } = setup();
    open().connected('Ada');
    const updated = open(true);
    updated.connected('Ada');
    expect(updated.events).toHaveLength(1);
    updated.left();
    expect(open().events.map((e) => e.kind)).toEqual(['joined', 'left']);
  });

  it('keeps only the newest entries and ignores a damaged record', () => {
    const { open } = setup('not json');
    const log = open();
    for (let i = 0; i < FRIEND_LOG_LIMIT; i++) {
      log.connected('Ada');
      log.left();
    }
    expect(log.events).toHaveLength(FRIEND_LOG_LIMIT);
  });
});
