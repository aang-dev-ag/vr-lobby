import { describe, expect, it, vi } from 'vitest';
import { AWAIT_REPLY_MS, createThreadLink, guestName, RUN_START_MS, type GuestOptions, type StoredGuest, type ThreadLink } from './guests.ts';
import { setup } from './mcp.testhelper.ts';

function guests(stored: StoredGuest[] = []) {
  const link = {
    send: vi.fn<ThreadLink['send']>(async () => undefined),
    settle: vi.fn<ThreadLink['settle']>(async () => undefined),
    look: vi.fn<ThreadLink['look']>(async () => ({ state: 'idle' as const })),
  };
  const options: GuestOptions = { stored, save: vi.fn(), link };
  return { options, link };
}

const join = { name: 'agent_set_name', args: { name: 'Mason', thread_id: 't-1' } };

async function room(stored?: StoredGuest[]) {
  let time = 1_000_000;
  const g = guests(stored);
  const made = await setup({ guests: g.options, now: () => time });
  const say = (text: string, to: string) => made.hub.playerRequest({ text, peer_id: 0, at_ms: time, to });
  return { ...made, ...g, say, pass: (ms: number) => void (time += ms) };
}

describe('the puppet of a T3 Code thread', () => {
  it('stays when its session ends, and is the same puppet when the thread comes back', async () => {
    const r = await room();
    await r.call(join.name, join.args);
    r.frame({ type: 'mcp.session_close', session_id: 's1' });
    r.pass(60 * 60_000);
    expect(r.hub.agents()).toMatchObject([{ id: 'a1', name: 'Mason', thread: true, silent: true }]);
    await r.call(join.name, join.args, 's2');
    expect(r.hub.agents().map((a) => a.id)).toEqual(['a1']);
    expect(r.options.save).toHaveBeenLastCalledWith([{ thread_id: 't-1', name: 'Mason', session: '\u0000s2' }]);
    r.dispose();
  });

  it('is called by its thread title, and follows a retitle', async () => {
    const r = await room();
    r.link.look.mockResolvedValue({ state: 'working', title: 'Fix the door' });
    const first = await r.call('agent_set_name', { thread_id: 't-1' });
    expect(first.content[0]).toMatchObject({ text: expect.stringContaining('"Fix the door"') });
    r.link.look.mockResolvedValue({ state: 'working', title: 'Paint the door' });
    await r.hub.checkGuests();
    expect(r.hub.agents()).toMatchObject([{ id: 'a1', name: 'Paint the door' }]);
    expect(r.options.save).toHaveBeenLastCalledWith([{ thread_id: 't-1', name: 'Paint the door', session: '\u0000s1' }]);
    // A name of its own does not take the title's place, also from another session while T3 Code is away.
    r.link.look.mockRejectedValue(new Error('away'));
    await r.call(join.name, join.args, 's2');
    expect(r.hub.agents()).toMatchObject([{ id: 'a1', name: 'Paint the door' }]);
    r.dispose();
  });

  it('turns a numbered puppet into the thread, and asks a numbered one for its name once', async () => {
    const r = await room();
    r.link.look.mockResolvedValue({ state: 'idle', title: 'Fix the door' });
    const texts = async () => (await r.call('world_get_events')).content.map((c) => ('text' in c ? c.text : ''));
    expect((await texts()).at(-1)).toContain('agent_set_name');
    expect(r.hub.agents()).toMatchObject([{ name: 'Agent 1' }]);
    expect((await texts()).join()).not.toContain('agent_set_name');
    await r.call('agent_set_name', { thread_id: 't-1' });
    expect(r.hub.agents()).toMatchObject([{ id: 'a1', name: 'Fix the door' }]);
    r.dispose();
  });

  it('has a name to go by while the title cannot be read, and needs one without a thread', async () => {
    const r = await room();
    r.link.look.mockRejectedValue(new Error('away'));
    await r.call('agent_set_name', { thread_id: 't-1' });
    expect(r.hub.agents()).toMatchObject([{ name: 'T3 thread' }]);
    expect((await r.call('agent_set_name', {}, 's2')).isError).toBe(true);
    r.dispose();
  });

  it('cuts a long title at a word', () => {
    expect(guestName('Fix the door')).toBe('Fix the door');
    expect(guestName('Right-side guest agent spawns')).toBe('Right-side guest agent…');
    expect(guestName('x'.repeat(40))).toBe(`${'x'.repeat(23)}…`);
    expect(guestName('🚪'.repeat(20)).length).toBeLessThanOrEqual(24);
  });

  it('sends the thread what is said to it, and waits visibly for the answer', async () => {
    const r = await room();
    await r.call(join.name, join.args);
    r.pass(10 * 60_000);
    r.say('make the arch taller', 'a1');
    expect(r.link.send).toHaveBeenCalledWith({ thread_id: 't-1' }, expect.stringContaining('"make the arch taller"'));
    expect(r.hub.hasRequests()).toBe(false);
    expect(r.hub.agents()[0]).not.toHaveProperty('silent');
    r.pass(AWAIT_REPLY_MS);
    expect(r.hub.agents()[0]).toMatchObject({ silent: true });
    await r.tick();
    expect(r.hub.chat.history()[0]).toMatchObject({ text: 'make the arch taller', taken_by: { id: 'a1' } });
    r.dispose();
  });

  it('is marked as working for as long as its thread is', async () => {
    const r = await room();
    await r.call(join.name, join.args);
    r.link.look.mockResolvedValue({ state: 'working' });
    await r.hub.checkGuests();
    r.pass(10 * 60_000);
    expect(r.hub.agents()[0]).toMatchObject({ working: true });
    r.link.look.mockResolvedValue({ state: 'idle' });
    await r.hub.checkGuests();
    expect(r.hub.agents()[0]).toMatchObject({ silent: true });
    expect(r.hub.agents()[0]).not.toHaveProperty('working');
    // A message just sent counts before its run has started.
    r.say('again', 'a1');
    await r.hub.checkGuests();
    expect(r.hub.agents()[0]).toMatchObject({ working: true });
    r.pass(RUN_START_MS + 1);
    await r.hub.checkGuests();
    expect(r.hub.agents()[0]).not.toHaveProperty('working');
    r.dispose();
  });

  it('says so where the message could not be sent', async () => {
    const r = await room();
    r.link.send.mockRejectedValue(new Error('{"code":"runtime_mode_escalation_denied"}'));
    await r.call(join.name, join.args);
    r.say('hello', 'a1');
    await r.tick();
    expect(r.hub.chat.history()).toMatchObject([{ text: 'hello', undelivered: true }, { from: 'agent', text: expect.stringContaining('full access') }]);
    r.dispose();
  });

  it('settles the thread when put away, and leaves when the thread is settled', async () => {
    const r = await room();
    await r.call(join.name, join.args);
    r.hub.putAway('a1');
    expect(r.link.settle).toHaveBeenCalledWith({ thread_id: 't-1' });
    expect(r.hub.agents()).toEqual([]);

    await r.call(join.name, join.args, 's2');
    r.link.look.mockRejectedValueOnce(new Error('away'));
    await r.hub.checkGuests();
    expect(r.hub.agents()).toHaveLength(1);
    r.link.look.mockResolvedValue({ state: 'over' });
    await r.hub.checkGuests();
    expect(r.hub.agents()).toEqual([]);
    expect(r.options.save).toHaveBeenLastCalledWith([]);
    r.dispose();
  });

  it('is there again after a reload', async () => {
    const r = await room([{ thread_id: 't-1', name: 'Mason', session: '\u0000s1' }]);
    expect(r.hub.agents()).toMatchObject([{ name: 'Mason', thread: true }]);
    await r.call('chat_say', { text: 'Still here.' });
    expect(r.hub.agents()).toHaveLength(1);
    r.dispose();
  });

  it('is there for whoever calls a tool, named or not', async () => {
    const r = await room();
    await r.call('world_get_events');
    expect(r.hub.agents()).toHaveLength(1);
    await r.call('puppet_look_at', { player: 'mine' });
    expect(r.hub.agents()).toHaveLength(1);
    r.dispose();
  });
});

