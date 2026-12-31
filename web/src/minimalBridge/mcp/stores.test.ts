import { describe, expect, it, vi } from 'vitest';
import { MAX_CHAT_MESSAGES } from '../../world/agentChat.ts';
import { openChatStore } from './chat.ts';
import { jsonOf, memoryStorage, setup, textOf } from './mcp.testhelper.ts';
import { openPictureStore, MAX_PICTURES, PICTURE_TTL_MS } from './pictures.ts';

describe('chat', () => {
  it('does not file another agent’s line under the conversation in front, and remembers its number', async () => {
    const storage = memoryStorage();
    const chat = await openChatStore({ storage });
    chat.setFront('c1');
    chat.add({ from: 'agent', text: 'mine', agent: { id: 'acp', name: 'Watch Check' } });
    chat.add({ from: 'agent', text: 'theirs', agent: { id: 'a7', name: 'Bowling Builder' } });
    expect(chat.history().map((m) => m.convo)).toEqual(['c1', undefined]);
    await chat.flush();
    expect((await openChatStore({ storage })).highestGuest).toBe(7);
  });

  it('keeps the last 1,000 lines across a reload', async () => {
    const storage = memoryStorage();
    const chat = await openChatStore({ storage });
    for (let i = 0; i < MAX_CHAT_MESSAGES + 5; i++) chat.add({ from: 'agent', text: `line ${i}` });
    await chat.flush();
    expect(await storage.list('chat')).toHaveLength(MAX_CHAT_MESSAGES);
    const again = await openChatStore({ storage });
    expect(again.history()).toHaveLength(MAX_CHAT_MESSAGES);
    expect(again.history()[0].text).toBe('line 5');
    expect(again.add({ from: 'agent', text: 'new' })).toBe(MAX_CHAT_MESSAGES + 6);
  });

  it('keeps a conversation for each provider, and amends lines', async () => {
    const storage = memoryStorage();
    const chat = await openChatStore({ storage });
    chat.add({ from: 'player', text: 'one' });
    chat.switchBucket('other');
    chat.setFront('c2');
    const id = chat.add({ from: 'player', text: 'two' });
    chat.amend(id, (m) => ({ ...m, undelivered: true }));
    await chat.flush();
    const again = await openChatStore({ storage });
    expect(again.history().map((m) => m.text)).toEqual(['one']);
    again.switchBucket('other');
    expect(again.history()).toMatchObject([{ text: 'two', convo: 'c2', undelivered: true }]);
    expect(again.history()[0]).not.toHaveProperty('bucket');
  });

  it("keeps a persona's lines its own, whichever provider is in front", async () => {
    const storage = memoryStorage();
    const chat = await openChatStore({ storage });
    chat.switchBucket('claude');
    chat.add({ from: 'player', text: 'mine', convo: 'c1' });
    chat.keep(['c2']);
    chat.add({ from: 'agent', text: 'theirs', convo: 'c2' });
    chat.switchBucket('codex');
    expect(chat.history().map((m) => m.text)).toEqual(['theirs']);
    await chat.flush();
    const again = await openChatStore({ storage });
    expect(again.has('c2')).toBe(true);
    expect(again.has('c3')).toBe(false);
    again.switchBucket('claude');
    // Not shown until it stands again.
    expect(again.history().map((m) => m.text)).toEqual(['mine']);
    again.keep(['c2']);
    expect(again.history().map((m) => m.text)).toEqual(['mine', 'theirs']);
  });
});

