import { describe, expect, it } from 'vitest';
import { DEBUG_LOG_SIZE, debugEvent, debugEvents } from './debugLog.ts';

describe('the debug log', () => {
  it('keeps the newest, and pages forward from where the caller was', () => {
    const start = debugEvents(1).next;
    for (let i = 0; i < DEBUG_LOG_SIZE + 5; i++) debugEvent('test', { i });
    const latest = debugEvents(2);
    expect(latest.events.map((e) => e.i)).toEqual([DEBUG_LOG_SIZE + 3, DEBUG_LOG_SIZE + 4]);
    const page = debugEvents(10, start);
    expect(page).toMatchObject({ dropped: 5, more: DEBUG_LOG_SIZE - 10 });
    expect(page.events[0].i).toBe(5);
    expect(debugEvents(10, page.next).events[0].i).toBe(15);
    expect(debugEvents(10, latest.next)).toMatchObject({ events: [], next: latest.next, dropped: 0, more: 0 });
  });
});