describe('what T3 Code is asked', () => {
  it('tells a run under way from a thread at rest', async () => {
    const reply = (thread: object) => createThreadLink({ endpoint: () => 't3', open: async () => async () => JSON.stringify({ thread }) }).look({ thread_id: 't' });
    expect(await reply({ status: 'running', activeRunId: 'r1' })).toEqual({ state: 'working' });
    expect(await reply({ status: 'completed', title: 'Fix the door' })).toEqual({ state: 'idle', title: 'Fix the door' });
    expect(await reply({ status: 'running', activeRunId: 'r1', pendingRequestCount: 1 })).toEqual({ state: 'idle' });
  });

  it('sends, settles and sees what is settled', async () => {
    const call = vi.fn(async (tool: string) => (tool === 't3_thread_read' ? '{"thread":{"settled":true}}' : '{}'));
    const link = createThreadLink({ endpoint: () => 't3', open: async () => call });
    await link.send({ thread_id: 't-1', environment_id: 'e' }, 'hi');
    await link.settle({ thread_id: 't-1' });
    expect(await link.look({ thread_id: 't-1' })).toEqual({ state: 'over' });
    expect(call.mock.calls.slice(0, 2)).toEqual([
      ['t3_thread_send', { threadId: 't-1', environmentId: 'e', message: 'hi', mode: 'auto' }],
      ['t3_thread_organize', { threadId: 't-1', action: 'settle' }],
    ]);
    await expect(createThreadLink({ endpoint: () => null, open: async () => call }).send({ thread_id: 't' }, 'x')).rejects.toThrow('no endpoint');
  });
});