describe('pictures', () => {
  const picture = { source: 'room' as const, mime: 'image/jpeg', data_b64: 'aGVsbG8=', width: 4, height: 3 };

  it('keeps a bounded number of blobs, for each owner, for a while', async () => {
    const storage = memoryStorage();
    let time = 1000;
    const store = await openPictureStore({ storage, now: () => time });
    for (let i = 0; i < MAX_PICTURES + 3; i++) store.save('a', picture);
    expect(store.list('a')).toHaveLength(MAX_PICTURES);
    expect(store.list('a').at(-1)?.id).toBe('pic-4');
    expect(store.list('b')).toEqual([]);
    expect(store.save('a', { ...picture, data_b64: '!!' })).toBeNull();
    await store.flush();
    const again = await openPictureStore({ storage, now: () => time });
    expect(again.get('a')?.summary).toMatchObject({ id: 'pic-19', size_bytes: 5, width: 4 });
    expect(again.get('a')?.data).toBeInstanceOf(Blob);
    time += PICTURE_TTL_MS;
    expect(again.list('a')).toEqual([]);
    await again.flush();
    expect(await storage.list('pictures')).toEqual([]);
  });

  it('is given to an agent as an image, never as an address', async () => {
    const room = await setup();
    room.replies.screenshot = { mime: 'image/jpeg', data_b64: 'aGVsbG8=', width: 768, height: 576, view: 'top' };
    const shot = await room.call('lobby_screenshot', { view: 'top' });
    expect(shot.content[0]).toEqual({ type: 'image', data: 'aGVsbG8=', mimeType: 'image/jpeg' });
    expect(shot.content[1]).toMatchObject({ type: 'text', text: expect.stringContaining('Saved as "pic-1"') });
    const got = await room.call('lobby_get_picture');
    expect(got.content[1]).toEqual({ type: 'image', data: 'aGVsbG8=', mimeType: 'image/jpeg' });
    expect(textOf(got)).not.toContain('http');
    expect(jsonOf(await room.call('lobby_get_picture', { id: 'pic-1', include_data: true })).data_b64).toBe('aGVsbG8=');
    expect(jsonOf(await room.call('lobby_get_picture', { list: true })).pictures).toHaveLength(1);
    expect((await room.call('lobby_get_picture', {}, 's2')).isError).toBe(true);
    room.frame({ type: 'mcp.session_close', session_id: 's1' });
    await room.pictures.flush();
    expect(await room.storage.list('pictures')).toEqual([]);
    room.dispose();
  });

  it('hands the pictures of a request over as images', async () => {
    const room = await setup();
    const jpeg = { mime: 'image/jpeg' as const, data_b64: 'aGVsbG8=' };
    room.hub.playerRequest({ text: 'what is this', peer_id: 0, at_ms: 1, picture: jpeg });
    const result = await room.call('lobby_next_request');
    expect(result.content.map((c) => c.type)).toEqual(['text', 'image', 'text']);
    expect(jsonOf(result).request).not.toHaveProperty('picture');
    room.dispose();
  });
});

