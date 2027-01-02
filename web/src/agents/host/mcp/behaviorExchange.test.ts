import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FriendBehaviors } from '../../../world/friendBehaviorTypes.ts';
import { utf8Length } from '../../../world/messages.ts';
import { splitText } from '../../../world/parts.ts';
import { WORLD_MAX_MESSAGE_BYTES, type WorldBehaviorsMessage, type WorldMessage } from '../../../world/types.ts';
import { createWorldStore, peerEngines } from '../../../world/worldStore.ts';
import type { MinimalStorage } from '../../../minimalBridge/contracts.ts';
import { createBehaviorExchange, type BehaviorExchange } from './behaviorExchange.ts';
import { createBehaviorStore, type BehaviorStore } from './behaviors.ts';
import { FRIEND_TIMEOUT_MS, MAX_ABOUT_CHARS, MAX_BEHAVIORS, MAX_BEHAVIOR_VARS, MAX_SCRIPT_CHARS } from './limits.ts';
import { jsonOf, memoryStorage, setup, textOf } from './mcp.testhelper.ts';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

interface Page {
  storage: MinimalStorage;
  exchange: BehaviorExchange;
  behaviors: BehaviorStore;
  sent: WorldBehaviorsMessage[];
}

/** Two pages, each handed what the other sends as it comes off the wire. */
function twoPages(connected = true): [Page, Page] {
  const pages: Page[] = [];
  for (const side of [0, 1]) {
    const storage = memoryStorage();
    const sent: WorldBehaviorsMessage[] = [];
    const exchange = createBehaviorExchange(
      {
        connected: () => connected,
        send(message) {
          sent.push(message);
          pages[1 - side].exchange.receive(JSON.parse(JSON.stringify(message)));
        },
      },
      async () => storage,
    );
    pages.push({ storage, exchange, sent, behaviors: createBehaviorStore(storage, undefined, exchange) });
  }
  return pages as [Page, Page];
}

/** An exchange whose friend answers with what the test says, whatever is asked. */
function answeredWith(behaviors: unknown): BehaviorExchange {
  const exchange: BehaviorExchange = createBehaviorExchange({
    connected: () => true,
    send(message) {
      if (message.type !== 'world_behaviors_need') return;
      const { req } = message;
      for (const part of splitText(JSON.stringify({ behaviors }), (p): WorldBehaviorsMessage => ({ type: 'world_behaviors', req, ...p }), String)) exchange.receive(part);
    },
  });
  return exchange;
}

const quiet = (): void => void vi.spyOn(console, 'warn').mockImplementation(() => undefined);

