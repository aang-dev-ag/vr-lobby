import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { puppetVoiceEvent } from '../puppets/puppetSpeech.ts';
import { WorldError, type EntitySpec, type WorldEvent, type WorldStore } from '../types.ts';
import { createWorldStore } from '../worldStore.ts';
import { createFakeSandboxes, createInlineSandbox } from './fakeSandbox.testhelper.ts';
import { createRulesHost } from './rulesHost.ts';
import type { RuleSetInfo, RulesHost, RulesHostOptions, RulesLoadArgs } from './types.ts';

const BALL: EntitySpec = { id: 'ball', pos: [0, 1, 0], shape: { kind: 'sphere', size: [0.1] }, body: { type: 'dynamic' }, tags: ['ball'] };
const say = (text: string, when: object = { event: 'go' }) => ({ when, do: [{ say: text }] });

let clock = 0;
let store: WorldStore;
let events: Array<WorldEvent & { remote: boolean }>;
let said: string[];
let driven: unknown[];
let peer = false;
const hosts: RulesHost[] = [];

function makeStore(): WorldStore {
  const made = createWorldStore({ localPeerId: 0, engines: () => ['none', 'simple'], send: () => undefined });
  made.subscribe((c) => c.kind === 'event' && events.push({ ...c.event, remote: c.remote }));
  return made;
}

function makeHost(more: Partial<RulesHostOptions> = {}): RulesHost {
  const host = createRulesHost({
    store,
    drive: (...args) => driven.push(args) > 0,
    players: () => ({ local: { peer_id: 0 }, remote: null }),
    say: (text) => said.push(text),
    createSandbox: createInlineSandbox,
    peerReady: () => peer,
    now: () => clock,
    ...more,
  });
  hosts.push(host);
  return host;
}

function frames(host: RulesHost, seconds: number): void {
  for (let i = 0; i < Math.round(seconds * 100); i++) {
    clock += 10;
    host.update(clock);
  }
}

/** Frames, with time in between for scripts, which answer in microtasks here. */
async function live(host: RulesHost, seconds: number): Promise<void> {
  for (let i = 0; i < Math.round(seconds * 100); i++) {
    clock += 10;
    host.update(clock);
    await nextTask();
  }
}

/** A turn of the event loop. Not setTimeout: on Windows a zero timeout takes up to 15 ms, and a test has hundreds of frames. */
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

const table = (host: RulesHost, rules: unknown[], vars?: object, name = 'game'): RuleSetInfo => host.load({ name, rules, vars }) as RuleSetInfo;
const info = (host: RulesHost, name = 'game'): RuleSetInfo => host.list().find((s) => s.name === name)!;
const label = (id: string): string | undefined => store.get(id)?.label?.text;

beforeEach(() => {
  clock = 1000;
  events = [];
  said = [];
  driven = [];
  peer = false;
  store = makeStore();
});
afterEach(() => {
  for (const host of hosts.splice(0)) host.dispose();
  vi.useRealTimers();
});

describe('who is told what a set says', () => {
  const heard: Array<[string, unknown]> = [];
  const listen = (): RulesHost => {
    heard.length = 0;
    return makeHost({ say: (text, about) => heard.push([text, about]) });
  };

  it('is about the thing the event was about, else the set\'s own things, else nothing', () => {
    store.spawn(BALL);
    store.spawn({ id: 'sign', tags: ['g-game'] });
    const host = listen();
    table(host, [say('hit', { event: 'contact' }), say('go')]);
    store.emit({ name: 'contact', id: 'ball', other: 'sign' });
    store.emit({ name: 'go' });
    frames(host, 0.01);
    expect(heard).toEqual([
      ['hit', { things: ['ball'], mine: ['sign'] }],
      ['go', { things: ['sign'] }],
    ]);
    table(host, [say('nowhere')], undefined, 'bare');
    heard.length = 0;
    store.emit({ name: 'go' });
    frames(host, 0.01);
    expect(heard).toContainEqual(['nowhere', undefined]);
  });

  it('is what a script names, or the thing of the event it is answering', async () => {
    store.spawn(BALL);
    store.spawn({ id: 'sign', tags: ['g-game'] });
    const host = listen();
    await host.load({ name: 'game', script: "world.on('go', ({ id }) => { world.say('event'); world.say('named', { at: 'sign' }); });" });
    store.emit({ name: 'go', id: 'ball' });
    await live(host, 0.1);
    expect(heard).toEqual([
      ['event', { things: ['ball'], mine: ['sign'] }],
      ['named', { things: ['sign'], mine: ['sign'] }],
    ]);
  });
});