describe('behaviors', () => {
  it('has follow and keeper, and keeps saved ones in their place until removed', async () => {
    const storage = memoryStorage();
    const room = await setup({ storage });
    const names = async () => jsonOf(await room.call('behavior_list')).behaviors.map((b: { name: string }) => b.name);
    expect(await names()).toEqual(['follow', 'keeper']);
    const follow = jsonOf(await room.call('behavior_list', { name: 'follow' })).behavior;
    expect(follow).toMatchObject({ built_in: true, vars: { distance: 1.2 } });
    expect(follow.script).toMatch(/^const \{/);

    await room.call('behavior_save', { name: 'follow', about: 'mine', script: '1;', vars: { speed: 2 } });
    await room.call('behavior_save', { name: 'wave', about: 'waves', script: '2;' });
    const again = await setup({ storage });
    expect(jsonOf(await again.call('behavior_list', { name: 'follow' })).behavior).toMatchObject({
      built_in: false,
      about: 'mine',
      vars: { speed: 2 },
    });
    expect(await names()).toEqual(['follow', 'keeper', 'wave']);
    expect(jsonOf(await room.call('behavior_remove', { name: 'follow' }))).toEqual({ removed: 'follow', built_in_again: true });
    expect((await room.call('behavior_remove', { name: 'follow' })).isError).toBe(true);
    expect(textOf(await room.call('behavior_remove', { name: 'gone' }))).toMatch(/^not_found/);
    const bad = await room.call('behavior_save', { name: 'x', about: 'two\nlines', script: '1' });
    expect(bad.isError).toBe(true);
    room.dispose();
    again.dispose();
  });

  it('takes a script from a file, for rules_load and behavior_save', async () => {
    const files: Record<string, Uint8Array> = {
      'C:/games/a.js': new TextEncoder().encode('\ufeffworld.log("ключ");'),
      'long.js': new TextEncoder().encode('x'.repeat(65_537)),
      'picture.png': new Uint8Array([0x89, 0x50, 0xff]),
    };
    const readFile = vi.fn(async (_session: unknown, path: string) => {
      const file = files[path];
      if (!file) throw Object.assign(new Error('not a file in the allowed folders'), { code: 'not_found' });
      return file;
    });
    const room = await setup({ readFile });
    await room.call('rules_load', { name: 'a', path: 'C:/games/a.js', vars: { n: 1 }, shared: true });
    expect(room.ops).toEqual([{ op: 'rules_load', args: expect.objectContaining({ name: 'a', script: 'world.log("ключ");', vars: { n: 1 }, shared: true }) }]);
    expect(room.ops[0].args).not.toHaveProperty('path');
    await room.call('behavior_save', { name: 'kept', about: 'from a file', path: 'C:/games/a.js' });
    expect(jsonOf(await room.call('behavior_list', { name: 'kept' })).behavior.script).toBe('world.log("ключ");');

    const why = async (tool: string, args: Record<string, unknown>) => {
      const result = await room.call(tool, args);
      expect(result.isError).toBe(true);
      return textOf(result);
    };
    expect(await why('rules_load', { name: 'a', path: 'gone.js' })).toMatch(/^not_found/);
    expect(await why('rules_load', { name: 'a', path: 'long.js' })).toMatch(/^limit/);
    expect(await why('rules_load', { name: 'a', path: 'picture.png' })).toContain('not UTF-8');
    for (const more of [{ script: '1;' }, { behavior: 'follow' }, { rules: [{ when: { event: 'start' }, do: [{ say: 'x' }] }] }]) {
      expect(await why('rules_load', { name: 'a', path: 'C:/games/a.js', ...more })).toContain('exactly one of');
    }
    expect(await why('rules_load', { name: 'a' })).toContain('exactly one of');
    expect(await why('behavior_save', { name: 'k', about: 'x', path: 'C:/games/a.js', script: '1;' })).toContain('either script or path');
    expect(await why('behavior_save', { name: 'k', about: 'x' })).toContain('either script or path');
    expect(room.ops).toHaveLength(1);
    room.dispose();
  });

  it('says to send the script itself where no file is read', async () => {
    const off = await setup({ readFile: () => Promise.reject(Object.assign(new Error('this bridge does not read files'), { code: 'disabled' })) });
    expect(textOf(await off.call('rules_load', { name: 'a', path: 'a.js' }))).toBe('disabled: this bridge does not read files: send the text itself in script');
    expect(textOf(await off.call('behavior_save', { name: 'a', about: 'x', path: 'a.js' }))).toContain('in script');
    expect(textOf(await off.call('world_upload_asset', { path: 'a.png' }))).toContain('in data_b64');
    off.dispose();
  });

  it('loads one by name through rules_load', async () => {
    const room = await setup();
    await room.call('rules_load', { name: 'f', behavior: 'follow', vars: { puppet: 'p' } });
    expect(room.ops[0]).toMatchObject({ op: 'rules_load', args: { name: 'f', vars: { puppet: 'p', distance: 1.2 } } });
    expect(room.ops[0].args).not.toHaveProperty('behavior');
    expect((await room.call('rules_load', { name: 'f', behavior: 'follow', script: '1' })).isError).toBe(true);
    room.dispose();
  });
});
