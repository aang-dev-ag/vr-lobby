import { describe, expect, it } from 'vitest';
import type { AgentRef } from '../../../world/agentChat.ts';
import { HAND_OVER_AFTER_MS, REPLY_FOR_MS } from './limits.ts';
import { jsonOf, setup, textOf } from './mcp.testhelper.ts';
import type { PlayerMessage } from './sessions.ts';
import { SPOKEN_TO } from './tools.ts';

const said = (text: string, to?: string): PlayerMessage => ({ text, peer_id: 0, at_ms: 5, source: 'voice', ...(to !== undefined ? { to } : {}) });

/** Sessions `lead` (a1, which asks), `silent` (a2, which leads and never asks) and `task` (a3). */
async function twoLeads(options: Parameters<typeof setup>[0] = {}) {
  let time = 1000;
  const room = await setup({ now: () => time, ...options });
  await room.call('agent_set_name', { name: 'Assistant' }, 'lead');
  await room.call('agent_set_lead', {}, 'lead');
  await room.call('agent_set_name', { name: 'Orchestrator' }, 'silent');
  const leading = jsonOf(await room.call('agent_set_lead', {}, 'silent'));
  await room.call('agent_set_name', { name: 'Voice picker' }, 'task');
  const next = async (session: string) => jsonOf(await room.call('chat_next', { timeout_s: 0 }, session)).request;
  const say = (session: string) => room.call('chat_say', { text: 'Done.' }, session);
  return { room, leading, next, say, pass: (ms: number) => void (time += ms) };
}

describe('a session that only connected', () => {
  it('is nobody to the player until it calls a tool', async () => {
    const room = await setup();
    await room.rpc('initialize', { clientInfo: { name: 'claude-code' } });
    await room.rpc('tools/list');
    expect(room.hub.agents()).toEqual([]);
    await room.call('world_get_events');
    expect(room.hub.agents()).toHaveLength(1);
    await room.call('chat_say', { text: 'Hello.' });
    expect(room.hub.agents()).toMatchObject([{ id: 'a1', name: 'Agent 1', client: 'claude-code' }]);
    room.dispose();
  });
});

describe('agent_set_task', () => {
  it('says how a task stands and keeps notes without speaking', async () => {
    const room = await setup();
    await room.call('agent_set_name', { name: 'Guppi' }, 'lead');
    await room.rpc('initialize', {}, 'task');
    expect(jsonOf(await room.call('agent_set_task', { thread: ' thread 12 ' }, 'task'))).toEqual({ id: 'a2', name: 'Agent 2', status: 'working', thread: 'thread 12' });
    await room.call('agent_set_task', { note: 'Reading the code.' }, 'task');
    const done = jsonOf(await room.call('agent_set_task', { agent: 'Agent 2', status: 'finished', note: 'It is merged.' }, 'lead'));
    expect(done).toMatchObject({ id: 'a2', status: 'finished', thread: 'thread 12' });
    expect(room.hub.agents().map((a) => a.task)).toEqual([undefined, { status: 'finished', thread: 'thread 12' }]);
    expect(room.hub.chat.history().map((m) => [m.agent?.id, m.text])).toEqual([
      ['a2', 'Thread: thread 12'],
      ['a2', 'Reading the code.'],
      ['a2', 'Guppi: It is merged.'],
    ]);
    expect(room.ops).toEqual([]);

    expect(textOf(await room.call('agent_set_task', {}, 'task'))).toMatch(/^invalid: give status/);
    expect(textOf(await room.call('agent_set_task', { agent: 'Nobody', status: 'working' }, 'lead'))).toMatch(/^not_found/);
    room.dispose();
  });

  it('is not offered to the hosted agent, nor is agent_set_lead', async () => {
    const room = await setup({ hosted: (s) => (s.tag === 'c1' ? { convo: 'c1' } : null) });
    room.frame({ type: 'mcp.session_open', session_id: 'h', tag: 'c1' });
    const names = (await room.rpc('tools/list', {}, 'h')).result.tools.map((t: { name: string }) => t.name);
    expect(names).not.toContain('agent_set_task');
    expect(names).not.toContain('agent_set_lead');
    room.dispose();
  });
});