describe('table rules in the world', () => {
  it('react to an event in the next frame, whichever side it came from', () => {
    store.spawn({ id: 'score', label: { text: '0' } });
    const host = makeHost();
    table(host, [{ when: { event: 'enter', id: 'goal', other_tag: 'ball' }, do: [{ add: { n: 1 } }, { update: { id: 'score', patch: { label: { text: '{n}' } } } }] }], { n: 0 });
    store.spawn(BALL);
    store.emit({ name: 'enter', id: 'goal', other: 'ball' });
    expect(label('score')).toBe('0');
    frames(host, 0.01);
    expect(label('score')).toBe('1');
    store.handleMessage({ type: 'world_event', event: { name: 'enter', id: 'goal', other: 'ball' } });
    frames(host, 0.01);
    expect(label('score')).toBe('2');
    expect(info(host).vars).toEqual({ n: 2 });
  });

  it('knows the tags of a thing that was removed in the same frame', () => {
    const host = makeHost();
    table(host, [say('out', { event: 'leave', other_tag: 'ball' })]);
    store.spawn(BALL);
    store.subscribe((c) => c.kind === 'remove' && store.emit({ name: 'leave', id: 'goal', other: 'ball' }));
    store.remove('ball');
    frames(host, 0.01);
    expect(said).toEqual(['out']);
  });

  it('carries out every action', () => {
    store.spawn(BALL);
    store.spawn({ id: 'old' });
    const host = makeHost();
    table(host, [
      {
        when: { event: 'go' },
        do: [
          { spawn: { id: 'new-1', pos: [1, 1, 1], label: { text: 'hi' } } },
          { remove: 'old' },
          { reset: 'ball' },
          { physics: { engine: 'none', gravity: [0, -1, 0] } },
          { say: 'done' },
          { emit: { name: 'won', id: 'ball', data: { by: 2 } } },
          { play: 'ball' },
          { stop: 'ball' },
        ],
      },
    ]);
    store.update('ball', { pos: [5, 5, 5] });
    const patches: unknown[] = [];
    store.subscribe((c) => c.kind === 'update' && patches.push(c.patch));
    store.emit({ name: 'go' });
    frames(host, 0.01);
    expect(store.get('new-1')!.pos).toEqual([1, 1, 1]);
    expect(store.get('old')).toBeUndefined();
    expect(patches).toEqual([{ pos: [0, 1, 0], rot: [0, 0, 0, 1], linvel: [0, 0, 0], angvel: [0, 0, 0] }]);
    expect(store.physics.engine).toBe('none');
    expect(said).toEqual(['done']);
    expect(events.map((e) => e.name)).toEqual(['rules', 'go', 'won', 'play', 'stop']);
    expect(info(host).log).toEqual([]);
  });

  it('may only use assets the room has, like the agent itself', () => {
    store.spawn({ id: 'lamp' });
    const host = makeHost({
      requireAssets: (change) => {
        if ((change as { model?: unknown }).model) throw new WorldError('not_found', 'there is no such asset');
      },
    });
    const model = { asset: 'f'.repeat(64) };
    table(host, [{ when: { event: 'go' }, do: [{ spawn: { id: 'house', model } }, { update: { id: 'lamp', patch: { model } } }] }]);
    store.emit({ name: 'go' });
    frames(host, 0.01);
    expect(store.get('house')).toBeUndefined();
    expect(store.get('lamp')?.model).toBeUndefined();
    expect(info(host).log.join()).toMatch(/spawn: there is no such asset.*update: there is no such asset/s);
  });

  it('resets what the set spawned to where it spawned it, and refuses what it never knew', () => {
    const host = makeHost();
    expect(() => table(host, [{ when: { event: 'go' }, do: [{ reset: 'ball' }] }])).toThrow(/rules\[0\]\.do\[0\]\.reset: there is no entity "ball"/);
    table(host, [
      { when: { event: 'start' }, do: [{ spawn: BALL }] },
      { when: { event: 'go' }, do: [{ reset: '{id}' }] },
    ]);
    frames(host, 0.01);
    store.update('ball', { pos: [3, 3, 3] });
    store.spawn({ id: 'late' });
    store.emit({ name: 'go', id: 'ball' });
    store.emit({ name: 'go', id: 'late' });
    frames(host, 0.01);
    expect(store.get('ball')!.pos).toEqual([0, 1, 0]);
    expect(info(host).log[0]).toMatch(/rules\[1\]\.do\[0\]\.reset: "late" was not there when the set was loaded/);
  });

  it('logs what fails and goes on, and says a repeated line once', () => {
    const host = makeHost();
    table(host, [{ when: { event: 'go' }, do: [{ remove: 'ghost' }, { say: 'still here' }] }]);
    for (let i = 0; i < 3; i++) store.emit({ name: 'go' });
    frames(host, 0.01);
    expect(said).toHaveLength(3);
    expect(info(host).log).toHaveLength(1);
    expect(info(host).log[0]).toMatch(/do\[0\]\.remove: there is no entity "ghost" \(×3\)/);
  });

  it('keeps the last 100 lines and gives out 30', () => {
    const host = makeHost();
    table(host, [{ when: { event: 'go' }, do: [{ add: { n: 1 } }, { remove: 'g-{n}' }] }], { n: 0 });
    for (let i = 0; i < 150; i++) store.emit({ name: 'go' });
    frames(host, 0.01);
    expect(host.snapshot().sets[0].log).toHaveLength(100);
    expect(info(host).log).toHaveLength(30);
    expect(info(host).log.at(-1)).toContain('g-150');
  });

  it('starts once, and keeps time without catching up after a pause', () => {
    const host = makeHost();
    table(host, [say('go!', { event: 'start' }), say('tick', { event: 'timer', every_s: 0.5 })]);
    frames(host, 2.05);
    expect(said.filter((s) => s === 'go!')).toHaveLength(1);
    expect(said.filter((s) => s === 'tick')).toHaveLength(4);
    clock += 60_000;
    host.update(clock);
    expect(said.filter((s) => s === 'tick')).toHaveLength(5);
    frames(host, 1);
    expect(said.filter((s) => s === 'tick')).toHaveLength(7);
  });

  it('a rule that triggers itself is cut off, and the frame goes on', () => {
    const host = makeHost();
    table(host, [{ when: { event: 'go' }, do: [{ add: { n: 1 } }, { emit: { name: 'go' } }] }], { n: 0 });
    store.emit({ name: 'go' });
    frames(host, 0.01);
    expect(info(host).vars.n).toBe(9); // The event itself and 8 more.
    expect(info(host).log[0]).toMatch(/"go" was not passed on: .*8 deep/);
    frames(host, 1);
    expect(info(host).vars.n).toBe(9);
  });

  it('two sets that fan out end at the call limit', () => {
    const host = makeHost();
    const twice = { when: { event: 'go' }, do: [{ add: { n: 1 } }, { emit: { name: 'go' } }, { emit: { name: 'go' } }] };
    table(host, [twice], { n: 0 }, 'a');
    table(host, [twice], { n: 0 }, 'b');
    store.emit({ name: 'go' });
    const before = performance.now();
    frames(host, 0.01);
    expect(performance.now() - before).toBeLessThan(200);
    expect(events.length).toBeLessThanOrEqual(2 + 1 + 400);
  });

  it('drops calls above 200 a second and says so once', () => {
    const host = makeHost();
    table(host, [{ when: { event: 'go' }, do: Array(16).fill({ say: 'x' }) }]);
    for (let i = 0; i < 20; i++) store.emit({ name: 'go' });
    frames(host, 0.5);
    expect(said).toHaveLength(200);
    expect(info(host).log).toEqual([]);
    frames(host, 0.6);
    expect(info(host).log).toHaveLength(1);
    expect(info(host).log[0]).toMatch(/dropped 120 calls: a set may make 200 a second/);
    store.emit({ name: 'go' });
    frames(host, 0.01);
    expect(said).toHaveLength(216);
  });

  it('does nothing that throws into the frame', () => {
    const host = makeHost({ say: () => { throw new Error('no caption'); } });
    table(host, [say('x')]);
    store.emit({ name: 'go' });
    expect(() => frames(host, 0.01)).not.toThrow();
    expect(info(host).log[0]).toMatch(/no caption/);
  });
});

