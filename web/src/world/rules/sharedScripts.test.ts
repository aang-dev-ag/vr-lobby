import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { utf8Length } from '../messages.ts';
import { WORLD_MAX_MESSAGE_BYTES, WORLD_SCRIPT_MAX_PARTS, type WorldMessage, type WorldStore } from '../types.ts';
import { createWorldStore, peerEngines } from '../worldStore.ts';
import { createInlineSandbox } from './fakeSandbox.testhelper.ts';
import { createRulesHost } from './rulesHost.ts';
import { packScript, unpackScript } from './sharedScript.ts';
import { RULES_MAX_SOURCE_BYTES, type RuleSetInfo, type RulesHost, type RulesHostOptions } from './types.ts';

/**
 * Two pages in one test: each a store and a rules host, with what one sends handed to the other at
 * once. `old` makes the second a page from before shared scripts: it has no host for them, so the
 * messages go to its store, as they did then.
 */
interface Page {
  store: WorldStore;
  host: RulesHost;
  said: string[];
  /** `world_script…` messages this page sent. */
  sent: WorldMessage[];
}

let clock = 0;
let connected = false;
let pages: Page[] = [];

function makePages({ old = false, more = {} as Partial<RulesHostOptions> } = {}): [Page, Page] {
  const made: Page[] = [];
  for (const id of [0, 1]) {
    const deliver = (message: WorldMessage): void => {
      if (!connected) return;
      const other = made[1 - id];
      const copy: unknown = JSON.parse(JSON.stringify(message));
      if ((old && id === 0) || !other.host.handleMessage(copy)) other.store.handleMessage(copy);
    };
    const store = createWorldStore({ localPeerId: id, engines: () => ['none', 'simple'], send: deliver });
    const said: string[] = [];
    const sent: WorldMessage[] = [];
    const host = createRulesHost({
      store,
      drive: () => true,
      players: () => ({ local: { peer_id: id }, remote: null }),
      say: (text) => said.push(text),
      createSandbox: createInlineSandbox,
      peerReady: () => peerEngines(store) !== null,
      send: (message) => {
        sent.push(message);
        deliver(message);
      },
      now: () => clock,
      ...more,
    });
    made.push({ store, host, said, sent });
  }
  pages = made;
  return made as [Page, Page];
}

function connect(): void {
  connected = true;
  for (const page of pages) page.store.peerOpened();
}

function disconnect(): void {
  connected = false;
  for (const page of pages) page.store.peerClosed();
}

/** A turn of the event loop. Not setTimeout: on Windows a zero timeout takes up to 15 ms. */
function nextTask(): Promise<void> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(0);
  });
}

async function live(seconds: number): Promise<void> {
  for (let i = 0; i < Math.round(seconds * 100); i++) {
    clock += 10;
    for (const page of pages) page.host.update(clock);
    await nextTask();
  }
}

const HELLO = `
  world.vars.hellos = 0;
  world.log('shared ' + world.shared + ' home ' + world.home + ' peer ' + world.peerId + ' n ' + world.vars.n);
  world.on('hello', ({ data }) => { world.vars.hellos++; world.vars.from = data.from; });
  world.on('start', () => world.emit('hello', { data: { from: world.home ? 'home' : 'copy' } }));`;

const load = (page: Page, script: string, more: object = {}, name = 'game') =>
  page.host.load({ name, script, shared: true, ...more }) as Promise<RuleSetInfo>;
const own = (page: Page, name = 'game'): RuleSetInfo => page.host.list().find((s) => s.name === name)!;
const copy = (page: Page, name = 'game'): RuleSetInfo | undefined => page.host.copies().find((s) => s.name === name);
const lines = (info: RuleSetInfo | undefined): string[] => (info?.log ?? []).map((l) => l.replace(/^\[.*?\] /, ''));

beforeEach(() => {
  clock = 1000;
  connected = false;
});
afterEach(() => {
  for (const page of pages.splice(0)) page.host.dispose();
  vi.restoreAllMocks();
});

