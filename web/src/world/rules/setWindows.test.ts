import { afterEach, describe, expect, it } from 'vitest';
import { WorldError, type WorldStore } from '../types.ts';
import { createWorldStore } from '../worldStore.ts';
import { createInlineSandbox } from './fakeSandbox.testhelper.ts';
import { createRulesHost } from './rulesHost.ts';
import { createSavedGames } from './savedGames.ts';
import { WINDOW_CALLS_PER_SEC, createSetWindows, type WindowSet } from './setWindows.ts';
import type { RulesHost, RulesHostOptions } from './types.ts';

/** A turn of the event loop, in which scripts and windows answer. */
const turn = (): Promise<void> =>
  new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(0);
  });

/** The room's windows, as far as a set can tell. */
function room() {
  const open = new Map<string, Record<string, unknown>>();
  const window: NonNullable<RulesHostOptions['window']> = async (op, args) => {
    const id = String(args.id);
    if (op === 'window_show') open.set(id, args);
    else if (!open.has(id)) throw new WorldError('not_found', `there is no window "${id}"`);
    else if (op === 'window_close') open.delete(id);
    else open.set(id, { ...open.get(id), patched: args.code });
    return op === 'window_close' ? { closed: [id] } : { id, problems: [] };
  };
  return { open, window };
}

let host: RulesHost | null = null;
let clock = 0;
afterEach(() => host?.dispose());

function setUp(window: RulesHostOptions['window']): { host: RulesHost; store: WorldStore; live: () => Promise<void> } {
  const store = createWorldStore({ localPeerId: 0, engines: () => ['none'], send: () => undefined });
  const made = createRulesHost({
    store, drive: () => true, players: () => null, say: () => undefined, createSandbox: createInlineSandbox, peerReady: () => false, now: () => clock, ...(window ? { window } : {}),
  });
  host = made;
  const live = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) {
      made.update((clock += 50));
      await turn();
    }
  };
  return { host: made, store, live };
}

const SCRIPT = `
  world.on('start', async () => { await world.window.show('desk', 'one', { on: 'bench' }); });
  world.on('go', async () => {
    world.log((await world.window.patch('desk', 'two').catch((e) => e.code))?.id ?? 'closed by the player');
  });`;

describe("a script's windows", () => {
  it('open with it, change by an event, and close with it', async () => {
    const { open, window } = room();
    const { host, store, live } = setUp(window);
    await host.load({ name: 'arch', script: SCRIPT, by: 'a1' });
    await live();
    expect(open.get('desk')).toEqual({ id: 'desk', code: 'one', on: 'bench', by: 'a1' });
    store.emit({ name: 'go' }, true);
    await live();
    expect(open.get('desk')).toMatchObject({ patched: 'two' });
    open.delete('desk'); // The player closes it: the script is told, and nothing breaks.
    store.emit({ name: 'go' }, true);
    await live();
    expect(host.list()[0]!.log.at(-1)).toContain('closed by the player');
    expect(open.size).toBe(0);
    await host.load({ name: 'arch', script: SCRIPT });
    await live();
    expect(open.size).toBe(1);
    host.unload('arch');
    await turn();
    expect(open.size).toBe(0);
  });

  it('come back with a saved game, and go when the player puts it away', async () => {
    const { open, window } = room();
    const { host, store, live } = setUp(window);
    const kept = new Map<string, string>();
    const games = createSavedGames({
      storage: { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => void kept.set(k, v) },
      rules: () => host, store, assets: { put: async () => null, read: async () => null, meta: () => null }, say: () => undefined,
    });
    await games.load({ name: 'arch', script: SCRIPT, save: { title: 'Arch' } });
    await live();
    await games.toggle('arch');
    await turn();
    expect(open.size).toBe(0);
    await games.toggle('arch');
    await live();
    expect([...open.keys()]).toEqual(['desk']);
  });

  it('are refused where the page has none', async () => {
    const { host, live } = setUp(undefined);
    await host.load({ name: 'arch', script: "world.on('start', () => world.window.show('desk', 'x').catch((e) => world.log(e.code)));" });
    await live();
    expect(host.list()[0]!.log.join()).toContain('unavailable');
  });
});

describe('createSetWindows', () => {
  const set = (name: string, more: Partial<WindowSet> = {}): WindowSet => ({ name, state: 'running', home: true, ...more });

  it("opens nothing twice: the calls of a friend's copy succeed, and the window is the home page's", async () => {
    const { open, window } = room();
    const windows = createSetWindows(window, () => 0);
    const copy = set('theirs', { home: false });
    await expect(windows.act(copy, 'window_show', { id: 'w', code: 'x' })).resolves.toEqual({ id: 'w', problems: [] });
    await expect(windows.act(copy, 'window_patch', { id: 'w', code: 'y' })).resolves.toEqual({ id: 'w', problems: [] });
    await expect(windows.act(copy, 'window_close', { id: 'w' })).resolves.toEqual({ closed: ['w'] });
    expect(open.size).toBe(0);
  });

  it("lets no set touch another's", async () => {
    const { open, window } = room();
    const windows = createSetWindows(window, () => 0);
    await windows.act(set('mine'), 'window_show', { id: 'w', code: 'x' });
    for (const op of ['window_show', 'window_patch', 'window_close'] as const) await expect(windows.act(set('other'), op, { id: 'w', code: 'y' })).rejects.toMatchObject({ code: 'invalid' });
    await expect(windows.act(set('other'), 'window_close', { id: 'an-agents' })).rejects.toMatchObject({ code: 'not_found' });
    expect(open.get('w')).toMatchObject({ code: 'x' });
  });

  it('allows so many calls a second', async () => {
    let now = 0;
    const windows = createSetWindows(room().window, () => now);
    const mine = set('mine');
    for (let i = 0; i < WINDOW_CALLS_PER_SEC; i++) await windows.act(mine, 'window_show', { id: 'w', code: 'x' });
    await expect(windows.act(mine, 'window_show', { id: 'w', code: 'x' })).rejects.toMatchObject({ code: 'limit' });
    now = 1000;
    await windows.act(mine, 'window_show', { id: 'w', code: 'x' });
  });

  it('closes a window that comes up only after its set has ended', async () => {
    const { open, window } = room();
    let ready = (): void => undefined;
    const fetched = new Promise<void>((resolve) => (ready = resolve));
    const windows = createSetWindows(async (op, args) => (op === 'window_show' ? fetched.then(() => window(op, args)) : window(op, args)), () => 0);
    const mine = set('mine');
    const shown = windows.act(mine, 'window_show', { id: 'w', code: 'x' });
    mine.state = 'stopped';
    windows.end(mine);
    ready();
    await shown;
    await turn();
    expect(open.size).toBe(0);
  });

  it('forwards billboard when given and omits it otherwise', async () => {
    const { open, window } = room();
    const windows = createSetWindows(window, () => 0);
    const mine = set('mine');
    await windows.act(mine, 'window_show', { id: 'fixed', code: 'x', on: 'bench' });
    expect(open.get('fixed')).toEqual({ id: 'fixed', code: 'x', on: 'bench' });
    expect('billboard' in open.get('fixed')!).toBe(false);
    await windows.act(mine, 'window_show', { id: 'turn', code: 'x', on: 'bench', billboard: true });
    expect(open.get('turn')).toEqual({ id: 'turn', code: 'x', on: 'bench', billboard: true });
  });
});
