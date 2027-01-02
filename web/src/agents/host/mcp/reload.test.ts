/**
 * An agent's MCP session outlives the page: the bridge keeps it, and tells a page that was loaded again of it
 * (`mcp.session_open`) before its next frame. Whoever it was in the room, it is again: one agent, with its name.
 */
import { describe, expect, it, vi } from 'vitest';
import type { McpSession, StoredAgentName, StoredGuest } from '../../../minimalBridge/contracts.ts';
import type { ThreadLink } from './guests.ts';
import { memoryStorage, setup, textOf } from './mcp.testhelper.ts';
import type { HostedIdentity } from './sessions.ts';

/** What the browser keeps of the guests, and the pages loaded in it one after the other. */
function browser() {
  const kept: { guests: StoredGuest[]; names: StoredAgentName[] } = { guests: [], names: [] };
  const storage = memoryStorage();
  const link = {
    send: vi.fn<ThreadLink['send']>(async () => undefined),
    settle: vi.fn<ThreadLink['settle']>(async () => undefined),
    look: vi.fn<ThreadLink['look']>(async () => ({ state: 'idle' as const })),
  };
  const load = (more: { hosted?: (session: McpSession) => HostedIdentity | null; ownWaitMs?: number } = {}) =>
    setup({
      storage,
      guests: { stored: kept.guests, save: (guests) => (kept.guests = guests), link },
      names: { stored: kept.names, save: (names) => (kept.names = names) },
      ...more,
    });
  return { load, kept };
}

const names = (page: Awaited<ReturnType<ReturnType<typeof browser>['load']>>) => page.hub.agents().map((a) => a.name);

describe('an agent that connected by itself, after the page was loaded again', () => {
  it('is the thread it was, on the session it kept', async () => {
    const b = browser();
    const first = await b.load();
    await first.call('agent_set_name', { name: 'Golf Fixer', thread_id: 't-1' });
    expect(names(first)).toEqual(['Golf Fixer']);
    first.dispose();

    const next = await b.load();
    next.frame({ type: 'mcp.session_open', session_id: 's1' });
    await next.call('world_get_events');
    expect(names(next)).toEqual(['Golf Fixer']);
    next.dispose();
  });

  it('is the thread it was, on a new session that says which thread it is', async () => {
    const b = browser();
    const first = await b.load();
    await first.call('agent_set_name', { name: 'Golf Fixer', thread_id: 't-1' });
    first.dispose();

    const next = await b.load();
    next.frame({ type: 'mcp.session_open', session_id: 's2' });
    await next.call('agent_set_name', { thread_id: 't-1' }, 's2');
    await next.call('world_get_events', {}, 's2');
    expect(names(next)).toEqual(['Golf Fixer']);
    next.dispose();
  });

  it('has the name it gave itself, on the session it kept', async () => {
    const b = browser();
    const first = await b.load();
    await first.call('agent_set_name', { name: 'Mason' });
    first.dispose();

    const next = await b.load();
    // Nobody yet: it is somebody in the room once it does something there.
    expect(names(next)).toEqual([]);
    next.frame({ type: 'mcp.session_open', session_id: 's1' });
    await next.call('world_get_events');
    expect(names(next)).toEqual(['Mason']);
    next.dispose();
  });

  it('is nobody any more once its session has ended, also for the next page', async () => {
    const b = browser();
    const first = await b.load();
    await first.call('agent_set_name', { name: 'Mason' });
    first.frame({ type: 'mcp.session_close', session_id: 's1' });
    expect(names(first)).toEqual([]);
    first.dispose();
    expect(b.kept.names).toEqual([]);
  });

  it('keeps its name when the bridge was away and names its session again', async () => {
    const b = browser();
    const page = await b.load();
    await page.call('agent_set_name', { name: 'Mason' });
    await page.call('agent_set_lead', { on: true });
    page.host.drop('');
    // Not heard from: it is not listed, so its body leaves after the usual wait.
    expect(names(page)).toEqual([]);
    page.frame({ type: 'mcp.session_open', session_id: 's1' });
    await page.call('world_get_events');
    expect(page.hub.agents()).toMatchObject([{ id: 'a1', name: 'Mason' }]);
    page.dispose();
  });
});

describe('a process the page started, whose conversation is not in the room', () => {
  it('is no stranger with a number while its conversation comes back, and is itself once that is there', async () => {
    const b = browser();
    const convos = new Map<string, string>();
    const page = await b.load({ hosted: (session) => (convos.has(session.tag ?? '') ? { convo: convos.get(session.tag!)!, name: 'Assistant' } : null), ownWaitMs: 2000 });
    page.frame({ type: 'mcp.session_open', session_id: 's1', tag: 'acp-1' });
    const asked = page.send('tools/call', { name: 'world_get_events', arguments: {} });
    await page.tick();
    expect(names(page)).toEqual([]);
    expect(page.answered(asked)).toBeUndefined();
    // Its conversation stands again.
    convos.set('acp-1', 'c1');
    const answer = await vi.waitFor(() => {
      const found = page.answered(asked);
      expect(found).toBeDefined();
      return found!;
    });
    expect(answer.result.isError).not.toBe(true);
    expect(names(page)).toEqual([]);
    expect(page.gated).toEqual([{ by: 'acp', convo: 'c1' }]);
    page.dispose();
  });

  it('is told to wait where its conversation does not come back, and gets no puppet', async () => {
    const b = browser();
    const page = await b.load({ hosted: () => null, ownWaitMs: 20 });
    page.frame({ type: 'mcp.session_open', session_id: 's1', tag: 'acp-1' });
    const result = await page.call('world_get_events');
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/not in the room/);
    await page.call('agent_set_name', { name: 'Assistant 2' });
    expect(names(page)).toEqual([]);
    expect(page.gated).toEqual([]);
    page.dispose();
  });
});