describe('a shared script on the wire', () => {
  const bytes = (m: WorldMessage): number => utf8Length(JSON.stringify(m));
  const joined = (messages: WorldMessage[]): string => messages.map((m) => (m.type === 'world_script' ? m.text : '')).join('');

  it.each([
    ['plain code', 'const a = "x";\n'.repeat(4096)],
    ['quotes and backslashes', '"\\'.repeat(RULES_MAX_SOURCE_BYTES / 2)],
    ['control characters', '\u0001'.repeat(RULES_MAX_SOURCE_BYTES)],
    ['characters of four bytes', '😀'.repeat(RULES_MAX_SOURCE_BYTES / 4)],
    ['characters of three bytes', '語'.repeat(Math.floor(RULES_MAX_SOURCE_BYTES / 3))],
  ])('is split so that every message fits, with %s', (_what, script) => {
    const vars = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`v${i}`, '😀'.repeat(200)]));
    const messages = packScript('game', 4294967295, script, vars);
    expect(messages.length).toBeGreaterThan(1);
    expect(messages.length).toBeLessThanOrEqual(WORLD_SCRIPT_MAX_PARTS);
    for (const [i, m] of messages.entries()) {
      expect(m).toMatchObject({ type: 'world_script', name: 'game', load: 4294967295, part: i, parts: messages.length });
      expect(bytes(m)).toBeLessThanOrEqual(WORLD_MAX_MESSAGE_BYTES);
    }
    expect(unpackScript(joined(messages))).toEqual({ script, vars });
  });

  it('takes one message when it is short', () => {
    expect(packScript('game', 1, 'world.say("hi")', { n: 1 })).toEqual([
      { type: 'world_script', name: 'game', load: 1, part: 0, parts: 1, text: '{"script":"world.say(\\"hi\\")","vars":{"n":1}}' },
    ]);
  });

  it('refuses what is not a script and its vars', () => {
    for (const bad of ['', '{', '[]', '"x"', 'null']) expect(() => unpackScript(bad)).toThrow(/shared script/);
  });
});

