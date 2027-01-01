import { describe, expect, it, vi } from 'vitest';
import { jsonOf, setup, textOf } from './mcp.testhelper.ts';
import { PULLING_INSTRUCTIONS, HOSTED_INSTRUCTIONS } from './instructions.ts';

const request = (text: string) => ({ text, peer_id: 0, at_ms: 5 });

describe('JSON-RPC', () => {
  it('speaks initialize, ping and tools/list', async () => {
    const room = await setup();
    const init = await room.rpc('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'claude-code' } });
    expect(init.result).toMatchObject({
      protocolVersion: '2025-06-18',
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name: 'vr-lobby' },
      instructions: PULLING_INSTRUCTIONS,
    });
    expect((await room.rpc('initialize', { protocolVersion: '1999-01-01' })).result.protocolVersion).toBe('2025-11-25');
    expect((await room.rpc('ping')).result).toEqual({});
    const names = (await room.rpc('tools/list')).result.tools.map((t: { name: string }) => t.name);
    expect(names).toContain('world_spawn');
    expect(names).toContain('lobby_set_name');
    expect(names).not.toContain('puppet_voice');
    expect((await room.rpc('tools/list')).result.tools[0]).not.toHaveProperty('run');
    expect(room.hub.agents()).toEqual([]);
    // The first call of a tool, whichever it is, puts it in the room: nothing is done without a puppet.
    await room.call('world_events');
    expect(room.hub.agents()).toMatchObject([{ id: 'a1', name: 'Agent 1', client: 'claude-code' }]);
    expect(room.gated).toEqual([{ by: 'a1' }]);
    room.dispose();
  });

  it('tells a session from a page before this one to list the tools again, once', async () => {
    const room = await setup();
    const changed = () => room.sent.filter((s) => s.frame.type === 'mcp.notify_client' && (s.frame.payload as { method?: string }).method === 'notifications/tools/list_changed').map((s) => (s.frame as { session_id: string }).session_id);
    // One that begins on this page has read this page's list.
    await room.rpc('initialize', { protocolVersion: '2025-06-18' }, 'new');
    await room.rpc('tools/list', {}, 'new');
    expect(changed()).toEqual([]);
    // One the bridge kept from the page before only goes on calling.
    room.frame({ type: 'mcp.session_open', session_id: 'kept' });
    expect(changed()).toEqual([]);
    await room.rpc('ping', {}, 'kept');
    await room.rpc('tools/list', {}, 'kept');
    expect(changed()).toEqual(['kept']);
    room.dispose();
  });

  it('carries out nothing for an agent that has no puppet, except taking its name', async () => {
    const room = await setup();
    room.replies.agent_body = Object.assign(new Error('your puppet was taken away'), { code: 'unavailable' });
    const refused = await room.call('world_spawn', { shape: { type: 'sphere', radius: 0.1 }, pos: [0, 1, 0] });
    expect(refused).toMatchObject({ isError: true });
    expect(textOf(refused)).toBe('unavailable: your puppet was taken away');
    expect(textOf(await room.call('lobby_say', { text: 'Hi.' }))).toContain('taken away');
    expect(room.ops).toEqual([]);
    expect((await room.call('lobby_set_name', { name: 'Mason' })).isError).toBeFalsy();
    room.dispose();
  });

  it('answers what it cannot do with the standard errors', async () => {
    const room = await setup();
    expect((await room.rpc('resources/list')).error?.code).toBe(-32601);
    expect((await room.rpc('tools/call', { name: 'nope' })).error?.code).toBe(-32602);
    expect((await room.rpc('tools/call', {})).error?.code).toBe(-32602);
    expect((await room.rpc('tools/call', { name: 'world_get', arguments: [1] })).error?.code).toBe(-32602);
    room.frame({ type: 'mcp.request', session_id: 's1', call_id: 90, payload: { nonsense: true } });
    expect((await room.settle(90)).error?.code).toBe(-32600);
    room.host.addTools({
      tools: () => [{ name: 'broken', description: '', inputSchema: {} }],
      call: () => Promise.reject(new Error('boom')),
    });
    expect((await room.rpc('tools/call', { name: 'broken' })).error).toEqual({ code: -32603, message: 'boom' });
    room.dispose();
  });

  it('takes tools away again, and hides what a session is not allowed', async () => {
    const room = await setup({ allows: (_, name) => name !== 'world_clear' });
    const remove = room.host.addTools({
      tools: () => [{ name: 'ui_thing', description: '', inputSchema: {} }],
      call: async () => ({ content: [] }),
    });
    const names = async () => (await room.rpc('tools/list')).result.tools.map((t: { name: string }) => t.name);
    expect(await names()).toContain('ui_thing');
    expect(await names()).not.toContain('world_clear');
    expect((await room.rpc('tools/call', { name: 'world_clear' })).error?.code).toBe(-32602);
    remove();
    expect(await names()).not.toContain('ui_thing');
    room.dispose();
  });

  it('says who asks for the puppets, so that the page knows which body is theirs', async () => {
    const room = await setup();
    room.replies.puppet_list = { puppets: [], yours: 'p1' };
    expect(jsonOf(await room.call('puppet_list'))).toEqual({ puppets: [], yours: 'p1' });
    expect(room.ops).toEqual([{ op: 'puppet_list', args: { by: 'a1' } }]);
    room.dispose();
  });

  it('runs page ops with the arguments the tool says', async () => {
    const room = await setup();
    room.replies.spawn = { entity: { id: 'box-1' } };
    expect(jsonOf(await room.call('world_spawn', { id: 'box-1' }))).toEqual({ entity: { id: 'box-1' } });
    await room.call('puppet_move_to', { pos: [0, 1, 0] });
    await room.call('world_get');
    expect(room.ops).toEqual([
      { op: 'spawn', args: { spec: { id: 'box-1' } } },
      { op: 'puppet_move', args: { pos: [0, 1, 0], by: 'a1' } },
      { op: 'get', args: {} },
    ]);
    const both = await room.call('puppet_look_at', { at: [0, 0, 0], player: 'mine' });
    expect(both.isError).toBe(true);
    room.replies.remove = Object.assign(new Error('there is no entity "x"'), { code: 'not_found' });
    expect(textOf(await room.call('world_remove', { id: 'x' }))).toBe('not_found: there is no entity "x"');
    const wrong = await room.call('world_remove', { id: 'Not An Id', extra: 1 });
    expect(wrong.isError).toBe(true);
    expect(textOf(wrong)).toContain('Input validation error: Invalid arguments for tool world_remove');
    room.dispose();
  });

  it('tells a hosted session apart by its tag', async () => {
    const room = await setup({ hosted: (s) => (s.tag === 'c1' ? { convo: 'c1', name: 'Claude' } : null) });
    room.frame({ type: 'mcp.session_open', session_id: 'h', tag: 'c1' });
    expect((await room.rpc('initialize', {}, 'h')).result.instructions).toBe(HOSTED_INSTRUCTIONS);
    const names = (await room.rpc('tools/list', {}, 'h')).result.tools.map((t: { name: string }) => t.name);
    expect(names).not.toContain('lobby_set_name');
    expect(jsonOf(await room.call('lobby_next_request', {}, 'h')).request).toBeNull();
    await room.call('lobby_say', { text: 'Hello' }, 'h');
    expect(room.ops.at(-1)).toEqual({ op: 'room_caption', args: { text: 'Hello', agent: { id: 'acp', name: 'Claude' }, convo: 'c1' } });
    expect(room.hub.chat.history()).toMatchObject([{ from: 'agent', convo: 'c1' }]);
    expect(room.hub.agents()).toEqual([]);
    room.dispose();
  });
});

