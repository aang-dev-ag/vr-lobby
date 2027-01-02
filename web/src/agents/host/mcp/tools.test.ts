import { describe, expect, it, vi } from 'vitest';
import type { McpSession } from '../../../minimalBridge/contracts.ts';
import type { LobbyHub } from './sessions.ts';
import { createRoomTools, type RoomToolsOptions } from './tools.ts';

const session: McpSession = { id: 's1', bridge: '' };
const builder = { id: 'b2', name: 'Builder' };

/** The puppet and rule tools, over a page where `b2` is another agent's body. */
function setup(mayMove?: RoomToolsOptions['mayMove']) {
  const run = vi.fn(async (op: string, args: Record<string, unknown>): Promise<unknown> => {
    if (op !== 'puppet_target') return { done: op };
    const id = typeof args['id'] === 'string' ? args['id'] : 'b1';
    return { id, others: id === 'b2' ? builder : null };
  });
  const tools = createRoomTools({
    page: { run },
    hub: { caller: () => ({ id: 'acp', name: 'Claude', convo: 'c1' }), isHosted: () => true } as unknown as LobbyHub,
    behaviors: {} as RoomToolsOptions['behaviors'],
    pictures: {} as RoomToolsOptions['pictures'],
    ...(mayMove ? { mayMove } : {}),
  });
  const call = (name: string, args: Record<string, unknown>) => tools.call(session, name, args, new AbortController().signal);
  return { run, call };
}

describe('the puppet tools', () => {
  it('move one\'s own body without asking', async () => {
    const mayMove = vi.fn(async () => false);
    const { run, call } = setup(mayMove);
    expect((await call('puppet_move_to', { pos: [0, 1, 0] })).isError).toBeFalsy();
    expect(mayMove).not.toHaveBeenCalled();
    expect(run).toHaveBeenLastCalledWith('puppet_move', { pos: [0, 1, 0], id: 'b1', by: 'acp', convo: 'c1' });
  });

  it('move another\'s body only with the player\'s yes', async () => {
    const mayMove = vi.fn(async () => false);
    const refused = setup(mayMove);
    const result = await refused.call('puppet_move_to', { id: 'b2', pos: [0, 1, 0] });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('did not allow you to move');
    expect(mayMove).toHaveBeenCalledWith({ id: 'acp', name: 'Claude', convo: 'c1' }, builder);
    expect(refused.run.mock.calls.map(([op]) => op)).toEqual(['puppet_target']);

    const allowed = setup(async () => true);
    await allowed.call('puppet_remove', { id: 'b2' });
    expect(allowed.run.mock.calls.map(([op]) => op)).toEqual(['puppet_target', 'puppet_remove']);
  });

  it('says who loads a rule set, and takes no other word for it', async () => {
    const { run, call } = setup();
    await call('rules_load', { name: 'game', script: 'world.log(1)' });
    expect(run).toHaveBeenLastCalledWith('rules_load', { name: 'game', script: 'world.log(1)', by: 'acp', convo: 'c1' });
    expect((await call('rules_load', { name: 'game', script: 'world.log(1)', convo: 'c9' })).isError).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe('file_share', () => {
  const picture = { summary: { id: 'pic-3', mime: 'image/jpeg' }, data: new Blob(['jpg']) };
  function files(readLarge?: RoomToolsOptions['readLarge']) {
    const run = vi.fn(async (_op: string, _args: Record<string, unknown>): Promise<unknown> => ({ id: 'o1' }));
    const tools = createRoomTools({
      page: { run },
      hub: { caller: () => ({ id: 'acp', name: 'Billy', convo: 'c1' }), isHosted: () => true } as unknown as LobbyHub,
      behaviors: {} as RoomToolsOptions['behaviors'],
      pictures: { get: (_owner: string, id: string) => (id === 'pic-3' ? picture : null) } as unknown as RoomToolsOptions['pictures'],
      ...(readLarge ? { readLarge } : {}),
    });
    const call = (args: Record<string, unknown>, from = session) => tools.call(from, 'file_share', args, new AbortController().signal);
    return { run, call };
  }

  it('offers a file of the computer, a text and a picture, in the name of the agent', async () => {
    const { run, call } = files(async () => new Blob(['pdf']));
    await call({ path: 'C:\\Maps\\cave.pdf', about: 'The map' });
    await call({ text: '# Plan', name: 'plan.md' });
    await call({ picture: 'pic-3' });
    const sent = await Promise.all(run.mock.calls.map(async ([op, { blob, ...args }]) => [op, args, await (blob as Blob).text()]));
    expect(sent).toEqual([
      ['file_offer', { name: 'cave.pdf', agent: 'Billy', about: 'The map' }, 'pdf'],
      ['file_offer', { name: 'plan.md', agent: 'Billy' }, '# Plan'],
      ['file_offer', { name: 'pic-3.jpg', agent: 'Billy' }, 'jpg'],
    ]);
  });

  it('refuses what it cannot offer, and says what to do', async () => {
    const { run, call } = files(async () => Promise.reject(Object.assign(new Error('this bridge does not read files'), { code: 'disabled' })));
    const said = async (args: Record<string, unknown>, from?: McpSession) => JSON.stringify((await call(args, from)).content);
    expect(await said({})).toContain('exactly one of');
    expect(await said({ text: 'a', path: '/b' })).toContain('exactly one of');
    expect(await said({ text: 'a' })).toContain('a name');
    expect(await said({ picture: 'pic-9' })).toContain('not_found');
    expect(await said({ path: '/b' })).toContain('disabled');
    expect(await said({ path: '/b' }, { id: 's2', bridge: 'friend' })).toContain('another computer');
    expect(run).not.toHaveBeenCalled();
  });
});
