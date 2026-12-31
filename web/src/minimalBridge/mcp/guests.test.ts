import { describe, expect, it, vi } from 'vitest';
import { AWAIT_REPLY_MS, createThreadLink, RUN_START_MS, type GuestOptions, type StoredGuest, type ThreadLink } from './guests.ts';
import { setup } from './mcp.testhelper.ts';

function guests(stored: StoredGuest[] = []) {
  const link = {
    send: vi.fn<ThreadLink['send']>(async () => undefined),
    settle: vi.fn<ThreadLink['settle']>(async () => undefined),
    look: vi.fn<ThreadLink['look']>(async () => 'idle'),
    interrupt: vi.fn<ThreadLink['interrupt']>(async () => undefined),
  };
  const options: GuestOptions = { stored, save: vi.fn(), link };
  return { options, link };
}

const join = { name: 'lobby_set_name', args: { name: 'Mason', thread_id: 't-1' } };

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
    r.link.look.mockResolvedValue('working');
    await r.hub.checkGuests();
    r.pass(10 * 60_000);
    expect(r.hub.agents()[0]).toMatchObject({ working: true });
    r.link.look.mockResolvedValue('idle');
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
    r.link.look.mockResolvedValue('over');
    await r.hub.checkGuests();
    expect(r.hub.agents()).toEqual([]);
    expect(r.options.save).toHaveBeenLastCalledWith([]);
    r.dispose();
  });

  it('is there again after a reload', async () => {
    const r = await room([{ thread_id: 't-1', name: 'Mason', session: '\u0000s1' }]);
    expect(r.hub.agents()).toMatchObject([{ name: 'Mason', thread: true }]);
    await r.call('lobby_say', { text: 'Still here.' });
    expect(r.hub.agents()).toHaveLength(1);
    r.dispose();
  });

  it('is there for whoever calls a tool, named or not', async () => {
    const r = await room();
    await r.call('world_events');
    expect(r.hub.agents()).toHaveLength(1);
    await r.call('puppet_look_at', { player: 'mine' });
    expect(r.hub.agents()).toHaveLength(1);
    r.dispose();
  });
});

describe('what T3 Code is asked', () => {
  it('tells a run under way from a thread at rest', async () => {
    const reply = (thread: object) => createThreadLink({ endpoint: () => 't3', open: async () => async () => JSON.stringify({ thread }) }).look({ thread_id: 't' });
    expect(await reply({ status: 'running', activeRunId: 'r1' })).toBe('working');
    expect(await reply({ status: 'completed' })).toBe('idle');
    expect(await reply({ status: 'running', activeRunId: 'r1', pendingRequestCount: 1 })).toBe('idle');
  });

  it('sends, settles and sees what is settled', async () => {
    const call = vi.fn(async (tool: string) => (tool === 't3_thread_read' ? '{"thread":{"settled":true}}' : '{}'));
    const link = createThreadLink({ endpoint: () => 't3', open: async () => call });
    await link.send({ thread_id: 't-1', environment_id: 'e' }, 'hi');
    await link.settle({ thread_id: 't-1' });
    expect(await link.look({ thread_id: 't-1' })).toBe('over');
    expect(call.mock.calls.slice(0, 2)).toEqual([
      ['t3_thread_send', { threadId: 't-1', environmentId: 'e', message: 'hi', mode: 'auto' }],
      ['t3_thread_organize', { threadId: 't-1', action: 'settle' }],
    ]);
    await expect(createThreadLink({ endpoint: () => null, open: async () => call }).send({ thread_id: 't' }, 'x')).rejects.toThrow('no endpoint');
  });
});

describe('a slap on the puppet of a thread', () => {
  it('stops the thread’s run, and says who did it', async () => {
    const r = await room();
    await r.call(join.name, join.args);
    const id = r.hub.agents()[0].id;
    r.hub.interrupt(id, 'mine');
    expect(r.link.interrupt).toHaveBeenCalledWith({ thread_id: 't-1' }, expect.stringContaining('slapped your puppet'));
    r.hub.interrupt('a99', 'mine');
    expect(r.link.interrupt).toHaveBeenCalledTimes(1);
  });
});
