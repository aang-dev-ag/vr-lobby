import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryBackend } from '../../store/db.ts';
import { openKept } from '../../store/kept.ts';
import type { WorldStore } from '../types.ts';
import { createWorldStore } from '../worldStore.ts';
import { createFakeSandboxes } from './fakeSandbox.testhelper.ts';
import { KEPT_RULES_KEY, keepRules, readKeptRules } from './keptRules.ts';
import { createRulesHost } from './rulesHost.ts';
import { createSavedGames } from './savedGames.ts';
import type { RuleSetInfo, RulesHost } from './types.ts';

type Keys = Pick<Storage, 'getItem' | 'setItem'>;

let clock = 0;
let store: WorldStore;
let said: string[];
let boxes: ReturnType<typeof createFakeSandboxes>;
const hosts: RulesHost[] = [];

function mapKeys(): Keys & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (key) => data.get(key) ?? null, setItem: (key, value) => void data.set(key, value) };
}

/** A page as `main.ts` puts it together: a host that keeps its sets, with what a page before it kept. */
function page(keys: Keys, how: 'reloaded' | 'forgets' = 'reloaded'): RulesHost {
  const host: RulesHost = createRulesHost({
    store,
    drive: () => true,
    players: () => ({ local: { peer_id: 0 }, remote: null }),
    say: (text) => said.push(text),
    createSandbox: boxes.create,
    peerReady: () => false,
    now: () => clock,
    onChange: () => keepRules(keys, host),
  });
  hosts.push(host);
  const kept = how === 'reloaded' ? readKeptRules(keys) : undefined;
  if (kept) host.restore(kept, { reloaded: true });
  return host;
}

/** The page is closed, as a reload does it: nothing is said to anybody. */
function leave(host: RulesHost, keys: Keys): void {
  keepRules(keys, host);
  host.dispose();
  // What `beforeunload` did must not be undone by `pagehide`, which comes after it.
  keepRules(keys, host);
}

/** The newest script answers as one that runs. */
function runs(): (typeof boxes.all)[number] {
  const box = boxes.all[boxes.all.length - 1];
  box.say({ t: 'up' });
  box.say({ t: 'ready' });
  return box;
}

/** Time passes, with the timer that looks after the scripts. */
function pass(ms: number): void {
  for (let i = 0; i < ms / 100; i++) {
    clock += 100;
    for (const host of hosts) host.update(clock);
  }
}

const states = (host: RulesHost): Record<string, string> => Object.fromEntries(host.list().map((set) => [set.name, set.state]));
const RULES = [{ when: { event: 'go' }, do: [{ say: 'went' }] }];

beforeEach(() => {
  clock = 1000;
  said = [];
  boxes = createFakeSandboxes();
  store = createWorldStore({ localPeerId: 0, engines: () => ['none', 'simple'], send: () => undefined });
});
afterEach(() => {
  for (const host of hosts.splice(0)) host.dispose();
});

