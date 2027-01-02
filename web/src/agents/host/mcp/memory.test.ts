import { describe, expect, it, vi } from 'vitest';
import { createMemoryMinimalStorage } from '../../../minimalBridge/storage.ts';
import { openChatStore, CARRIED_END } from './chat.ts';
import { MAX_NOTE_CHARS, MAX_NOTES, openMemoryStore } from './memory.ts';
import { aboutMemory, createMemoryTools } from './toolsMemory.ts';

const session = { id: 's1', bridge: '' };

describe('an instance’s notes', () => {
  it('are its own, survive a reload, and are within bounds', async () => {
    const storage = createMemoryMinimalStorage();
    const memory = await openMemoryStore({ storage });
    const changed = vi.fn();
    memory.onChange(changed);
    memory.save('c1', 'Scout', 'games', 'how they went', 'I lost');
    memory.save('c1', 'Scout', 'games', 'how they went', 'I won');
    expect(changed).toHaveBeenCalledTimes(2);
    expect(memory.notes('c2')).toEqual([]);
    expect(() => memory.read('c2', 'games')).toThrow(/no note/);
    expect(() => memory.save('c1', 'Scout', 'No Name', 'a', 'b')).toThrow();
    expect(() => memory.save('c1', 'Scout', 'long', 'a', 'x'.repeat(MAX_NOTE_CHARS + 1))).toThrow(/at most/);
    for (let i = 1; i < MAX_NOTES; i++) memory.save('c1', 'Scout', `n${i}`, 'a', 'b');
    expect(() => memory.save('c1', 'Scout', 'one-more', 'a', 'b')).toThrow(/at most/);
    memory.save('c1', 'Scout', 'games', 'how they went', 'replaced, not added');
    await memory.flush();
    const again = await openMemoryStore({ storage });
    expect(again.read('c1', 'games').text).toBe('replaced, not added');
    expect(again.all().map((m) => [m.convo, m.name])).toEqual([['c1', 'Scout']]);
  });

  it('go to a successor as a copy, only where asked', async () => {
    const memory = await openMemoryStore({ storage: createMemoryMinimalStorage() });
    memory.save('c1', 'Scout', 'games', 'how they went', 'I won');
    memory.carry('c1', 'c2', 'Scout', false, []);
    expect(memory.notes('c2')).toEqual([]);
    memory.carry('c1', 'c3', 'Scout', true, [{ from: 'player', text: 'hello' }]);
    memory.remove('c3', 'games');
    expect(memory.notes('c1')).toHaveLength(1);
    expect(memory.history('c3')).toEqual([{ from: 'player', text: 'hello' }]);
    expect(aboutMemory(memory, 'c1')).toContain('You have: games');
    expect(aboutMemory(memory, 'c3')).toContain('history_read');
  });

  it('are offered as tools to an instance alone, and say why something failed', async () => {
    const memory = await openMemoryStore({ storage: createMemoryMinimalStorage() });
    const none = createMemoryTools(memory, () => null);
    expect(none.tools(session)).toEqual([]);
    const tools = createMemoryTools(memory, () => ({ convo: 'c1', name: 'Scout' }));
    expect(tools.tools(session).map((t) => t.name)).toEqual(['memory_list', 'memory_read', 'memory_save', 'memory_remove']);
    const call = (name: string, args: Record<string, unknown> = {}) => tools.call(session, name, args, new AbortController().signal);
    await call('memory_save', { name: 'games', about: 'how they went', text: 'I won' });
    expect((await call('memory_list')).content[0]).toMatchObject({ text: '{"notes":[{"name":"games","about":"how they went"}]}' });
    await call('memory_remove', { name: 'games' });
    expect(await call('memory_read', { name: 'games' })).toMatchObject({ isError: true });
  });

  it('come with what was said, told again above a line that says where it ends', async () => {
    const chat = await openChatStore({ storage: createMemoryMinimalStorage() });
    chat.keep(['c1']);
    chat.add({ from: 'player', text: 'where is it?', convo: 'c1' });
    chat.keep(['c2']);
    const carried = chat.carry('c1', 'c2', { id: 'acp', name: 'Scout' });
    expect(carried.map((m) => m.text)).toEqual(['where is it?']);
    expect(chat.history().map((m) => [m.convo, m.text, m.past])).toEqual([
      ['c2', 'where is it?', true],
      ['c2', CARRIED_END, true],
    ]);
    expect(chat.carry('c9', 'c3', { id: 'acp', name: 'Scout' })).toEqual([]);
  });
});
