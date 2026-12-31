/**
 * The watchdog stops a script that is in an endless loop, and only that: not one that looks silent because the
 * page, the browser or the computer was slow. Each kind of stall is played here with the test as the script.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorldStore } from '../types.ts';
import { createWorldStore } from '../worldStore.ts';
import { createFakeSandboxes, createInlineSandbox } from './fakeSandbox.testhelper.ts';
import { createRulesHost } from './rulesHost.ts';
import { buildWorkerSource } from './scriptSource.ts';
import type { RuleSetInfo, RulesHost } from './types.ts';

type Box = ReturnType<typeof createFakeSandboxes>['all'][0];

let clock = 0;
let store: WorldStore;
let said: string[];
let boxes: ReturnType<typeof createFakeSandboxes>;
let controls: ReturnType<typeof createFakeSandboxes>;
let hidden = false;
let host: RulesHost;
/** Sandboxes that answer the watchdog by themselves, as a healthy script does. */
let healthy: Set<Box>;
/** The sandbox with no script in it answers too, as on a computer that is not too busy. */
let controlFine = false;

beforeEach(() => {
  vi.useFakeTimers();
  clock = 0;
  said = [];
  hidden = false;
  healthy = new Set();
  controlFine = false;
  boxes = createFakeSandboxes();
  controls = createFakeSandboxes();
  store = createWorldStore({ localPeerId: 0, engines: () => ['none', 'simple'], send: () => undefined });
  host = makeHost();
});

afterEach(() => {
  host.dispose();
  vi.useRealTimers();
});

function makeHost(withControl = true): RulesHost {
  return createRulesHost({
    store,
    drive: () => true,
    players: () => null,
    say: (text) => said.push(text),
    createSandbox: boxes.create,
    ...(withControl ? { createControl: controls.create } : {}),
    hidden: () => hidden,
    peerReady: () => false,
    now: () => clock,
  });
}

/** Loads a script that got going. */
function load(name: string): Box {
  void (host.load({ name, script: 'x' }) as Promise<RuleSetInfo>).catch(() => undefined);
  const box = boxes.all[boxes.all.length - 1];
  box.say({ t: 'up' });
  box.say({ t: 'ready' });
  return box;
}

/** Answers what the watchdog asked and has not been answered yet. */
function answer(box: Box): void {
  const asked = box.received.filter((m) => m.t === 'ping');
  if (asked.length > 0) box.say({ t: 'pong', k: asked[asked.length - 1].k });
}

/** Time in which the page runs as it should: its timer on time, the healthy sandboxes answering. */
function pass(ms: number, each = 100): void {
  for (let t = 0; t < ms; t += each) {
    clock += each;
    vi.advanceTimersByTime(each);
    for (const box of controlFine ? [...controls.all, ...healthy] : [...healthy]) answer(box);
  }
}

/** The page stands still: time goes by and its timer does not come, then comes once. */
function stall(ms: number): void {
  clock += ms;
  vi.advanceTimersByTime(500);
}

const info = (name: string): RuleSetInfo => host.list().find((s) => s.name === name)!;
const control = (): Box => controls.all[controls.all.length - 1];
const lines = (name: string): string => info(name).log.join('\n');