describe('lobby_next_request', () => {
  it('wakes when the player says something, and marks who took it', async () => {
    const room = await setup();
    const waiting = room.send('tools/call', { name: 'lobby_next_request', arguments: {} });
    await room.tick();
    expect(room.hub.agents()[0].listening).toBe(true);
    expect(room.answered(waiting)).toBeUndefined();
    room.hub.playerRequest({ ...request(' build a box '), source: 'voice' });
    const { result } = await room.settle(waiting);
    expect(jsonOf(result)).toEqual({ request: { text: 'build a box', peer_id: 0, at_ms: 5, spoken: true } });
    expect(room.hub.chat.history()).toMatchObject([{ text: 'build a box', taken_by: { id: 'a1' } }]);
    room.dispose();
  });

  it('times out with nothing', async () => {
    const room = await setup();
    expect(jsonOf(await room.call('lobby_next_request', { timeout_s: 0 }))).toEqual({ request: null });
    room.dispose();
  });

  it.each([
    ['mcp.cancel', (room: Awaited<ReturnType<typeof setup>>, call_id: number) => room.frame({ type: 'mcp.cancel', call_id })],
    ['mcp.session_close', (room: Awaited<ReturnType<typeof setup>>) => room.frame({ type: 'mcp.session_close', session_id: 's1' })],
    ['drop', (room: Awaited<ReturnType<typeof setup>>) => room.host.drop('')],
    [
      'notifications/cancelled',
      (room: Awaited<ReturnType<typeof setup>>, id: number) =>
        room.frame({
          type: 'mcp.notify',
          session_id: 's1',
          payload: { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } },
        }),
    ],
  ])('is given up on %s, and loses no request', async (_, end) => {
    const room = await setup();
    const waiting = room.send('tools/call', { name: 'lobby_next_request', arguments: {} });
    await room.tick();
    end(room, waiting);
    room.hub.playerRequest(request('after it left'));
    await room.tick();
    expect(room.answered(waiting)).toBeUndefined();
    expect(room.hub.hasRequests()).toBe(true);
    const next = await room.call('lobby_next_request', {}, 's2');
    expect(jsonOf(next).request.text).toBe('after it left');
    room.dispose();
  });

  it('aborts other tool calls too, and only those of the dropped bridge', async () => {
    const room = await setup();
    const signals: AbortSignal[] = [];
    room.host.addTools({
      tools: () => [{ name: 'slow', description: '', inputSchema: {} }],
      call: (_s, _n, _a, signal) => {
        signals.push(signal);
        return new Promise(() => undefined);
      },
    });
    room.send('tools/call', { name: 'slow' }, 's1', '');
    room.send('tools/call', { name: 'slow' }, 's1', 'mac');
    await room.tick();
    room.host.drop('mac');
    expect(signals.map((s) => s.aborted)).toEqual([false, true]);
    expect(room.host.sessions).toEqual([{ id: 's1', bridge: '' }]);
    room.dispose();
    expect(signals[0].aborted).toBe(true);
  });

  it('keeps an addressed request for its agent and marks it lost when that goes', async () => {
    const room = await setup();
    await room.rpc('initialize', {}, 's1');
    await room.rpc('initialize', {}, 's2');
    room.hub.playerRequest({ ...request('for two'), to: 'a2' });
    room.hub.playerRequest({ ...request('for a ghost'), to: 'a9' });
    expect(jsonOf(await room.call('lobby_next_request', { timeout_s: 0 }, 's1')).request).toBeNull();
    room.frame({ type: 'mcp.session_close', session_id: 's2' });
    expect(room.hub.chat.history().map((m) => m.undelivered)).toEqual([true, true]);
    room.dispose();
  });
});