describe('shared scripts', () => {
  it('are for scripts only', () => {
    const [home] = makePages();
    expect(() => home.host.load({ name: 'game', rules: [{ when: { event: 'go' }, do: [{ say: 'x' }] }], shared: true })).toThrow(/only a script can be shared/);
    expect(() => home.host.load({ name: 'game', script: 'x', shared: 'yes' })).toThrow(/shared: must be true or false/);
    expect(home.host.list()).toEqual([]);
  });

  it('wake an agent at home, and never from the copy on the friend\'s page', async () => {
    const woken: string[] = [];
    const [home, friend] = makePages({ more: { wake: (rules, puppet, text) => (woken.push(`${rules} ${puppet} ${text}`), { woken: puppet }) } });
    connect();
    await load(home, `
      world.wake('p1', ' your turn ').then((r) => world.log('woke ' + r.woken), (err) => world.log(err.code + ': ' + err.message));
      world.wake('p1', '').catch((err) => world.log('empty ' + err.code));
      world.wake(7, 'x').catch((err) => world.log('nobody ' + err.code));`);
    await live(0.1);
    // Both copies asked; only the one at home got through, and the other was told why.
    expect(woken).toEqual(['game p1 your turn']);
    expect(lines(own(home))).toEqual(expect.arrayContaining(['woke p1', 'empty invalid', 'nobody invalid']));
    expect(lines(copy(friend)).join('\n')).toMatch(/unavailable: a copy of the friend's script cannot wake this player's agents/);
    expect(lines(copy(friend)).join('\n')).not.toMatch(/woke/);
  });

  it('run on both pages, each copy knowing which it is and with variables of its own', async () => {
    const [home, friend] = makePages();
    connect();
    const loaded = await load(home, HELLO, { vars: { n: 7 } });
    expect(loaded).toMatchObject({ kind: 'script', state: 'running', shared: true, friend_copy: 'none' });
    await live(0.1);
    expect(lines(own(home))).toEqual(['shared true home true peer 0 n 7', 'the copy on the friend\'s page runs']);
    expect(lines(copy(friend))).toEqual(['shared true home false peer 1 n 7']);
    // Each heard its own hello and the other's: `emit` is how the copies talk.
    expect(own(home)).toMatchObject({ shared: true, friend_copy: 'running', vars: { n: 7, hellos: 2, from: 'copy' } });
    expect(copy(friend)).toMatchObject({ kind: 'script', state: 'running', vars: { n: 7, hellos: 2 } });
    // Not one of the friend's agent's own sets, only a name among those the other side runs.
    expect(friend.host.list()).toEqual([]);
    expect(friend.host.friendSets()).toEqual(['game']);
    expect(home.host.copies()).toEqual([]);
  });

  it('say false for shared, and true for home, in a script that is not shared', async () => {
    const [home, friend] = makePages();
    connect();
    await (home.host.load({ name: 'game', script: HELLO, vars: { n: 0 } }) as Promise<RuleSetInfo>);
    await live(0.1);
    expect(lines(own(home))).toEqual(['shared false home true peer 0 n 0']);
    expect(own(home)).not.toHaveProperty('shared');
    expect(home.sent).toEqual([]);
    expect(friend.host.copies()).toEqual([]);
  });

  it('send a long script in parts', async () => {
    const [home, friend] = makePages();
    connect();
    const script = `${HELLO}\n// ${'x'.repeat(60_000)}`;
    await load(home, script, { vars: { n: 1 } });
    await live(0.1);
    expect(home.sent.length).toBeGreaterThan(3);
    expect(copy(friend)).toMatchObject({ state: 'running', vars: { hellos: 2 } });
  });

  it('reach a friend who arrives later, and again when they come back', async () => {
    const [home, friend] = makePages();
    await load(home, HELLO, { vars: { n: 1 } });
    await live(0.05);
    expect(home.sent).toEqual([]);
    connect();
    await live(0.1);
    expect(copy(friend)).toMatchObject({ state: 'running' });
    const first = home.sent.length;

    disconnect();
    await live(0.05);
    // What the friend ran of ours is gone with the connection, and we know of no copy.
    expect(friend.host.copies()).toEqual([]);
    expect(own(home)).toMatchObject({ state: 'running', friend_copy: 'none' });

    connect();
    await live(0.1);
    expect(home.sent.length).toBe(2 * first);
    expect(lines(copy(friend))).toEqual(['shared true home false peer 1 n 1']);
    expect(own(home).friend_copy).toBe('running');
  });

  it('end on the friend\'s page when their home unloads, stops or replaces them', async () => {
    const [home, friend] = makePages();
    connect();
    await load(home, HELLO);
    await live(0.1);
    expect(copy(friend)?.state).toBe('running');

    await load(home, 'world.log("second")');
    await live(0.1);
    expect(lines(copy(friend))).toEqual(['second']);
    expect(friend.host.copies()).toHaveLength(1);

    home.host.stop('game');
    expect(friend.host.copies()).toEqual([]);
    expect(own(home).state).toBe('stopped');

    await load(home, 'world.log("third")');
    await live(0.1);
    expect(lines(copy(friend))).toEqual(['third']);
    home.host.unload('game');
    expect(friend.host.copies()).toEqual([]);
    // Nothing is left behind that a later frame could start.
    await live(0.1);
    expect(friend.host.copies()).toEqual([]);
    expect(home.sent.filter((m) => m.type === 'world_script_end')).toHaveLength(3);
  });

  it('can be stopped by the player on whose page the copy runs, which the home side learns', async () => {
    const [home, friend] = makePages();
    connect();
    await load(home, `${HELLO}\nworld.on('rules-copy', ({ data }) => world.log('heard ' + data.name + ' ' + data.on));`);
    await live(0.1);
    friend.host.stopCopy('game');
    await live(0.1);
    expect(copy(friend)).toMatchObject({ state: 'stopped', reason: 'stopped by the player' });
    expect(own(home)).toMatchObject({ state: 'running', friend_copy: 'stopped' });
    expect(lines(own(home)).slice(-3)).toEqual([
      'heard game true',
      'the copy on the friend\'s page stopped: stopped by the player',
      'heard game false',
    ]);
    // A stopped copy does nothing more, and ends for good when its home does.
    friend.host.stopCopy('game');
    home.host.unload('game');
    expect(friend.host.copies()).toEqual([]);
  });

  it('keep to the limits in the copy as at home, and say why the copy stopped', async () => {
    const [home, friend] = makePages();
    connect();
    await load(home, `if (!world.home) world.on('tick', () => { throw new Error('no'); });`);
    await live(1.5);
    expect(copy(friend)).toMatchObject({ state: 'error', reason: expect.stringMatching(/^20 errors in a row/) });
    expect(own(home)).toMatchObject({ state: 'running', friend_copy: 'stopped' });
    expect(lines(own(home)).at(-1)).toMatch(/^the copy on the friend's page stopped: 20 errors in a row/);
  });

  it('are kept apart from the sets of the agent on the page that runs the copy', async () => {
    const [home, friend] = makePages();
    connect();
    await load(home, 'world.log("theirs")');
    await live(0.1);
    // The same name, loaded by the friend's own agent: another set, which replaces nothing.
    await (friend.host.load({ name: 'game', script: 'world.log("mine")' }) as Promise<RuleSetInfo>);
    await live(0.1);
    expect(lines(own(friend))).toEqual(['mine']);
    expect(lines(copy(friend))).toEqual(['theirs']);
    expect(friend.host.unload('game')).toBe(true);
    expect(friend.host.unload('game')).toBe(false);
    friend.host.stop('game');
    expect(copy(friend)?.state).toBe('running');
    // And the other way round: the friend's set of that name going does not end the home one.
    expect(own(home)).toMatchObject({ state: 'running', friend_copy: 'running' });
  });

  it('run at home alone when the friend\'s page is older and drops the messages', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const [home, friend] = makePages({ old: true });
    connect();
    await load(home, HELLO, { vars: { n: 1 } });
    await live(0.1);
    expect(home.sent.length).toBeGreaterThan(0);
    expect(friend.host.copies()).toEqual([]);
    expect(own(home)).toMatchObject({ state: 'running', shared: true, friend_copy: 'none', vars: { hellos: 1 } });
    home.host.unload('game');
    // This is what the page of before did with a type it did not know; this one's store knows the two and says nothing.
    expect(() => friend.store.handleMessage({ type: 'world_script_v2', name: 'game' })).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][1]).toMatch(/unknown world message/);
  });

  it('take nothing on trust from the friend', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const [, friend] = makePages();
    connect();
    const part = (more: object) => friend.host.handleMessage({ type: 'world_script', name: 'game', load: 5, part: 0, parts: 1, text: '{"script":"world.log(1)"}', ...more });
    const text = (script: unknown, vars?: unknown) => JSON.stringify({ script, vars });
    // Each is dealt with, as far as the store is concerned, and none starts anything.
    expect(part({ name: 'Not A Name' })).toBe(true);
    expect(part({ parts: WORLD_SCRIPT_MAX_PARTS + 1 })).toBe(true);
    expect(part({ part: 1 })).toBe(true);
    expect(part({ text: 5 })).toBe(true);
    expect(part({ text: '{' })).toBe(true);
    expect(part({ text: text(5) })).toBe(true);
    expect(part({ text: text('x'.repeat(RULES_MAX_SOURCE_BYTES + 1)) })).toBe(true);
    expect(part({ text: text('world.log(1)', { id: 1 }) })).toBe(true);
    // Parts of two loads mixed, a part twice, and a second part with nothing before it.
    part({ parts: 2, text: '{"script":' });
    part({ parts: 2, part: 1, load: 6, text: '"world.log(1)"}' });
    part({ parts: 2, part: 1, text: '"world.log(1)"}' });
    part({ parts: 3, text: '{"script":' });
    part({ parts: 3, text: '{"script":' });
    part({ parts: 3, part: 2, text: '"world.log(1)"}' });
    expect(friend.host.handleMessage({ type: 'world_script_end', name: 'No' })).toBe(true);
    expect(friend.host.handleMessage({ type: 'world_spawn' })).toBe(false);
    expect(friend.host.handleMessage(null)).toBe(false);
    await live(0.05);
    expect(friend.host.copies()).toEqual([]);
    expect(warn).toHaveBeenCalled();

    // More than a page holds of the friend's: the ninth is not started.
    for (let i = 0; i < 9; i++) part({ name: `s${i}` });
    await live(0.05);
    expect(friend.host.copies().map((s) => s.name)).toEqual(['s0', 's1', 's2', 's3', 's4', 's5', 's6', 's7']);
    // A good one over a running one of the same name takes its place.
    part({ name: 's0', load: 9, text: text('world.log("new")') });
    await live(0.05);
    expect(lines(copy(friend, 's0'))).toEqual(['new']);
  });

  it('go through a live update on either page', async () => {
    const [home, friend] = makePages();
    connect();
    await load(home, `${HELLO}\nworld.on('start', ({ resumed }) => world.log('resumed ' + resumed));`, { vars: { n: 3 } });
    await live(0.1);

    // The friend's page updates itself: the copy starts over there with its variables, and still belongs to the same load.
    const kept = JSON.parse(JSON.stringify(friend.host.snapshot()));
    expect(kept.copies).toHaveLength(1);
    friend.host.dispose();
    const sent = home.sent.length;
    friend.host = createRulesHost({
      store: friend.store,
      drive: () => true,
      players: () => null,
      say: () => undefined,
      createSandbox: createInlineSandbox,
      peerReady: () => peerEngines(friend.store) !== null,
      now: () => clock,
    });
    friend.host.restore(kept);
    await live(0.1);
    expect(lines(copy(friend)).slice(-2)).toEqual(['shared true home false peer 1 n 3', 'resumed true']);
    expect(home.sent.length).toBe(sent);
    friend.host.stopCopy('game');
    expect(own(home).friend_copy).toBe('stopped');

    // The home page updates itself: it is shared again, and the copy starts from the beginning.
    const saved = JSON.parse(JSON.stringify(home.host.snapshot()));
    expect(saved.sets[0].shared).toBe(true);
    home.host.dispose();
    home.host = createRulesHost({
      store: home.store,
      drive: () => true,
      players: () => null,
      say: () => undefined,
      createSandbox: createInlineSandbox,
      peerReady: () => peerEngines(home.store) !== null,
      send: (message) => void friend.host.handleMessage(JSON.parse(JSON.stringify(message))),
      now: () => clock,
    });
    home.host.restore(saved);
    await live(0.1);
    expect(own(home)).toMatchObject({ state: 'running', shared: true, friend_copy: 'running' });
    expect(lines(copy(friend))).toEqual(['shared true home false peer 1 n 3', 'resumed false']);

    // A copy is not carried over to a page that has no friend any more.
    const alone = JSON.parse(JSON.stringify(friend.host.snapshot()));
    disconnect();
    friend.host.dispose();
    friend.host = createRulesHost({
      store: friend.store,
      drive: () => true,
      players: () => null,
      say: () => undefined,
      createSandbox: createInlineSandbox,
      peerReady: () => false,
      now: () => clock,
    });
    friend.host.restore(alone);
    expect(friend.host.copies()).toEqual([]);
  });
});