describe('a script in an endless loop', () => {
  it('is stopped after 2 s, with the page and an empty sandbox running as they should', () => {
    const loop = load('loop');
    const fine = load('fine');
    controlFine = true;
    healthy.add(fine);
    pass(500);
    expect(loop.received.some((m) => m.t === 'ping')).toBe(true);
    pass(1900);
    expect(info('loop').state).toBe('running');
    pass(200);
    expect(info('loop')).toMatchObject({ state: 'error', reason: 'it did not answer for 2 s, as if in an endless loop, and was stopped' });
    expect(loop.closed).toBe(true);
    expect(info('fine').state).toBe('running');
    // Nothing else was slow, so it is not started again, and no stall is made up.
    expect(boxes.all).toHaveLength(2);
    expect(said).toEqual([]);
    expect(host.pageStalls()).toEqual([]);
  });

  it('is stopped without a control too', () => {
    host.dispose();
    host = makeHost(false);
    load('loop');
    pass(2600);
    expect(info('loop').state).toBe('error');
    expect(controls.all).toHaveLength(0);
  });

  it('is stopped after 20 s when it keeps saying that it is busy', () => {
    const loop = load('loop');
    controlFine = true;
    for (let t = 0; t < 19_000; t += 400) {
      pass(400);
      loop.say({ t: 'busy' });
    }
    expect(info('loop').state).toBe('running');
    for (let t = 0; t < 2000 && info('loop').state === 'running'; t += 400) {
      pass(400);
      if (!loop.closed) loop.say({ t: 'busy' });
    }
    expect(info('loop')).toMatchObject({ state: 'error', reason: expect.stringMatching(/was busy for 20 s without coming round to an answer/) });
  });

  it('is stopped within a few looks in a hidden page, whose timers the browser slows', () => {
    load('loop');
    controlFine = true;
    hidden = true;
    pass(6000, 1000);
    expect(info('loop').state).toBe('error');
    expect(host.pageStalls()).toEqual([]);
  });

  it('is stopped 2 s after a control that is broken itself has been given up', () => {
    load('loop');
    pass(30_000);
    expect(info('loop').state).toBe('running');
    pass(3000);
    // The silence of the sandboxes is on record, so the stop is taken for theirs and the script gets its one more start.
    expect(control().closed).toBe(true);
    expect(host.pageStalls()).toMatchObject([{ what: 'sandbox', for_s: 30 }]);
    expect(lines('loop')).toMatch(/did not answer, but the browser's sandboxes, an empty one too, did not answer for 30 s: started again/);
    boxes.all[1].say({ t: 'up' });
    boxes.all[1].say({ t: 'ready' });
    pass(3000);
    expect(info('loop')).toMatchObject({ state: 'error', reason: expect.stringMatching(/^it did not answer for 2 s.*left stopped$/) });
    expect(controls.all).toHaveLength(1);
  });
});

describe('a healthy script is not stopped', () => {
  it('when the page stands still again and again, with the answer on its way', () => {
    const box = load('game');
    controlFine = true;
    pass(500);
    // Each look comes seconds late, and the script's answer is not read in between.
    for (let i = 0; i < 20; i++) stall(3000);
    expect(info('game').state).toBe('running');
    healthy.add(box);
    pass(3000);
    expect(info('game').state).toBe('running');
    expect(host.pageStalls().at(-1)).toMatchObject({ what: 'page', for_s: 2.5 });
    expect(said).toEqual([]);
  });

  it('when the computer slept: the clock jumps by hours', () => {
    const box = load('game');
    controlFine = true;
    healthy.add(box);
    pass(1000);
    healthy.clear();
    stall(8 * 3600_000);
    controlFine = true;
    healthy.add(box);
    pass(5000);
    expect(info('game').state).toBe('running');
    expect(host.pageStalls()).toMatchObject([{ what: 'page', for_s: 8 * 3600 - 0.5 }]);
  });

  it('when the page is hidden and its timers come once a second, or once a minute', () => {
    const box = load('game');
    controlFine = true;
    healthy.add(box);
    hidden = true;
    pass(20_000, 1000);
    pass(600_000, 60_000);
    hidden = false;
    pass(5000);
    expect(info('game').state).toBe('running');
    expect(host.pageStalls()).toEqual([]);
  });

  it('when no sandbox gets to run, an empty one neither: the computer is busy', () => {
    const a = load('a');
    const b = load('b');
    pass(12_000);
    expect([info('a').state, info('b').state]).toEqual(['running', 'running']);
    controlFine = true;
    healthy.add(a).add(b);
    pass(5000);
    expect([info('a').state, info('b').state]).toEqual(['running', 'running']);
    expect(host.pageStalls()).toMatchObject([{ what: 'sandbox', for_s: 11.5 }]);
    expect(boxes.all).toHaveLength(2);
  });

  it('when it works through a backlog of events and says so between them', () => {
    const box = load('game');
    controlFine = true;
    for (let t = 0; t < 12_000; t += 300) {
      pass(300);
      box.say({ t: 'busy' });
    }
    expect(info('game').state).toBe('running');
    healthy.add(box);
    pass(5000);
    expect(info('game').state).toBe('running');
    expect(said).toEqual([]);
  });

  it('when the sandbox is slow to start because the page stood still', () => {
    void (host.load({ name: 'game', script: 'x' }) as Promise<RuleSetInfo>).catch(() => undefined);
    pass(1000);
    for (let i = 0; i < 10; i++) stall(20_000);
    expect(info('game').state).toBe('running');
    pass(15_000);
    expect(info('game')).toMatchObject({ state: 'error', reason: 'the sandbox did not start' });
  });

  it('by many being asked at once', () => {
    const all = Array.from({ length: 16 }, (_, i) => load(`s${i}`));
    controlFine = true;
    for (const box of all) healthy.add(box);
    pass(10_000);
    expect(host.list().map((s) => s.state)).toEqual(Array.from({ length: 16 }, () => 'running'));
  });
});

describe('the shim', () => {
  it('says that it is busy between the events of a long batch, and not within one handler', async () => {
    vi.useRealTimers();
    const got: Array<{ t: string }> = [];
    const turn = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
    const sandbox = createInlineSandbox(buildWorkerSource("world.on('slow', () => { const end = Date.now() + 130; while (Date.now() < end); });"), {
      message: (text) => got.push(JSON.parse(text) as { t: string }),
      failed: (reason) => got.push({ t: `failed: ${reason}` }),
    });
    await turn();
    sandbox.post(JSON.stringify({ t: 'init', peer_id: 0, vars: {}, entities: [], physics: null, players: null }));
    await turn();
    got.length = 0;
    sandbox.post(JSON.stringify({ t: 'batch', n: 1, up: [], gone: [], poses: [], events: Array.from({ length: 5 }, () => ({ name: 'slow' })) }));
    await turn();
    await turn();
    const kinds = got.map((m) => m.t).filter((t) => t !== 'ready');
    expect(kinds.at(-1)).toBe('done');
    // 650 ms of handlers: said every 250 ms or so, between two of them.
    expect(kinds.filter((t) => t === 'busy')).toHaveLength(2);
    sandbox.close();
  });
});

describe('a script stopped while the page was slow', () => {
  /** A stall, after which the script stays silent for the 2 s that count. */
  function stopAfterStall(box: Box): void {
    healthy.delete(box);
    stall(4000);
    pass(2600);
  }

  it('is started again once, by itself, and the player is told in one caption', () => {
    const game = load('game');
    const other = load('other');
    controlFine = true;
    healthy.add(game).add(other);
    pass(1000);
    stopAfterStall(game);
    expect(info('game').state).toBe('running');
    expect(game.closed).toBe(true);
    expect(boxes.all).toHaveLength(3);
    expect(lines('game')).toMatch(/it did not answer, but the page itself stood still for 3\.5 s: started again/);
    expect(said).toEqual(['game was started again: the page itself stood still for 3.5 s.']);
    expect(other.closed).toBe(false);
    // It starts as after an update of the page: with its variables, and told that it ran before.
    const again = boxes.all[2];
    again.say({ t: 'up' });
    again.say({ t: 'out', tick: true });
    again.say({ t: 'ready' });
    healthy.add(again);
    host.update(clock);
    host.update(clock + 100);
    expect(again.received.find((m) => m.t === 'batch').events).toEqual([{ name: 'start', resumed: true }]);
    pass(5000);
    expect(info('game').state).toBe('running');
    expect(host.pageStalls()).toMatchObject([{ what: 'page', for_s: 3.5 }]);
  });

  it('stays stopped when it stops again, and the error says what was slow', () => {
    const game = load('game');
    controlFine = true;
    healthy.add(game);
    pass(1000);
    stopAfterStall(game);
    const again = boxes.all[1];
    again.say({ t: 'up' });
    again.say({ t: 'ready' });
    // Again within the minute, and again after a stall: not a third start.
    stopAfterStall(again);
    expect(info('game')).toMatchObject({
      state: 'error',
      reason: expect.stringMatching(/^it did not answer for 2 s, as if in an endless loop, and was stopped; the page itself stood still for 3\.\d s, but it had been started again for that less than 60 s before, so it was left stopped$/),
    });
    expect(boxes.all).toHaveLength(2);
    expect(said).toHaveLength(1);
  });

  it('stays stopped with the plain error when it stops again and nothing else was slow', () => {
    const game = load('game');
    controlFine = true;
    healthy.add(game);
    pass(1000);
    stopAfterStall(game);
    const again = boxes.all[1];
    again.say({ t: 'up' });
    again.say({ t: 'ready' });
    healthy.add(again);
    pass(20_000);
    healthy.delete(again);
    pass(3000);
    expect(info('game')).toMatchObject({ state: 'error', reason: 'it did not answer for 2 s, as if in an endless loop, and was stopped' });
    expect(boxes.all).toHaveLength(2);
  });

  it('gets another start when it ran for a minute in between', () => {
    const game = load('game');
    controlFine = true;
    healthy.add(game);
    pass(1000);
    stopAfterStall(game);
    const again = boxes.all[1];
    again.say({ t: 'up' });
    again.say({ t: 'ready' });
    healthy.add(again);
    pass(61_000);
    stopAfterStall(again);
    expect(info('game').state).toBe('running');
    expect(boxes.all).toHaveLength(3);
  });

  it('is started again when several stop at the same moment, though nothing told a stall', () => {
    const a = load('a');
    const b = load('b');
    const fine = load('fine');
    controlFine = true;
    healthy.add(fine);
    pass(2600);
    expect([info('a').state, info('b').state, info('fine').state]).toEqual(['running', 'running', 'running']);
    expect(a.closed && b.closed).toBe(true);
    expect(boxes.all).toHaveLength(5);
    expect(said).toEqual(['b, a were started again: 2 scripts stopped answering at the same moment, as when the page or the computer is slow.']);
    // Two that really loop stop again, and stay stopped.
    for (const box of boxes.all.slice(3)) {
      box.say({ t: 'up' });
      box.say({ t: 'ready' });
    }
    pass(3000);
    expect([info('a').state, info('b').state]).toEqual(['error', 'error']);
    expect(info('b').reason).toMatch(/2 scripts stopped answering at the same moment.*left stopped$/);
    expect(boxes.all).toHaveLength(5);
  });

  it('is not started again when it never got going: its loader is told, with what was slow', async () => {
    const loaded = host.load({ name: 'game', script: 'x' }) as Promise<RuleSetInfo>;
    loaded.catch(() => undefined);
    boxes.all[0].say({ t: 'up' });
    controlFine = true;
    pass(600);
    stall(4000);
    pass(2600);
    await expect(loaded).rejects.toThrow(/did not answer for 2 s.*the page itself stood still for 3\.\d s, which may be why/);
    expect(boxes.all).toHaveLength(1);
  });
});