describe('the host', () => {
  it('refuses what is not a rule set and leaves the running one alone', () => {
    const host = makeHost();
    table(host, [say('x')]);
    const bad: Array<[RulesLoadArgs, RegExp]> = [
      [{ name: 'My Game', rules: [say('x')] }, /name: must be/],
      [{ name: 'game' }, /either "rules" .* or "script"/],
      [{ name: 'game', rules: [say('x')], script: '1' }, /not both/],
      [{ name: 'game', rules: [{}] }, /rules\[0\]/],
      [{ name: 'game', script: '' }, /script: must be JavaScript/],
      [{ name: 'game', script: `//${'x'.repeat(65_536)}` }, /at most 65536/],
      [{ name: 'game', script: '1', vars: [] }, /vars: must be an object/],
    ];
    for (const [args, message] of bad) expect(() => host.load(args), JSON.stringify(args).slice(0, 80)).toThrow(message);
    expect(info(host).state).toBe('running');
  });

  it('replaces, stops, unloads and lists', () => {
    const changes = vi.fn();
    const host = makeHost({ onChange: changes });
    table(host, [say('one')]);
    table(host, [say('two')]);
    store.emit({ name: 'go' });
    frames(host, 0.01);
    expect(said).toEqual(['two']);
    changes.mockClear();
    host.stop('game');
    expect(changes).toHaveBeenCalledTimes(1);
    expect(info(host)).toMatchObject({ kind: 'table', state: 'stopped', reason: 'stopped by the player' });
    store.emit({ name: 'go' });
    frames(host, 0.01);
    expect(said).toEqual(['two']);
    expect(host.unload('game')).toBe(true);
    expect(host.unload('game')).toBe(false);
    expect(host.list()).toEqual([]);
    const notes = events.filter((e) => e.name === 'rules').map((e) => e.data!.on);
    expect(notes).toEqual([true, false, true, false]);
  });

  it('holds 16, and makes room by forgetting one that is over', () => {
    const host = makeHost();
    for (let i = 0; i < 16; i++) table(host, [say('x')], {}, `s${i}`);
    expect(() => table(host, [say('x')], {}, 'one-more')).toThrow(/16 rule sets running \(s0, s1/);
    host.stop('s3');
    table(host, [say('x')], {}, 'one-more');
    expect(host.list().map((s) => s.name)).toEqual([...Array.from({ length: 16 }, (_, i) => `s${i}`).filter((n) => n !== 's3'), 'one-more']);
  });

  it('follows the names of the friend’s sets, and nothing else about them', () => {
    const host = makeHost();
    const tell = (data: object) => store.handleMessage({ type: 'world_event', event: { name: 'rules', data } });
    peer = true;
    frames(host, 0.01);
    tell({ name: 'theirs', on: true });
    tell({ name: '<b>Bad</b>', on: true });
    tell({ name: 'x', on: 'yes' });
    expect(host.friendSets()).toEqual(['theirs']);
    for (let i = 0; i < 20; i++) tell({ name: `n${i}`, on: true });
    expect(host.friendSets()).toHaveLength(16);
    tell({ name: 'theirs', on: false });
    expect(host.friendSets()).not.toContain('theirs');
    expect(host.list()).toEqual([]);
    peer = false;
    frames(host, 0.01);
    expect(host.friendSets()).toEqual([]);
  });

  it('tells a friend who arrives later what is running', () => {
    const host = makeHost();
    table(host, [say('x')]);
    table(host, [say('x')], {}, 'dead');
    host.stop('dead');
    events.length = 0;
    peer = true;
    frames(host, 0.05);
    expect(events).toEqual([{ name: 'rules', data: { name: 'game', on: true }, remote: false }]);
  });

  it('is carried through a live update with its variables and places, without starting over', () => {
    store.spawn(BALL);
    const host = makeHost();
    table(host, [
      { when: { event: 'start' }, do: [{ set: { n: 0 } }] },
      { when: { event: 'go' }, do: [{ add: { n: 1 } }, { reset: 'ball' }] },
    ], { n: 0 });
    table(host, [say('x')], {}, 'dead');
    host.stop('dead');
    store.emit({ name: 'go' });
    frames(host, 0.01);
    store.update('ball', { pos: [4, 4, 4] });
    const saved = JSON.parse(JSON.stringify(host.snapshot()));
    host.dispose();

    const next = makeHost();
    next.restore(saved);
    store.emit({ name: 'go' });
    frames(next, 0.01);
    expect(info(next).vars).toEqual({ n: 2 });
    expect(store.get('ball')!.pos).toEqual([0, 1, 0]);
    expect(info(next, 'dead')).toMatchObject({ state: 'stopped', reason: 'stopped by the player' });
    // The times in the log go on from the first load, as the lines from before are still there.
    frames(next, 2);
    store.remove('ball');
    store.emit({ name: 'go' });
    frames(next, 0.01);
    expect(info(next).log).toEqual([expect.stringMatching(/^\[2\.0s\] .*no entity "ball"/)]);
    next.restore({ sets: [{ ...saved.sets[0], name: 'Not ok' }], friend: [] });
    expect(next.list()).toHaveLength(2);
  });

  it('is silent once disposed', () => {
    const host = makeHost();
    table(host, [say('x')]);
    host.dispose();
    store.emit({ name: 'go' });
    frames(host, 0.1);
    expect(said).toEqual([]);
  });
});

describe('scripts, with their real program and no sandbox', () => {
  const load = (host: RulesHost, script: string, vars?: object, name = 'game') => host.load({ name, script, vars }) as Promise<RuleSetInfo>;

  it('build things, hear events and keep score', async () => {
    const host = makeHost();
    const loaded = await load(host, `
      await world.spawn({ id: 'score', label: { text: '0' } });
      world.on('enter', async ({ id, other }) => {
        if (id !== 'goal') return;
        world.vars.score++;
        await world.update('score', { label: { text: String(world.vars.score) } });
        world.say(other + ' is in, board says ' + world.get('score').label.text);
        world.emit('goal', { id: other, data: { n: world.vars.score } });
      });`, { score: 0 });
    expect(loaded).toMatchObject({ kind: 'script', state: 'running' });
    store.emit({ name: 'enter', id: 'goal', other: 'ball' });
    await live(host, 0.05);
    expect(label('score')).toBe('1');
    expect(said).toEqual(['ball is in, board says 1']);
    expect(events.at(-1)).toMatchObject({ name: 'goal', id: 'ball', data: { n: 1 } });
    expect(info(host).vars).toEqual({ score: 1 });
    expect(info(host).log).toEqual([]);
  });

  it('see the world as it is: spawns, updates, removals and simulated poses', async () => {
    store.spawn(BALL);
    const host = makeHost();
    await load(host, `
      world.on('look', () => world.log(world.entities('ball').map((e) => e.id + '@' + e.pos.join()).join(' '), world.entities().length, world.physics.engine));`);
    const look = async () => { store.emit({ name: 'look' }); await live(host, 0.03); return info(host).log.at(-1)!.replace(/^\[.*?\] /, ''); };
    expect(await look()).toBe('ball@0,1,0 1 box3d');
    store.setPose('ball', [0, 0.5, 0], [0, 0, 0, 1]);
    store.spawn({ ...BALL, id: 'two', pos: [1, 1, 1] });
    store.setPhysics({ engine: 'none', gravity: [0, 0, 0] });
    expect(await look()).toBe('ball@0,0.5,0 two@1,1,1 2 none');
    store.remove('ball');
    expect(await look()).toBe('two@1,1,1 1 none');
    store.clear();
    expect(await look()).toBe(' 0 none');
  });

  it('tick at up to 30 Hz with the time in between, and drive bodies', async () => {
    store.spawn({ id: 'moon', pos: [1, 1, 0] });
    const host = makeHost();
    await load(host, `
      let n = 0, sum = 0;
      world.on('tick', ({ dt, time }) => { n++; sum += dt; world.setPose('moon', [Math.cos(time), 1, 0]); });
      world.on('ask', () => world.log(n, sum.toFixed(2)));`);
    await live(host, 2);
    store.emit({ name: 'ask' });
    await live(host, 0.02);
    const [, n, sum] = /(\d+) ([\d.]+)$/.exec(info(host).log[0])!;
    expect(+n).toBeGreaterThan(55);
    expect(+n).toBeLessThanOrEqual(61);
    expect(+sum).toBeCloseTo(2, 1);
    expect(driven.length).toBeGreaterThan(55);
    expect(driven.at(-1)).toEqual(['moon', [expect.any(Number), 1, 0], [0, 0, 0, 1], 0]);
  });

  it('read back the pose they set, until something else moves the thing', async () => {
    const free = { yes: true };
    store.spawn({ id: 'moon', pos: [0, 1, 0] });
    // As the runtime does: the body itself is always a little behind.
    const host = makeHost({ drive: (id, [x, y, z], rot) => free.yes && (store.setPose(id, [x * 0.9, y, z], rot), true) });
    await load(host, `
      let n = 0;
      world.on('tick', () => { n++; const { pos } = world.get('moon'); world.setPose('moon', [pos[0] + 0.01, pos[1], pos[2]]);
        if (n % 5 === 0) world.update('moon', { label: { text: 'n' + n } }); });
      world.on('ask', () => world.log(world.get('moon').pos[0].toFixed(3), n));`);
    await live(host, 1);
    const ask = async () => { store.emit({ name: 'ask' }); await live(host, 0.01); return /([\d.]+) (\d+)$/.exec(info(host).log.at(-1)!)!.slice(1).map(Number); };
    const [x, n] = await ask();
    expect(n).toBeGreaterThan(25);
    expect(x).toBeCloseTo(n * 0.01, 5);
    // In somebody's hand.
    free.yes = false;
    store.setPose('moon', [5, 1, 0], [0, 0, 0, 1]);
    await live(host, 0.2);
    expect((await ask())[0]).toBeCloseTo(5, 1);
    free.yes = true;
    store.update('moon', { pos: [2, 1, 0] });
    await live(host, 0.1);
    expect((await ask())[0]).toBeCloseTo(2, 1);
  });

  it('move puppets as the one who loaded them, also after a new session', async () => {
    const callers: unknown[] = [];
    const puppet: RulesHostOptions['puppet'] = (_op, _args, caller) => {
      callers.push(caller);
      return true;
    };
    const host = makeHost({ puppet });
    const script = `world.on('go', () => world.puppet.move('scout', [0, 1, 0]));`;
    await host.load({ name: 'mine', script, by: 'acp', convo: 'c2' });
    await host.load({ name: 'yours', script });
    store.emit({ name: 'go' });
    await live(host, 0.05);
    expect(callers).toEqual([{ by: 'acp', convo: 'c2' }, undefined]);

    const saved = JSON.parse(JSON.stringify(host.snapshot()));
    host.dispose();
    callers.length = 0;
    const next = makeHost({ puppet });
    next.restore(saved);
    await live(next, 0.05);
    store.emit({ name: 'go' });
    await live(next, 0.05);
    expect(callers).toEqual([{ by: 'acp', convo: 'c2' }, undefined]);
  });

  it('move puppets, and are told why when that cannot be done', async () => {
    const asked: Array<[string, Record<string, unknown>]> = [];
    const host = makeHost({
      players: () => ({ local: { peer_id: 0 }, remote: null, puppets: [{ id: 'scout', peer_id: 0 }] }),
      puppet: (op, args) => {
        asked.push([op, args]);
        if (op === 'puppet_remove') throw new WorldError('not_found', 'there is no puppet "ghost"');
        return op === 'puppet_spawn' ? { id: args.id } : true;
      },
    });
    await load(host, `
      const made = await world.puppet.spawn({ id: 'scout', pos: [0, 1.4, 1] });
      world.puppet.move(made.id, [1, 1.4, 1], 2);
      world.puppet.look('scout', [0, 1, 0]);
      world.puppet.pose('scout', [2, 1, 2]);
      world.puppet.remove('ghost').catch((err) => world.log('refused', err.message));
      world.on('tick', () => world.log('sees', world.puppets().map((p) => p.id).join()));`);
    await live(host, 0.3);
    expect(asked).toEqual([
      ['puppet_spawn', { id: 'scout', pos: [0, 1.4, 1] }],
      ['puppet_move', { id: 'scout', pos: [1, 1.4, 1], speed: 2 }],
      ['puppet_look', { id: 'scout', at: [0, 1, 0] }],
      ['puppet_pose', { id: 'scout', pos: [2, 1, 2] }],
      ['puppet_remove', { id: 'ghost' }],
    ]);
    expect(info(host).log.join('\n')).toMatch(/refused.*no puppet "ghost"/);
    expect(info(host).log.at(-1)).toMatch(/sees scout/);
  });

  it('hear when a puppet begins and is done speaking, and can wait for it with a timeout', async () => {
    let voice: 'silent' | 'speaking' = 'silent';
    const host = makeHost({
      players: () => ({ local: { peer_id: 0 }, remote: null, puppets: [{ id: 'scout', peer_id: 0, state: 'idle', speaking: voice !== 'silent', voice }] }),
    });
    await load(host, `
      world.players();
      function doneSpeaking(puppet, timeoutS = 120) {
        return new Promise((resolve) => {
          const known = world.puppets().find((p) => p.id === puppet && p.peer_id === world.peerId);
          if (known && !known.speaking) return resolve(true);
          const end = (done) => { off(); clearTimeout(timer); resolve(done); };
          const off = world.on('puppet_voice', ({ data, peer_id }) => {
            if (data.puppet === puppet && peer_id === world.peerId && !data.speaking) end(true);
          });
          const timer = setTimeout(() => end(false), timeoutS * 1000);
        });
      }
      world.on('puppet_voice', async ({ data, peer_id }) => {
        const seen = world.puppets()[0];
        world.log('heard', data.puppet, data.voice, data.speaking, peer_id, 'sees', seen.voice, seen.speaking, seen.state);
        if (!data.speaking) return;
        world.log('waited', await doneSpeaking('scout'));
        world.log('at once', await doneSpeaking('scout'));
      });
      world.on('go', async () => world.log('timed out', await doneSpeaking('ghost', 0.02)));`);
    /** The log without its times. */
    const logged = (): string[] => info(host).log.map((line) => line.replace(/^\[[^\]]*\] /, ''));
    await live(host, 0.05);
    voice = 'speaking';
    store.emit(puppetVoiceEvent('scout', 0, 'speaking'));
    await live(host, 0.05);
    expect(logged()).toEqual(['heard scout speaking true 0 sees speaking true idle']);
    voice = 'silent';
    store.emit(puppetVoiceEvent('scout', 0, 'silent'));
    await live(host, 0.05);
    expect(logged().slice(1)).toEqual(['heard scout silent false 0 sees silent false idle', 'waited true', 'at once true']);
    store.emit({ name: 'go' });
    await live(host, 0.05);
    await new Promise((resolve) => setTimeout(resolve, 60));
    await live(host, 0.05);
    expect(logged().at(-1)).toBe('timed out false');
  });

  it('wait for a hand that takes its time, and do not take a puppet for an entity', async () => {
    let got: (value: unknown) => void = () => undefined;
    const host = makeHost({
      puppet: (op, args) => {
        if (op === 'puppet_grab') return new Promise((resolve) => (got = resolve));
        if (op === 'puppet_release') return Promise.reject(new WorldError('unavailable', 'its hands are empty'));
        return { id: args.id, pos: [0, 1, 0] };
      },
    });
    await load(host, `
      await world.puppet.spawn({ id: 'ann', pos: [0, 1, 0] });
      world.log('entities', world.entities().length);
      world.puppet.release('ann').catch((err) => world.log('refused', err.code));
      world.puppet.grab('ann', 'ball', 'left').then((r) => world.log('has', r.holding));
      world.on('tick', () => world.vars.ticks = (world.vars.ticks ?? 0) + 1);`);
    await live(host, 0.3);
    const log = () => info(host).log.join('\n');
    expect(log()).toMatch(/entities 0/);
    expect(log()).toMatch(/refused unavailable/);
    // The script went on meanwhile.
    expect(log()).not.toMatch(/has/);
    expect(info(host).vars.ticks).toBeGreaterThan(3);
    got({ hand: 'left', holding: 'ball' });
    await live(host, 0.1);
    expect(log()).toMatch(/has ball/);
  });

  it('ask what a puppet perceives, and act on it', async () => {
    const asked: unknown[] = [];
    const host = makeHost({
      puppet: (op, args) => {
        asked.push([op, args]);
        // What it perceives has ids and positions, as entities have: they are not kept as entities.
        return op === 'puppet_sense' ? Promise.resolve({ id: args.id, things: [{ id: 'ball', pos: [1, 1, 0], dist: 1.2, bearing: 90, nearest: { at: [0.5, 1.2, 0], in_s: 0.4 } }], more: 0 }) : true;
      },
    });
    await load(host, `
      const seen = await world.puppet.sense('keeper', { tag: 'ball', radius: 6 });
      const [ball] = seen.things;
      world.log('ball', ball.bearing, 'entities', world.entities().length);
      if (ball.nearest) world.puppet.move('keeper', [ball.nearest.at[0], 1.4, 0]);
      await world.puppet.sense('keeper');`);
    await live(host, 0.1);
    expect(info(host).log.join('\n')).toMatch(/ball 90 entities 0/);
    expect(asked).toEqual([
      ['puppet_sense', { id: 'keeper', question: { tag: 'ball', radius: 6 } }],
      ['puppet_move', { id: 'keeper', pos: [0.5, 1.4, 0] }],
      ['puppet_sense', { id: 'keeper', question: {} }],
    ]);
  });

  it('do not fall back when the worker is slow, nor undo a call that moved the thing', async () => {
    store.spawn({ id: 'moon', pos: [0, 1, 0] });
    // Answers arrive several frames late, as on a busy machine.
    const late: Array<() => void> = [];
    const seen: number[] = [];
    const host = makeHost({
      drive: (id, [x, y, z], rot) => (seen.push(x), store.setPose(id, [x - 0.02, y, z], rot), true),
      createSandbox: (source, events) =>
        createInlineSandbox(source, { ...events, message: (text) => (/"t":"(out|done)"/.test(text) ? late.push(() => events.message(text)) : events.message(text)) }),
    });
    await load(host, `world.on('tick', () => { const { pos } = world.get('moon'); world.setPose('moon', [pos[0] + 0.01, pos[1], pos[2]]); });`);
    const slow = async (): Promise<void> => {
      for (let i = 0; i < 20; i++) {
        await live(host, 0.12);
        late.splice(0).forEach((deliver) => deliver());
      }
    };
    await slow();
    expect(seen.length).toBeGreaterThan(20);
    seen.forEach((x, i) => expect(x).toBeCloseTo((i + 1) * 0.01, 5));
    await live(host, 0.12); // Poses from before the call are on their way now.
    store.update('moon', { pos: [3, 1, 0] });
    seen.length = 0;
    await slow();
    expect(Math.min(...seen)).toBeGreaterThan(3);
  });

  it('have where a thing stood written down as they first move it, not only when the page is left', async () => {
    store.spawn({ id: 'gate', pos: [1, 1, 0] });
    const changes = vi.fn();
    let host!: RulesHost;
    // What the page keeps at each change (rules/keptRules.ts): all there is once the browser is closed without a word.
    let onDisk: unknown[] = [];
    host = makeHost({
      // As in the page: the move shows a little later, so the thing still stands where it stood.
      drive: () => true,
      onChange: () => {
        changes();
        onDisk = host ? (host.snapshot().sets[0]?.rest ?? []) : [];
      },
    });
    await load(host, `world.on('tick', ({ time }) => world.setPose('gate', [1 + Math.sin(time * 3), 1, 0]));`);
    changes.mockClear();
    await live(host, 0.5);
    // Once for the thing, not with every move of it.
    expect(changes).toHaveBeenCalledTimes(1);
    expect(onDisk).toEqual([['gate', [1, 1, 0], [0, 0, 0, 1]]]);
  });

  it('get refusals as errors with the line, and can catch them', async () => {
    const host = makeHost();
    await load(host, `try { await world.spawn({ body: { type: 'dynamic' } }); } catch (e) { world.log(e.code, e.message); }
      world.on('go', () => { undefined.x; });
      world.on('two', async () => { await world.update('ghost', {}); });`);
    store.emit({ name: 'go' });
    store.emit({ name: 'two' });
    await live(host, 0.05);
    const { log } = info(host);
    expect(log[0]).toMatch(/invalid entity: has a body but no shape/);
    expect(log[1]).toMatch(/error: on "go": TypeError: Cannot read properties of undefined/);
    expect(log[2]).toMatch(/error: on "two": WorldError: there is no entity "ghost"/);
  });

  it('stop after 20 errors in a row, but not when something goes well in between', async () => {
    const host = makeHost();
    await load(host, `world.on('bad', () => { throw new Error('oops'); }); world.on('good', () => {});`);
    for (let i = 0; i < 15; i++) store.emit({ name: 'bad' });
    store.emit({ name: 'good' });
    for (let i = 0; i < 15; i++) store.emit({ name: 'bad' });
    await live(host, 0.05);
    expect(info(host).state).toBe('running');
    for (let i = 0; i < 5; i++) store.emit({ name: 'bad' });
    await live(host, 0.05);
    expect(info(host)).toMatchObject({ state: 'error', reason: expect.stringMatching(/20 errors in a row; .*oops/) });
  });

  it('are refused at the load when they do not even start', async () => {
    const host = makeHost();
    await expect(load(host, 'let x = ;')).rejects.toThrow(/the script does not run: SyntaxError/);
    await expect(load(host, 'null.x')).rejects.toThrow(/does not run: TypeError/);
    await expect(load(host, 'await world.remove("ghost")')).rejects.toThrow(/there is no entity/);
    expect(info(host).state).toBe('error');
  });

  it('have variables that only take what can be kept', async () => {
    const host = makeHost();
    await load(host, `
      for (const bad of [{ a: 1 }, NaN, 'x'.repeat(201), undefined]) try { world.vars.a = bad; world.log('took it'); } catch (e) { world.log(e.name); }
      world.vars.a = 5; world.vars.b = 1; delete world.vars.b;`, { b: 2 });
    await live(host, 0.02);
    expect(info(host).vars).toEqual({ a: 5 });
    expect(info(host).log).toHaveLength(1);
    expect(info(host).log[0]).toMatch(/TypeError \(×4\)/);
  });

  /** The batches the page sends a script. */
  function tapped(more: Partial<RulesHostOptions> = {}): { host: RulesHost; batches: Array<{ dt?: number; events: unknown[] }> } {
    const batches: Array<{ dt?: number; events: unknown[] }> = [];
    const host = makeHost({
      ...more,
      createSandbox: (source, on) => {
        const box = createInlineSandbox(source, on);
        return { ...box, post: (text) => (text.startsWith('{"t":"batch"') && batches.push(JSON.parse(text)), box.post(text)) };
      },
    });
    return { host, batches };
  }

  it('send nothing to a script without "tick" while nothing happens, and everything when something does', async () => {
    store.spawn(BALL);
    const players = vi.fn(() => ({ local: { peer_id: 0, n: players.mock.calls.length }, remote: null }));
    const { host, batches } = tapped({ players });
    await load(host, `world.on('go', () => world.log(world.entities().map((e) => e.id + '@' + e.pos[1]).join(), world.players().local.n));`);
    await live(host, 0.3);
    const quiet = async (): Promise<number> => {
      await live(host, 0.2);
      const n = batches.length;
      await live(host, 1);
      return batches.length - n;
    };
    const look = async () => { store.emit({ name: 'go' }); await live(host, 0.1); return info(host).log.at(-1)!.replace(/^\[.*?\] /, ''); };
    expect(await quiet()).toBe(0);
    expect(await look()).toBe('ball@1 1');
    expect(await quiet()).toBe(0);
    store.setPose('ball', [0, 0.5, 0], [0, 0, 0, 1]);
    let n = batches.length;
    await live(host, 0.1);
    expect(batches).toHaveLength(n + 1);
    store.setPose('ball', [0, 0.5, 0], [0, 0, 0, 1]);
    expect(await quiet()).toBe(0);
    store.spawn({ id: 'two', pos: [0, 2, 0] });
    n = batches.length;
    await live(host, 0.1);
    expect(batches).toHaveLength(n + 1);
    const before = players.mock.calls.length;
    await look();
    expect(players.mock.calls.length).toBeGreaterThan(before);
    expect(await look()).toBe(`ball@0.5,two@2 ${players.mock.calls.length}`);
  });

  it('send ticks only while "tick" has a handler, and keep the script\'s clock going without', async () => {
    const { host, batches } = tapped();
    await load(host, `
      let off;
      world.on('on', () => { off = world.on('tick', ({ time }) => world.vars.time = time); });
      world.on('off', () => { off(); off(); });`);
    await live(host, 1);
    expect(batches.length).toBeLessThanOrEqual(2);
    store.emit({ name: 'on' });
    await live(host, 1);
    expect(batches.length).toBeGreaterThan(25);
    expect(info(host).vars.time).toBeGreaterThan(1.8);
    store.emit({ name: 'off' });
    await live(host, 0.2);
    const n = batches.length;
    await live(host, 1);
    expect(batches).toHaveLength(n);
  });

  it('compare the poses only when the world says one may have changed', async () => {
    store.spawn(BALL);
    const entities = vi.spyOn(store, 'entities');
    const { host, batches } = tapped();
    await load(host, `world.on('tick', () => {});`);
    await live(host, 0.3);
    entities.mockClear();
    const n = batches.length;
    await live(host, 1);
    expect(batches.length - n).toBeGreaterThan(25);
    expect(entities).not.toHaveBeenCalled();
    store.setPose('ball', [0, 0.5, 0], [0, 0, 0, 1]);
    await live(host, 0.1);
    expect(entities).toHaveBeenCalledTimes(1);
  });

  it('learn where a body went after they stopped driving it, without "tick"', async () => {
    store.spawn({ id: 'moon', pos: [0, 1, 0] });
    // As the runtime does: the body itself ends up a little off.
    const { host } = tapped({ drive: (id, [x, y, z], rot) => (store.setPose(id, [x * 0.9, y, z], rot), true) });
    await load(host, `
      world.on('push', () => world.setPose('moon', [1, 1, 0]));
      world.on('ask', () => world.log(world.get('moon').pos[0]));`);
    await live(host, 0.3);
    store.emit({ name: 'push' });
    await live(host, 0.5);
    store.emit({ name: 'ask' });
    await live(host, 0.1);
    expect(info(host).log.at(-1)).toMatch(/ 0\.9$/);
  });

  it('see the players once they ask', async () => {
    const players = vi.fn(() => ({ local: { peer_id: 0, n: players.mock.calls.length }, remote: null }));
    const host = makeHost({ players });
    await load(host, `world.on('tick', () => {}); world.on('go', () => world.log(world.players().local.n));`);
    await live(host, 0.3);
    expect(players).toHaveBeenCalledTimes(1);
    store.emit({ name: 'go' });
    await live(host, 0.3);
    store.emit({ name: 'go' });
    await live(host, 0.05);
    expect(players.mock.calls.length).toBeGreaterThan(5);
    expect(Number(/(\d+)$/.exec(info(host).log.at(-1)!)![1])).toBeGreaterThan(5);
  });

  it('start again after a live update with their variables, and know it', async () => {
    const script = `world.on('start', ({ resumed }) => { world.vars.runs++; world.log('resumed', resumed); });`;
    const host = makeHost();
    await load(host, script, { runs: 0 });
    await live(host, 0.05);
    const saved = JSON.parse(JSON.stringify(host.snapshot()));
    host.dispose();
    const next = makeHost();
    next.restore(saved);
    await live(next, 0.05);
    expect(info(next)).toMatchObject({ state: 'running', vars: { runs: 2 } });
    expect(info(next).log.map((l) => l.replace(/^\[.*?\] /, ''))).toEqual(['resumed false', 'resumed true']);
  });
});