describe('behaviors saved on the friend’s computer', () => {
  it('are listed and marked, without their scripts and without what the friend has built in', async () => {
    const [mine, theirs] = twoPages();
    await mine.behaviors.save('wave', 'waves', '1;');
    await theirs.behaviors.save('wave', 'waves differently', '2;');
    await theirs.behaviors.save('follow', 'follows differently', '3;');
    await theirs.behaviors.save('dance', 'dances. vars: puppet', '4;', { puppet: '', speed: 2, loud: true });
    expect(await mine.behaviors.list()).toEqual([
      { name: 'dance', about: 'dances. vars: puppet', vars: { puppet: '', speed: 2, loud: true }, built_in: false, friend: true },
      expect.objectContaining({ name: 'follow', built_in: true }),
      expect.objectContaining({ name: 'keeper', built_in: true }),
      { name: 'wave', about: 'waves', vars: {}, built_in: false },
    ]);
    const { behaviors } = await mine.exchange.ask();
    expect(behaviors.map((b) => b.name)).toEqual(['dance', 'follow', 'wave']);
    expect(behaviors.every((b) => b.script === undefined)).toBe(true);
  });

  it('are found by name after the player’s own and the built-in ones', async () => {
    const [mine, theirs] = twoPages();
    await theirs.behaviors.save('follow', 'theirs', '1;');
    await theirs.behaviors.save('dance', 'theirs', '2;', { speed: 2 });
    expect(await mine.behaviors.get('follow')).toMatchObject({ built_in: true });
    expect(mine.sent).toEqual([]);
    expect(await mine.behaviors.get('dance')).toEqual({ name: 'dance', about: 'theirs', script: '2;', vars: { speed: 2 }, built_in: false, friend: true });
    await mine.behaviors.save('dance', 'mine', '3;');
    expect(await mine.behaviors.get('dance')).toMatchObject({ about: 'mine', script: '3;' });
    // Nothing was changed on the other side.
    expect(await theirs.behaviors.get('dance')).toMatchObject({ about: 'theirs' });
    await mine.behaviors.remove('dance');
    await expect(mine.behaviors.remove('dance')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('come whole when they take many messages, each within the size of one', async () => {
    const [mine, theirs] = twoPages();
    const script = '// "ключ" \u0001 \\ 🎈\n'.repeat(3000).slice(0, MAX_SCRIPT_CHARS);
    await theirs.behaviors.save('long', 'a long one', script);
    expect((await mine.behaviors.get('long')).script).toBe(script);
    expect(theirs.sent.length).toBeGreaterThan(4);
    for (const message of theirs.sent) expect(utf8Length(JSON.stringify(message))).toBeLessThanOrEqual(WORLD_MAX_MESSAGE_BYTES);
  });

  it('can be asked for by several calls at once', async () => {
    const [mine, theirs] = twoPages();
    await theirs.behaviors.save('a', 'one', '1;');
    await theirs.behaviors.save('b', 'two', '2;');
    const [a, b, all] = await Promise.all([mine.behaviors.get('a'), mine.behaviors.get('b'), mine.behaviors.list()]);
    expect([a.script, b.script, all.length]).toEqual(['1;', '2;', 4]);
  });

  it('are said to be missing on both sides', async () => {
    const [mine] = twoPages();
    await expect(mine.behaviors.get('gone')).rejects.toMatchObject({ code: 'not_found', message: expect.stringContaining('the friend has none of that name either') });
    const [alone] = twoPages(false);
    await expect(alone.behaviors.get('gone')).rejects.toMatchObject({ code: 'not_found', message: expect.not.stringContaining('friend') });
    expect(alone.sent).toEqual([]);
  });

  it('are answered with none when the friend’s storage fails, and read again the next time', async () => {
    quiet();
    const storage = memoryStorage();
    await createBehaviorStore(storage).save('wave', 'waves', '1;');
    const open = vi.fn().mockRejectedValueOnce(new Error('blocked')).mockResolvedValue(storage);
    const sent: WorldBehaviorsMessage[] = [];
    const exchange = createBehaviorExchange({ connected: () => true, send: (message) => sent.push(message) }, open);
    exchange.receive({ type: 'world_behaviors_need', req: 7 });
    await vi.waitFor(() => expect(sent).toEqual([{ type: 'world_behaviors', req: 7, part: 0, parts: 1, text: '{"behaviors":[]}' }]));
    exchange.receive({ type: 'world_behaviors_need', req: 8, name: 'wave' });
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toMatchObject({ req: 8, text: expect.stringContaining('"script":"1;"') });
  });
});

describe('a friend’s page that does not answer', () => {
  it('counts as having none after the timeout', async () => {
    vi.useFakeTimers();
    // A page from before these messages: they reach its world store, which goes on as it was.
    const old = createWorldStore({ localPeerId: 1, engines: () => ['none'], send: () => undefined });
    const sent: WorldMessage[] = [];
    const exchange = createBehaviorExchange({
      connected: () => true,
      send(message) {
        sent.push(message);
        old.handleMessage(message);
      },
    });
    const behaviors = createBehaviorStore(memoryStorage(), undefined, exchange);
    const list = behaviors.list();
    const missing = expect(behaviors.get('gone')).rejects.toMatchObject({ code: 'not_found', message: expect.stringContaining('did not answer') });
    await vi.advanceTimersByTimeAsync(FRIEND_TIMEOUT_MS);
    expect((await list).map((b) => b.name)).toEqual(['follow', 'keeper']);
    await missing;
    expect(sent).toHaveLength(2);
    expect([old.size, peerEngines(old)]).toEqual([0, null]);
  });

  it('is waited for as long as parts keep coming, and an answer that is too late is dropped', async () => {
    vi.useFakeTimers();
    let req = 0;
    const exchange = createBehaviorExchange({ connected: () => true, send: (message) => void (req = message.req) });
    const text = JSON.stringify({ behaviors: [{ name: 'a', about: 'one', vars: {}, script: '1;' }] });
    const part = (n: number) => ({ type: 'world_behaviors', req, part: n, parts: 3, text: text.slice(n * 20, n === 2 ? undefined : (n + 1) * 20) });
    const slow = exchange.ask('a');
    for (const n of [0, 1, 2]) {
      await vi.advanceTimersByTimeAsync(FRIEND_TIMEOUT_MS - 1);
      exchange.receive(part(n));
    }
    expect(await slow).toMatchObject({ state: 'answered', behaviors: [{ name: 'a', script: '1;' }] });

    const late = exchange.ask('a');
    exchange.receive(part(0));
    await vi.advanceTimersByTimeAsync(FRIEND_TIMEOUT_MS);
    expect(await late).toEqual({ state: 'silent', behaviors: [] });
    for (const n of [1, 2, 0, 1, 2]) exchange.receive(part(n));
  });
});

describe('what the friend’s page sends', () => {
  const good = { name: 'good', about: 'fine', vars: {}, script: '1;' };

  it.each([
    ['no object', 'x'],
    ['a name', { ...good, name: 'Not A Name' }],
    ['two lines', { ...good, about: 'two\nlines' }],
    ['a long line', { ...good, about: 'x'.repeat(MAX_ABOUT_CHARS + 1) }],
    ['a variable', { ...good, vars: { list: [1] } }],
    ['too many variables', { ...good, vars: Object.fromEntries(Array.from({ length: MAX_BEHAVIOR_VARS + 1 }, (_, i) => [`v${i}`, i])) }],
  ])('is dropped where it is out of range: %s', async (_what, bad) => {
    quiet();
    expect((await answeredWith([bad, good]).ask()).behaviors).toEqual([{ name: 'good', about: 'fine', vars: {} }]);
  });

  it('has to be the one that was asked for, with a script within the limit', async () => {
    quiet();
    for (const bad of [{ ...good, name: 'other' }, { ...good, script: undefined }, { ...good, script: 'x'.repeat(MAX_SCRIPT_CHARS + 1) }]) {
      expect(await answeredWith([bad]).ask('good')).toEqual({ state: 'answered', behaviors: [] });
    }
    expect((await answeredWith([good]).ask('good')).behaviors).toEqual([good]);
  });

  it('is cut to as many as a player can save, and is none where it is no list', async () => {
    quiet();
    const many = Array.from({ length: MAX_BEHAVIORS + 5 }, (_, i) => ({ ...good, name: `b${i}` }));
    expect((await answeredWith(many).ask()).behaviors).toHaveLength(MAX_BEHAVIORS);
    expect((await answeredWith({ no: 'list' }).ask()).behaviors).toEqual([]);
  });

  it('does not throw into the channel', () => {
    quiet();
    const exchange = answeredWith([]);
    for (const bad of [null, { type: 'world_behaviors' }, { type: 'world_behaviors_need', req: 0 }]) expect(() => exchange.receive(bad)).not.toThrow();
  });
});

describe('the tools', () => {
  it('list, read and load a behavior of the friend’s', async () => {
    const [mine, theirs] = twoPages();
    await theirs.behaviors.save('dance', 'dances', 'world.log(1);', { team: 'red', speed: 2 });
    const friendBehaviors: FriendBehaviors = mine.exchange;
    const room = await setup({ friendBehaviors });
    expect(jsonOf(await room.call('behavior_list')).behaviors[0]).toEqual({ name: 'dance', about: 'dances', vars: { team: 'red', speed: 2 }, built_in: false, friend: true });
    expect(jsonOf(await room.call('behavior_list', { name: 'dance' })).behavior).toMatchObject({ script: 'world.log(1);', friend: true });
    await room.call('rules_load', { name: 'd', behavior: 'dance', vars: { team: 'blue' } });
    expect(room.ops).toEqual([{ op: 'rules_load', args: expect.objectContaining({ name: 'd', script: 'world.log(1);', vars: { team: 'blue', speed: 2 } }) }]);
    expect(textOf(await room.call('rules_load', { name: 'd', behavior: 'gone' }))).toMatch(/^not_found/);
    // Removing is for the player's own: the friend keeps theirs.
    expect((await room.call('behavior_remove', { name: 'dance' })).isError).toBe(true);
    expect(await theirs.behaviors.get('dance')).toBeTruthy();
    room.dispose();
  });
});