describe('rule sets over a reload of the page', () => {
  it('are gone without what the browser kept, which is what the players saw', async () => {
    const keys = mapKeys();
    const before = page(keys);
    const loaded = before.load({ name: 'work-desk', script: 'world.on("tick", () => {})' });
    runs();
    await loaded;
    leave(before, keys);
    expect(page(keys, 'forgets').list()).toEqual([]);
    expect(states(page(keys))).toEqual({ 'work-desk': 'running' });
  });

  it('run again: a table with its variables, a script from its start and told that it is resumed', async () => {
    const keys = mapKeys();
    const before = page(keys);
    void before.load({ name: 'table', rules: [{ when: { event: 'go' }, do: [{ add: { n: 1 } }, { say: 'n is {n}' }] }], vars: { n: 0 } });
    const loaded = before.load({ name: 'desk', script: 'world.say("hi")', vars: { lamp: true }, by: 'acp', convo: 'c1' });
    runs();
    await loaded;
    store.emit({ name: 'go' });
    pass(100);
    expect(said).toEqual(['n is 1']);
    leave(before, keys);

    const after = page(keys);
    expect(states(after)).toEqual({ table: 'running', desk: 'running' });
    expect(boxes.all).toHaveLength(2);
    const box = runs();
    expect(box.received.find((m) => m.t === 'init').vars).toEqual({ lamp: true });
    pass(100);
    expect(box.received.flatMap((m) => m.events ?? [])).toContainEqual({ name: 'start', resumed: true });
    store.emit({ name: 'go' });
    pass(100);
    expect(said).toEqual(['n is 1', 'n is 2']);
    expect(after.snapshot().sets.find((set) => set.name === 'desk')?.by).toEqual({ by: 'acp', convo: 'c1' });
  });

  it('stay off when the player stopped or unloaded them', async () => {
    const keys = mapKeys();
    const before = page(keys);
    void before.load({ name: 'stopped', rules: RULES });
    void before.load({ name: 'unloaded', rules: RULES });
    void before.load({ name: 'on', rules: RULES });
    before.stop('stopped');
    before.unload('unloaded');
    leave(before, keys);
    const after = page(keys);
    expect(states(after)).toEqual({ stopped: 'stopped', on: 'running' });
    expect(after.list()[0].reason).toBe('stopped by the player');
  });

  it('start a script that stopped with an error once more, and say so when it stops again', async () => {
    const keys = mapKeys();
    const first = page(keys);
    const loaded = first.load({ name: 'work-desk', script: 'for (;;) {}' });
    runs();
    await loaded;
    boxes.all[0].fail('it did not answer for 2 s, as if in an endless loop, and was stopped');
    expect(states(first)).toEqual({ 'work-desk': 'error' });
    leave(first, keys);

    // Once more: the error may have been that of a slow moment.
    const second = page(keys);
    expect(boxes.all).toHaveLength(2);
    expect(states(second)).toEqual({ 'work-desk': 'running' });
    expect(second.list()[0].log.join('\n')).toMatch(/started once more after the page was reloaded; it had stopped: it did not answer for 2 s/);
    runs();
    expect(said).toEqual([]);
    boxes.all[1].fail('it did not answer again');
    expect(second.list()[0]).toMatchObject({ state: 'error', reason: 'it did not answer again' });
    expect(said).toEqual(['work-desk was started again after the page reloaded, and stopped again: it did not answer again']);
    leave(second, keys);

    // Not a second time: it comes back as it was, with its error to read.
    const third = page(keys);
    expect(boxes.all).toHaveLength(2);
    expect(third.list()[0]).toMatchObject({ state: 'error', reason: 'it did not answer again' });
    leave(third, keys);
    expect(states(page(keys))).toEqual({ 'work-desk': 'error' });
    expect(boxes.all).toHaveLength(2);
  });

  it('start a script that was started once more and went well like any other', async () => {
    const keys = mapKeys();
    const first = page(keys);
    void Promise.resolve(first.load({ name: 'desk', script: 'x' })).catch(() => undefined);
    boxes.all[0].fail('line 1: slow');
    leave(first, keys);
    const second = page(keys);
    runs();
    leave(second, keys);
    expect(states(page(keys))).toEqual({ desk: 'running' });
    expect(boxes.all).toHaveLength(3);
  });

  it('leave an error as it is over a live update, which hands the sets over itself', async () => {
    const keys = mapKeys();
    const old = page(keys);
    void Promise.resolve(old.load({ name: 'desk', script: 'x' })).catch(() => undefined);
    boxes.all[0].fail('line 1: broken');
    const handed = JSON.parse(JSON.stringify(old.snapshot()));
    old.dispose();
    const next = page(mapKeys(), 'forgets');
    next.restore(handed);
    expect(next.list()[0]).toMatchObject({ state: 'error', reason: 'line 1: broken' });
    expect(boxes.all).toHaveLength(1);
  });

  it('are kept one record a set, and one that is unloaded is no longer kept', async () => {
    const { keys, store: kept } = await openKept({ backend: async () => memoryBackend(), old: null });
    const before = page(keys);
    void before.load({ name: 'a', rules: RULES });
    void before.load({ name: 'b', rules: RULES });
    const records = async (): Promise<string[]> => {
      await kept.stored();
      return (await kept.backend.ofKind('records', 'ruleSet')).map(([id]) => id);
    };
    expect(await records()).toEqual(['a', 'b']);
    before.unload('a');
    expect(await records()).toEqual(['b']);
    leave(before, keys);
    expect(await records()).toEqual(['b']);
    expect(states(page(keys))).toEqual({ b: 'running' });
  });

  it('are written again only when something about them changed', () => {
    const keys = mapKeys();
    const host = page(keys);
    void host.load({ name: 'a', rules: RULES });
    const first = keys.data.get(KEPT_RULES_KEY);
    pass(300);
    keepRules(keys, host, Date.now() + 300);
    expect(keys.data.get(KEPT_RULES_KEY)).toBe(first);
  });

  it('drop what cannot be read, and never throw', () => {
    const good = { name: 'a', kind: 'table', state: 'running', rules: RULES, first_vars: {}, vars: {}, poses: [], log: [], loaded_at: 5 };
    const read = (value: string | null) => readKeptRules({ getItem: () => value }, 1005);
    expect(read(null)).toBeUndefined();
    expect(read('{')).toBeUndefined();
    expect(read('{"sets":1}')).toBeUndefined();
    expect(read(JSON.stringify([null, 3, { ...good, state: 'odd' }, { ...good, poses: [[1]] }, { ...good, kind: 'script' }]))).toBeUndefined();
    expect(read(JSON.stringify([good, { ...good, name: 'Not ok' }]))?.sets.map((set) => [set.name, set.age_ms])).toEqual([['a', 1000], ['Not ok', 1000]]);
    // The host checks the rest: a name it would not load is left out there.
    const host = page(mapKeys(), 'forgets');
    host.restore(read(JSON.stringify([good, { ...good, name: 'Not ok' }]))!, { reloaded: true });
    expect(states(host)).toEqual({ a: 'running' });
    expect(() => readKeptRules({ getItem: () => { throw new Error('no storage'); } })).not.toThrow();
    expect(() => keepRules({ setItem: () => { throw new Error('full'); } }, host)).not.toThrow();
  });
});