describe('the script protocol, with the test as the script', () => {
  function begin(vars: object = {}): { host: RulesHost; box: ReturnType<typeof createFakeSandboxes>['all'][0]; loaded: Promise<RuleSetInfo> } {
    vi.useFakeTimers();
    const { create, all } = createFakeSandboxes();
    const host = makeHost({ createSandbox: create });
    const loaded = host.load({ name: 'game', script: 'x', vars }) as Promise<RuleSetInfo>;
    loaded.catch(() => undefined);
    return { host, box: all[0], loaded };
  }
  function pass(ms: number): void {
    for (let t = 0; t < ms; t += 100) {
      clock += 100;
      vi.advanceTimersByTime(100);
    }
  }

  it('sends the world, then the start, and waits for a slow script', () => {
    store.spawn(BALL);
    const { host, box } = begin({ n: 1 });
    expect(box.received).toEqual([]);
    box.say({ t: 'up' });
    expect(box.received[0]).toMatchObject({ t: 'init', peer_id: 0, vars: { n: 1 }, entities: [{ id: 'ball' }] });
    frames(host, 0.1);
    expect(box.received).toHaveLength(1);
    box.say({ t: 'out', tick: true });
    box.say({ t: 'ready' });
    frames(host, 1);
    // Two batches unanswered: the rest has to wait.
    expect(box.received).toHaveLength(3);
    expect(box.received[1].events).toEqual([{ name: 'start', resumed: false }]);
    for (let i = 0; i < 1100; i++) {
      store.emit({ name: 'x' });
      if (i % 400 === 0) frames(host, 0.01);
    }
    box.say({ t: 'done', n: 2 });
    frames(host, 0.1);
    expect(box.received).toHaveLength(5);
    expect(box.received[3].events).toHaveLength(1000);
    expect(box.received[3].dt).toBeGreaterThan(0.9);
    expect(info(host).log[0]).toMatch(/missed \d+ events/);
  });

  it('stops a script that does not answer, and only then', async () => {
    const { host, box, loaded } = begin();
    box.say({ t: 'up' });
    box.say({ t: 'ready' });
    await loaded;
    pass(600);
    const pings = () => box.received.filter((m) => m.t === 'ping');
    box.say({ t: 'pong', k: pings()[0].k });
    pass(1000);
    expect(info(host).state).toBe('running');
    // An answer that was made up does not count.
    box.say({ t: 'pong', k: 'guess' });
    pass(2500);
    expect(info(host)).toMatchObject({ state: 'error', reason: expect.stringMatching(/did not answer for 2 s/) });
    expect(box.closed).toBe(true);
  });

  it('does not blame the script when the page itself stood still', () => {
    const { host, box } = begin();
    box.say({ t: 'up' });
    box.say({ t: 'ready' });
    pass(500);
    clock += 30_000;
    vi.advanceTimersByTime(500);
    expect(info(host).state).toBe('running');
    box.say({ t: 'pong', k: box.received.find((m) => m.t === 'ping').k });
    pass(1000);
    expect(info(host).state).toBe('running');
  });

  it('refuses the load of a script that never gets going', async () => {
    const { box, loaded } = begin();
    box.say({ t: 'up' });
    pass(3000);
    await expect(loaded).rejects.toThrow(/endless loop/);
    const stuck = begin();
    pass(16_000);
    await expect(stuck.loaded).rejects.toThrow(/sandbox did not start/);
  });

  it('takes nothing on trust', () => {
    store.spawn(BALL);
    const { host, box } = begin();
    box.say({ t: 'up' });
    box.say({ t: 'ready' });
    const before = JSON.stringify([...store.entities()]);
    for (const junk of [
      'not json', '[]', 'null', '"x"',
      { t: 'out', calls: 'x' }, { t: 'out', calls: [null, 1, ['a', 'spawn', {}]] },
      { t: 'out', poses: { ball: 'x', other: [1, 2], third: [1, 2, 3, 4, 5, 6, null] } },
      { t: 'out', log: 'x' }, { t: 'done', n: 99 }, { t: 'done', n: 'x' }, { t: 'pong' }, { t: 'nope' }, { t: 'error' },
    ]) {
      expect(() => box.say(junk as object)).not.toThrow();
    }
    expect(JSON.stringify([...store.entities()])).toBe(before);
    expect(driven).toEqual([]);

    box.say({ t: 'out', calls: [[1, 'clear', {}], [2, 'reset', { id: 'ball' }], [3, 'update', { id: 'ball', patch: { pos: [99, 0, 0] } }], [4, 'emit', { event: { name: 'rules' } }], [5, 'say', { text: '' }], [6, 'constructor', {}]] });
    const { results } = box.received.at(-1);
    expect(results.map((r: any[]) => r[1])).toEqual([false, false, false, false, false, false]);
    expect(results[2][2].message).toMatch(/patch\.pos\[0\]/);
    expect(store.size).toBe(1);
    box.say({ t: 'out', vars: { ['x'.repeat(60)]: 1 } });
    box.say({ t: 'out', vars: { a: 'x'.repeat(500) } });
    expect(info(host).vars).toEqual({});
  });

  it('refuses calls above 200 a second, each with an answer', () => {
    const { host, box } = begin();
    box.say({ t: 'up' });
    box.say({ t: 'out', calls: Array.from({ length: 250 }, (_, i) => [i, 'say', { text: 'x' }]) });
    expect(said).toHaveLength(200);
    expect(box.received.at(-1).results[249]).toEqual([249, false, { code: 'limit', message: expect.stringMatching(/200 calls in a second/) }]);
    frames(host, 1.1);
    expect(info(host).log[0]).toMatch(/dropped 50 calls/);
  });

  it('makes and removes many things for one call, up to the first that is refused', () => {
    const { host, box } = begin();
    box.say({ t: 'up' });
    const specs = Array.from({ length: 300 }, (_, i) => ({ id: `m${i}`, pos: [0, i / 100, 0] }));
    box.say({ t: 'out', calls: [[1, 'spawn_many', { specs }], [2, 'remove_many', { ids: ['m0', 'm1'] }], [3, 'spawn_many', { specs: [{ id: 'last' }, { id: 'm5' }, { id: 'never' }] }], [4, 'remove_many', { ids: new Array(501).fill('m9') }]] });
    const { results } = box.received.at(-1);
    expect(results.slice(0, 2)).toEqual([[1, true, 300], [2, true, 2]]);
    expect(results[2]).toMatchObject([3, false, { code: 'exists' }]);
    expect(results[3]).toMatchObject([4, false, { code: 'invalid' }]);
    expect([store.get('m0'), store.get('never')]).toEqual([undefined, undefined]);
    expect(store.get('m2') && store.get('last') && store.get('m9')).toBeTruthy();
    expect(info(host).log).toEqual([]);
  });

  it('ends the sandbox on stop, replacement, unload, failure and page end', () => {
    vi.useFakeTimers();
    const { create, all } = createFakeSandboxes();
    const host = makeHost({ createSandbox: create });
    const again = () => void (host.load({ name: 'game', script: 'x' }) as Promise<unknown>).catch(() => undefined);
    again();
    host.stop('game');
    again();
    again();
    host.unload('game');
    again();
    all[3].fail('SyntaxError: x');
    expect(info(host)).toMatchObject({ state: 'error', reason: 'SyntaxError: x' });
    again();
    host.dispose();
    expect(all.map((b) => b.closed)).toEqual([true, true, true, true, true]);
    all[4].say({ t: 'out', calls: [[1, 'say', { text: 'from beyond' }]] });
    expect(said).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