describe('agent_set_lead', () => {
  it('restricts nothing while nobody leads', async () => {
    const room = await setup();
    await room.call('agent_set_name', { name: 'One' }, 's1');
    await room.call('agent_set_name', { name: 'Two' }, 's2');
    expect((await room.call('chat_say', { text: 'Hi.' }, 's1')).isError).toBeFalsy();
    expect((await room.call('chat_say', { text: 'Hi.' }, 's2')).isError).toBeFalsy();
    room.hub.playerRequest(said('for anyone'));
    room.hub.playerRequest(said('kept for one', 'a1'));
    room.hub.handOverLate();
    expect(jsonOf(await room.call('chat_next', { timeout_s: 0 }, 's2')).request.text).toBe('for anyone');
    expect(jsonOf(await room.call('chat_next', { timeout_s: 0 }, 's2')).request).toBeNull();
    room.dispose();
  });

  it('lets every lead speak and a task only when spoken to', async () => {
    const { room, leading, next, say, pass } = await twoLeads();
    expect(leading).toEqual({ id: 'a2', name: 'Orchestrator', lead: true, leads: [{ id: 'a1', name: 'Assistant' }, { id: 'a2', name: 'Orchestrator' }] });
    expect((await say('lead')).isError).toBeFalsy();
    expect((await say('silent')).isError).toBeFalsy();
    const refused = await say('task');
    expect(textOf(refused)).toMatch(/^not_allowed/);
    expect(room.ops.filter((o) => o.op === 'room_caption')).toHaveLength(2);

    // The player faces the task's puppet and speaks: it is told with its next call, and may answer.
    room.hub.playerRequest(said('how far are you', 'a3'));
    const told = await room.call('agent_set_task', { note: 'Half way.' }, 'task');
    expect(told.content.at(-1)).toEqual({ type: 'text', text: SPOKEN_TO });
    expect((await next('task')).text).toBe('how far are you');
    expect((await say('task')).isError).toBeFalsy();
    pass(REPLY_FOR_MS);
    expect((await say('task')).isError).toBe(true);

    // One gives it up, and one ends: the other still leads. With the last one gone, nothing is held back.
    expect(jsonOf(await room.call('agent_set_lead', { on: false }, 'silent')).leads).toEqual([{ id: 'a1', name: 'Assistant' }]);
    expect((await say('silent')).isError).toBe(true);
    await room.call('agent_set_lead', {}, 'silent');
    room.frame({ type: 'mcp.session_close', session_id: 'lead' });
    expect((await say('silent')).isError).toBeFalsy();
    expect((await say('task')).isError).toBe(true);
    room.frame({ type: 'mcp.session_close', session_id: 'silent' });
    expect((await say('task')).isError).toBeFalsy();
    room.dispose();
  });

  it('gives what is said to nobody to the lead that asks, never to a task', async () => {
    const { room, next } = await twoLeads();
    room.hub.playerRequest(said('a new task please'));
    expect(await next('task')).toBeNull();
    expect(await next('lead')).toMatchObject({ text: 'a new task please' });
    // The one that never asks is not waited for.
    const waiting = room.send('tools/call', { name: 'chat_next', arguments: {} }, 'lead');
    const idle = room.send('tools/call', { name: 'chat_next', arguments: {} }, 'task');
    await room.tick();
    room.hub.playerRequest(said('another'));
    expect(jsonOf((await room.settle(waiting)).result).request.text).toBe('another');
    expect(room.answered(idle)).toBeUndefined();
    expect(room.hub.hasRequests()).toBe(false);
    room.dispose();
  });

  it('hands what a task or a lead that never asks does not take to the lead that does', async () => {
    const { room, next, say, pass } = await twoLeads();
    expect(await next('lead')).toBeNull();
    room.hub.playerRequest(said('how far is it', 'a2'));
    room.hub.playerRequest(said('are you stuck', 'a3'));
    room.hub.playerRequest(said('and you', 'a1'));
    pass(HAND_OVER_AFTER_MS - 1);
    room.hub.handOverLate();
    expect(await next('lead')).toEqual({ text: 'and you', peer_id: 0, at_ms: 5, spoken: true });
    expect(await next('lead')).toBeNull();
    room.hub.playerRequest(said('still yours', 'a1'));
    pass(HAND_OVER_AFTER_MS);
    room.hub.handOverLate();
    room.hub.handOverLate();
    expect(await next('task')).toBeNull();
    expect((await say('task')).isError).toBe(true);
    const got = [await next('lead'), await next('lead'), await next('lead')];
    expect(got.map((r) => [r.text, r.for_task])).toEqual([
      ['still yours', undefined],
      ['how far is it', { id: 'a2', name: 'Orchestrator' }],
      ['are you stuck', { id: 'a3', name: 'Voice picker' }],
    ]);
    expect(room.hub.chat.history()[0]).toMatchObject({ agent: { id: 'a2' }, taken_by: { id: 'a1' } });
    expect(room.hub.chat.history().some((m) => m.undelivered)).toBe(false);

    // A finished task, and a lead that ends: at once.
    await room.call('agent_set_task', { status: 'finished' }, 'task');
    room.hub.playerRequest(said('what came of it', 'a3'));
    expect((await next('lead')).for_task).toEqual({ id: 'a3', name: 'Voice picker' });
    room.hub.playerRequest(said('before you go', 'a2'));
    room.frame({ type: 'mcp.session_close', session_id: 'silent' });
    expect(await next('lead')).toMatchObject({ text: 'before you go', for_task: { id: 'a2' } });
    room.dispose();
  });

  it('keeps what is said to a lead its own where no other takes requests', async () => {
    const { room, next, pass } = await twoLeads();
    room.hub.playerRequest(said('for the second', 'a2'));
    pass(HAND_OVER_AFTER_MS * 2);
    room.hub.handOverLate();
    expect(await next('lead')).toBeNull();
    expect(await next('silent')).toEqual({ text: 'for the second', peer_id: 0, at_ms: 5, spoken: true });
    room.dispose();
  });

  it('hands over to the hosted agent where there is one, which leads with the sessions that do', async () => {
    const asked: string[] = [];
    const handed: Array<[string, AgentRef, number]> = [];
    const control = {
      ask: (request: PlayerMessage) => void asked.push(request.text),
      handOver: (request: PlayerMessage, from: AgentRef, line: number) => void handed.push([request.text, from, line]),
    };
    const { room, pass } = await twoLeads({ control: () => control });
    room.hub.playerRequest(said('for nobody'));
    room.hub.playerRequest(said('to the lead', 'a2'));
    room.hub.playerRequest(said('to the task', 'a3'));
    pass(HAND_OVER_AFTER_MS - 1);
    room.hub.handOverLate();
    expect([asked, handed]).toEqual([['for nobody'], []]);
    pass(1);
    room.hub.handOverLate();
    expect(handed.map(([text, from]) => [text, from.name])).toEqual([
      ['to the lead', 'Orchestrator'],
      ['to the task', 'Voice picker'],
    ]);
    expect(room.hub.chat.history().map((m) => m.id)).toEqual(handed.map(([, , line]) => line));
    expect(room.hub.hasRequests()).toBe(false);
    room.dispose();
  });
});