describe('a saved game over a reload of the page', () => {
  /** The wrist menu's games with the page's host, as `main.ts` puts them together. */
  function games(keys: Keys, host: () => RulesHost) {
    return createSavedGames({
      storage: keys,
      rules: host,
      store: { entities: () => store.entities(), remove: (id) => store.remove(id) },
      assets: { put: async () => undefined, read: async () => null, meta: () => null },
      say: (text) => said.push(text),
    });
  }

  it('is on again when it was on, loaded once, and can be put away as before', async () => {
    const keys = mapKeys();
    let host = page(keys);
    const menu = games(keys, () => host);
    const saving = menu.load({ name: 'work-desk', script: 'world.say("desk")', save: { title: 'Work desk', tag: 'desk' } });
    await Promise.resolve();
    runs();
    expect(((await saving) as RuleSetInfo).state).toBe('running');
    await menu.load({ name: 'redneck-golf', rules: RULES, save: { title: 'Redneck Golf' } });
    expect(menu.list().map((game) => [game.name, game.running])).toEqual([['work-desk', true], ['redneck-golf', true]]);
    leave(host, keys);

    host = page(keys);
    const after = games(keys, () => host);
    runs();
    expect(after.list().map((game) => [game.name, game.running])).toEqual([['work-desk', true], ['redneck-golf', true]]);
    expect(host.list()).toHaveLength(2);
    expect(boxes.all).toHaveLength(2);

    // Put away by the player: off, and off after the next reload too.
    await after.toggle('redneck-golf');
    leave(host, keys);
    host = page(keys);
    expect(games(keys, () => host).list().map((game) => [game.name, game.running])).toEqual([['work-desk', true], ['redneck-golf', false]]);
  });
});
