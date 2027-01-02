import { describe, expect, it, vi } from 'vitest';
import { forgetConvos, type ForgetDeps } from './forget.ts';
import { openChatStore } from './mcp/chat.ts';
import { openMemoryStore } from './mcp/memory.ts';
import { createMemoryMinimalStorage } from '../../minimalBridge/storage.ts';

async function setup() {
  const storage = createMemoryMinimalStorage();
  const chat = await openChatStore({ storage });
  const memory = await openMemoryStore({ storage });
  for (const convo of ['c1', 'c2']) {
    chat.add({ from: 'player', text: `to ${convo}`, convo });
    memory.save(convo, 'Scout', 'games', 'how they went', 'I won');
  }
  const wakes = { all: () => [], dropConvo: vi.fn() };
  const threads = { unwatch: vi.fn() };
  const agentUi = { forget: vi.fn() };
  const deps = {
    acp: { forget: (only?: string) => ({ keys: only === undefined ? ['c1', 'c2'] : [only], places: [] }) },
    mcp: { memory, wakes, pictures: { dropOwner: vi.fn() }, hub: { chat } },
    threads,
    watching: () => ['c9'],
    agentUi,
    wakeHub: null,
  } as unknown as ForgetDeps;
  const left = async () => {
    await Promise.all([chat.flush(), memory.flush()]);
    return { chat: (await storage.list('chat')).length, memory: (await storage.list('memories')).map((m) => m.convo) };
  };
  return { deps, left, threads, agentUi };
}

describe('deleting for good', () => {
  it('takes what one instance gathered and leaves the others', async () => {
    const t = await setup();
    forgetConvos(t.deps, 'c1');
    expect(await t.left()).toEqual({ chat: 1, memory: ['c2'] });
    expect(t.agentUi.forget.mock.calls).toEqual([['c1']]);
  });

  it('takes all of it when starting from scratch', async () => {
    const t = await setup();
    forgetConvos(t.deps);
    expect(await t.left()).toEqual({ chat: 0, memory: [] });
    expect(t.threads.unwatch.mock.calls.map(([c]) => c)).toEqual(['c1', 'c2', 'c9']);
  });
});
