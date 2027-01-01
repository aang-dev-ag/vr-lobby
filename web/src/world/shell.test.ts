import { afterEach, describe, expect, it, vi } from 'vitest';

import { debugView } from '../diag/debugLog.ts';
import { isBare, isShell, noteShell, resetRoomHealth, roomHealth } from './shell.ts';

afterEach(() => {
  resetRoomHealth();
  vi.restoreAllMocks();
});

describe('an entity with nothing but its id', () => {
  it('is told from a thing, and from a bare mark that was put somewhere', () => {
    expect(isShell({ id: 'a' })).toBe(true);
    expect(isShell({ id: 'a', pos: [0, 1, 0], rot: [0, 0, 0, 1], nid: 7, creator: 0, owner: 0 })).toBe(true);
    expect(isShell({})).toBe(true);
    expect(isShell({ id: 'a', pos: [0, 1, 0.5] })).toBe(false);
    expect(isShell({ id: 'a', rot: [0, 1, 0, 0] })).toBe(false);
    expect(isBare({ id: 'a', pos: [2, 0, 2] })).toBe(true);
    for (const more of [{ shape: { kind: 'box', size: [1, 1, 1] } }, { tags: ['g-golf'] }, { label: { text: '3' } }, { scale: 2 }, { grabbable: true }, { sound: { asset: 'x' } }]) {
      expect(isBare({ id: 'a', ...more })).toBe(false);
      expect(isShell({ id: 'a', ...more })).toBe(false);
    }
    expect(isBare({ id: 'a', shape: undefined })).toBe(true);
  });

  it('is counted where an agent reads it, with the last few finds', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    noteShell('dropped', 'rg-rung1', 'the saved room');
    for (let i = 0; i < 20; i++) noteShell('refused', `part${i}`, 'what the friend keeps');
    const health = roomHealth();
    expect([health.refused, health.dropped, health.repaired, health.replaced]).toEqual([20, 1, 0, 0]);
    expect(health.last).toHaveLength(16);
    expect(health.last.at(-1)).toMatchObject({ id: 'part19', fate: 'refused', where: 'what the friend keeps' });
    expect(debugView('room')).toEqual(health);
    expect(warn).toHaveBeenCalledTimes(21);
  });
});