describe('world_events', () => {
  it('is a bounded ring that counts what it dropped', async () => {
    const room = await setup();
    for (let i = 0; i < 503; i++) room.hub.worldEvent(i);
    expect(jsonOf(await room.call('world_events', { max: 2 }))).toEqual({ events: [3, 4], dropped: 3, remaining: 498 });
    expect(jsonOf(await room.call('world_events')).events).toHaveLength(100);
    room.dispose();
  });
});

describe('liveness', () => {
  it('marks a quiet agent silent, then drops it from the list', async () => {
    let time = 0;
    const room = await setup({ now: () => time });
    await room.call('lobby_say', { text: 'Hello.' });
    expect(room.hub.agents()[0].silent).toBeUndefined();
    time += 60_000;
    expect(room.hub.agents()[0].silent).toBe(true);
    time += 4 * 60_000;
    expect(room.hub.agents()).toEqual([]);
    room.dispose();
  });

  it('tells a waiting call that asks for progress that it still runs', async () => {
    const room = await setup();
    vi.useFakeTimers();
    try {
      const params = { name: 'lobby_next_request', arguments: {}, _meta: { progressToken: 'p' } };
      room.send('tools/call', params);
      await vi.advanceTimersByTimeAsync(20_000);
      const notes = room.sent.filter((s) => s.frame.type === 'mcp.notify_client' && (s.frame.payload as { method?: string }).method === 'notifications/progress');
      expect(notes).toHaveLength(2);
      expect(notes[0].frame).toMatchObject({ session_id: 's1', payload: { method: 'notifications/progress' } });
      room.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
