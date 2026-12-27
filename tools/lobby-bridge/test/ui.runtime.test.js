import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { compose, filesFromJson } from '../src/ui/compose.js';
import { MAX_INPUTS_PER_SECOND, MAX_REFUSALS, createUiRuntime } from '../src/ui/runtime.js';
import { LIMITS } from '../src/ui/schema.js';

/** A clock that moves only when told to. */
function fakeClock(start = 1_700_000_000_000) {
  let t = start;
  let seq = 0;
  /** @type {Map<number, { at: number, fn: () => void }>} */
  const timers = new Map();
  return {
    now: () => t,
    /** @param {() => void} fn @param {number} ms */
    setTimer(fn, ms) {
      const id = ++seq;
      timers.set(id, { at: t + ms, fn });
      return () => {
        timers.delete(id);
      };
    },
    /** @param {number} ms */
    advance(ms) {
      const end = t + ms;
      for (;;) {
        /** @type {[number, { at: number, fn: () => void }] | null} */
        let next = null;
        for (const entry of timers) if (entry[1].at <= end && (!next || entry[1].at < next[1].at)) next = entry;
        if (!next) break;
        timers.delete(next[0]);
        t = next[1].at;
        next[1].fn();
      }
      t = end;
    },
    waiting: () => timers.size,
  };
}

/** @param {unknown[]} children */
const widget = (children) => ({ root: { type: 'column', children } });
/** @param {string} id @param {Record<string, unknown>} action */
const button = (id, action) => ({ type: 'button', id, label: id, action });

/**
 * A runtime in a fresh directory with a panel of one widget `w`.
 * @param {import('node:test').TestContext} t @param {unknown[]} controls
 * @param {{ dir?: string, clock?: ReturnType<typeof fakeClock>, defaults?: Record<string, unknown> }} [options]
 */
function setup(t, controls, options = {}) {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), 'ui-runtime-'));
  if (!options.dir) t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = options.clock ?? fakeClock();
  const composed = compose(filesFromJson({ 'widgets/w.json': { defaults: options.defaults ?? {}, ...widget(controls) } }));
  assert.deepEqual(composed.errors, []);
  /** @type {Array<Record<string, unknown>>} */
  const states = [];
  /** @type {Array<[string, unknown]>} */
  const invoked = [];
  /** @type {string[]} */
  const prompts = [];
  const host = { busy: false, failWorld: false, cancelled: 0 };
  const runtime = createUiRuntime({
    dir,
    now: clock.now,
    setTimer: clock.setTimer,
    onState: (s) => states.push(s),
    async invokeWorld(op, args) {
      invoked.push([op, args]);
      if (host.failWorld) throw new Error('No entity "bell".');
      return {};
    },
    prompt(text) {
      if (host.busy) return { ok: false, message: 'The agent is still working.' };
      prompts.push(text);
      return { ok: true };
    },
    cancel() {
      host.cancelled += 1;
    },
  });
  runtime.applyDefaults(composed.defaults, composed);
  t.after(() => runtime.close());
  /** @param {string} node @param {unknown} [value] */
  const press = (node, value) => runtime.dispatch({ widget: 'w', node, value }, composed.actions);
  return { dir, clock, runtime, states, invoked, prompts, host, press, composed };
}

test('state actions: set, add within bounds, toggle', async (t) => {
  const { runtime, press, states } = setup(t, [
    button('plus', { kind: 'state.add', key: 'n', value: 2, max: 5 }),
    button('minus', { kind: 'state.add', key: 'n', value: -4, min: 0 }),
    button('name', { kind: 'state.set', key: 'name', value: 'red' }),
    button('flip', { kind: 'state.toggle', key: 'on' }),
  ]);
  assert.deepEqual(await press('plus'), { ok: true });
  assert.deepEqual(runtime.state(), { n: 2 });
  await press('plus');
  await press('plus');
  assert.equal(runtime.state().n, 5);
  await press('minus');
  await press('minus');
  assert.equal(runtime.state().n, 0);
  await press('name');
  await press('flip');
  assert.deepEqual(runtime.state(), { n: 0, name: 'red', on: true });
  await press('flip');
  assert.equal(runtime.state().on, false);
  // Every change sends the whole state; a press that changes nothing sends none.
  const sent = states.length;
  assert.deepEqual(states[sent - 1], runtime.state());
  await press('name');
  assert.equal(states.length, sent);
  // state.add on a text counts it as 0.
  const other = setup(t, [button('plus', { kind: 'state.add', key: 'n', value: 1 })], { defaults: { n: 'text' } });
  await other.press('plus');
  assert.equal(other.runtime.state().n, 1);
});

test('defaults are set only where a key has no value', (t) => {
  const { runtime, states } = setup(t, [], { defaults: { a: 1, b: 'x' } });
  assert.deepEqual(runtime.state(), { a: 1, b: 'x' });
  assert.equal(states.length, 1);
  assert.equal(runtime.applyDefaults({ a: 2, c: true }), true);
  assert.deepEqual(runtime.state(), { a: 1, b: 'x', c: true });
  assert.equal(runtime.applyDefaults({ a: 3 }), false);
  assert.equal(states.length, 2);
  // Junk is skipped, not thrown.
  assert.equal(runtime.applyDefaults(/** @type {any} */ ({ 'Bad Key': 1, d: { x: 1 }, e: NaN })), false);
  assert.equal(runtime.applyDefaults(/** @type {any} */ (null)), false);
});

test('toggle and slider write their bound key, then run their action', async (t) => {
  const { runtime, press, invoked } = setup(t, [
    { type: 'toggle', id: 'sw', bind: 'on', action: { kind: 'state.add', key: 'flips', value: 1 } },
    { type: 'slider', id: 'vol', bind: 'vol', min: 0, max: 10, step: 2.5 },
    { type: 'slider', id: 'fine', bind: 'fine', min: -1, max: 1, step: 0.1, action: { kind: 'world.invoke', op: 'say', args: { text: 'set' } } },
    { type: 'slider', id: 'odd', bind: 'odd', min: 0, max: 10, step: 4 },
  ]);
  assert.deepEqual(await press('sw', true), { ok: true });
  assert.deepEqual(runtime.state(), { on: true, flips: 1 });
  assert.equal((await press('sw')).ok, false);
  assert.equal((await press('sw', 'yes')).ok, false);
  assert.equal((await press('sw', 1)).ok, false);
  await press('sw', false);
  assert.equal(runtime.state().on, false);

  await press('vol', 6);
  assert.equal(runtime.state().vol, 5);
  await press('vol', 6.3);
  assert.equal(runtime.state().vol, 7.5);
  await press('vol', 99);
  assert.equal(runtime.state().vol, 10);
  await press('vol', -99);
  assert.equal(runtime.state().vol, 0);
  for (const bad of [undefined, '5', NaN, Infinity, null, true, {}]) assert.equal((await press('vol', bad)).ok, false);
  assert.equal(runtime.state().vol, 0);

  await press('fine', 0.30000000000000004);
  assert.equal(runtime.state().fine, 0.3);
  assert.deepEqual(invoked, [['say', { text: 'set' }]]);
  // A step that does not land on max: the top is max itself.
  await press('odd', 9.9);
  assert.equal(runtime.state().odd, 8);
  await press('odd', 10);
  assert.equal(runtime.state().odd, 10);
  await press('odd', 5);
  assert.equal(runtime.state().odd, 4);
});

test('a timer counts down in whole seconds, pushes state when it changes, and ends', async (t) => {
  const { runtime, press, states, clock } = setup(t, [
    button('start', { kind: 'timer.start', key: 'egg', seconds: 5 }),
    button('pause', { kind: 'timer.pause', key: 'egg' }),
    button('reset', { kind: 'timer.reset', key: 'egg' }),
  ]);
  assert.equal(clock.waiting(), 0);
  assert.deepEqual(await press('start'), { ok: true });
  assert.deepEqual(runtime.state(), { 'egg.running': true, 'egg.remaining': 5, 'egg.total': 5, 'egg.done': false });
  states.length = 0;
  clock.advance(999);
  assert.equal(runtime.state()['egg.remaining'], 5);
  clock.advance(1);
  assert.equal(runtime.state()['egg.remaining'], 4);
  clock.advance(2500);
  assert.equal(runtime.state()['egg.remaining'], 2);
  // One push per change of `remaining`, not one per tick.
  assert.deepEqual(states.map((s) => s['egg.remaining']), [4, 3, 2]);

  await press('pause');
  assert.deepEqual(runtime.state(), { 'egg.running': false, 'egg.remaining': 2, 'egg.total': 5, 'egg.done': false });
  clock.advance(60_000);
  assert.equal(runtime.state()['egg.remaining'], 2);
  // Resuming ignores `seconds`: there is time left.
  await press('start');
  assert.equal(runtime.state()['egg.remaining'], 2);
  states.length = 0;
  clock.advance(2000);
  assert.deepEqual(runtime.state(), { 'egg.running': false, 'egg.remaining': 0, 'egg.total': 5, 'egg.done': true });
  assert.deepEqual(states.map((s) => [s['egg.remaining'], s['egg.done']]), [[1, false], [0, true]]);
  // The scheduler stops with the last timer (only the delayed save may still wait).
  clock.advance(1000);
  assert.equal(clock.waiting(), 0);

  // At zero, start begins anew with its seconds; reset goes back to total and clears done.
  await press('start');
  assert.deepEqual(runtime.state(), { 'egg.running': true, 'egg.remaining': 5, 'egg.total': 5, 'egg.done': false });
  clock.advance(1500);
  await press('reset');
  assert.deepEqual(runtime.state(), { 'egg.running': false, 'egg.remaining': 5, 'egg.total': 5, 'egg.done': false });
  clock.advance(10_000);
  assert.equal(runtime.state()['egg.remaining'], 5);
  // Pausing or starting twice changes nothing.
  assert.deepEqual(await press('pause'), { ok: true });
  await press('start');
  assert.deepEqual(await press('start'), { ok: true });
  clock.advance(1000);
  assert.equal(runtime.state()['egg.remaining'], 4);
});

test('the scheduler runs at most 4 times a second, however many timers run', async (t) => {
  const { press, clock, states } = setup(t, [
    button('a', { kind: 'timer.start', key: 'a', seconds: 100 }),
    button('b', { kind: 'timer.start', key: 'b', seconds: 100 }),
    button('c', { kind: 'timer.start', key: 'c', seconds: 100 }),
  ]);
  await press('a');
  clock.advance(100);
  await press('b');
  clock.advance(100);
  await press('c');
  states.length = 0;
  const from = clock.now();
  /** @type {number[]} */
  const pushes = [];
  for (let i = 0; i < 400; i++) {
    const before = states.length;
    clock.advance(25);
    if (states.length > before) pushes.push(clock.now() - from);
    assert.ok(states.length - before <= 1);
    assert.ok(clock.waiting() <= 2, 'one scheduler, and at most the delayed save beside it');
  }
  // 10 seconds, three timers out of step: every second is shown, never more than 4 pushes in one.
  assert.ok(pushes.length >= 10 && pushes.length <= 40, `${pushes.length} pushes`);
  for (let i = 4; i < pushes.length; i++) assert.ok(pushes[i] - pushes[i - 4] >= 1000, `5 pushes within a second at ${pushes[i]}`);
  for (let i = 1; i < pushes.length; i++) assert.ok(pushes[i] - pushes[i - 1] >= 250);
  const last = states[states.length - 1];
  assert.deepEqual([last['a.remaining'], last['b.remaining'], last['c.remaining']], [90, 91, 91]);
});

test('timer.start without seconds: runs from the defaults, refused when there is nothing to run', async (t) => {
  const { runtime, press, clock } = setup(t, [
    button('go', { kind: 'timer.start', key: 'tea' }),
    button('empty', { kind: 'timer.start', key: 'none' }),
    button('preset', { kind: 'timer.reset', key: 'tea', seconds: 60 }),
  ], { defaults: { 'tea.total': 180, 'tea.remaining': 180, 'tea.running': true, 'tea.done': 'x', 'tea.x': 1 } });
  // Only total and remaining of a timer can have defaults.
  assert.deepEqual(runtime.state(), { 'tea.total': 180, 'tea.remaining': 180, 'tea.x': 1 });
  assert.equal(runtime.refused().length, 2);
  assert.match(runtime.refused()[0].message, /the default for "tea.running" was not set: it belongs to the timer "tea"/);

  const refused = await press('empty');
  assert.ok(!refused.ok && /timer "none" has nothing to run/.test(refused.message));
  assert.deepEqual(await press('go'), { ok: true });
  clock.advance(180_000);
  assert.equal(runtime.state()['tea.done'], true);
  assert.equal((await press('go')).ok, false);
  await press('preset');
  assert.deepEqual([runtime.state()['tea.total'], runtime.state()['tea.remaining'], runtime.state()['tea.done']], [60, 60, false]);
  assert.deepEqual(await press('go'), { ok: true });
});

test('timers go on across a restart, and end while the bridge is down', async (t) => {
  const first = setup(t, [
    button('long', { kind: 'timer.start', key: 'long', seconds: 60 }),
    button('short', { kind: 'timer.start', key: 'short', seconds: 15 }),
    button('held', { kind: 'timer.start', key: 'held', seconds: 30 }),
    button('hold', { kind: 'timer.pause', key: 'held' }),
  ]);
  await first.press('long');
  await first.press('short');
  await first.press('held');
  first.clock.advance(10_000);
  await first.press('hold');
  first.runtime.close();
  const saved = JSON.parse(readFileSync(join(first.dir, 'state.json'), 'utf8'));
  assert.equal(saved.version, 1);
  assert.equal(saved.timers.long.deadline, first.clock.now() + 50_000);
  assert.equal(saved.timers.held.deadline, null);

  // 20 seconds later a new bridge starts.
  const clock = fakeClock(first.clock.now() + 20_000);
  const second = setup(t, [button('long', { kind: 'timer.pause', key: 'long' })], { dir: first.dir, clock });
  assert.deepEqual(second.runtime.state(), {
    'long.running': true, 'long.remaining': 30, 'long.total': 60, 'long.done': false,
    'short.running': false, 'short.remaining': 0, 'short.total': 15, 'short.done': true,
    'held.running': false, 'held.remaining': 20, 'held.total': 30, 'held.done': false,
  });
  clock.advance(29_999);
  assert.equal(second.runtime.state()['long.remaining'], 1);
  clock.advance(1);
  assert.equal(second.runtime.state()['long.done'], true);
  assert.equal(second.states[second.states.length - 1]['long.remaining'], 0);
});

test('what a timer owns only timer actions may write', async (t) => {
  const { runtime, press, composed } = setup(t, [
    button('go', { kind: 'timer.start', key: 'a.b', seconds: 9 }),
    button('cheat', { kind: 'state.set', key: 'a.b.remaining', value: 999 }),
    button('more', { kind: 'state.add', key: 'a.b.total', value: 1 }),
    button('flip', { kind: 'state.toggle', key: 'a.b.running' }),
    { type: 'toggle', id: 'sw', bind: 'a.b.done' },
    { type: 'slider', id: 'sl', bind: 'a.b.remaining', min: 0, max: 100, step: 1 },
    button('near', { kind: 'state.set', key: 'a.b.other', value: 1 }),
    button('alike', { kind: 'state.set', key: 'c.remaining', value: 1 }),
  ]);
  assert.equal(composed.warnings.length, 5);
  // Refused before the timer ever ran: the document declares it.
  for (const [node, value] of /** @type {Array<[string, unknown]>} */ ([['cheat'], ['more'], ['flip'], ['sw', true], ['sl', 50]])) {
    const result = await press(node, value);
    assert.ok(!result.ok && /belongs to the timer "a\.b"/.test(result.message), node);
  }
  assert.deepEqual(runtime.state(), {});
  await press('go');
  assert.equal((await press('cheat')).ok, false);
  assert.equal(runtime.state()['a.b.remaining'], 9);
  assert.deepEqual(await press('near'), { ok: true });
  assert.deepEqual(await press('alike'), { ok: true });
  assert.equal(runtime.refused().length, 6);
  assert.deepEqual([runtime.refused()[0].widget, runtime.refused()[0].node, runtime.refused()[0].kind], ['w', 'cheat', 'state.set']);
});

test('at most 8 timers; one that no panel uses makes room', async (t) => {
  const keys = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'];
  const { runtime, press } = setup(t, keys.map((k) => button(k, { kind: 'timer.reset', key: k, seconds: 10 })));
  for (const k of keys.slice(0, 8)) assert.deepEqual(await press(k), { ok: true });
  const ninth = await press('i');
  assert.ok(!ninth.ok && /8 timers already/.test(ninth.message));
  assert.equal(runtime.state()['i.total'], undefined);
  // The panel changes and no longer has timer "a": the ninth fits now.
  const next = compose(filesFromJson({ 'widgets/w.json': widget(keys.slice(1).map((k) => button(k, { kind: 'timer.reset', key: k, seconds: 10 }))) }));
  runtime.applyDefaults(next.defaults, next);
  assert.deepEqual(await runtime.dispatch({ widget: 'w', node: 'i' }, next.actions), { ok: true });
  assert.equal(runtime.state()['i.total'], 10);
  assert.equal(runtime.state()['a.total'], undefined);
});

test('state is bounded: 256 keys and 16 KiB; keys no panel uses make room', async (t) => {
  const { runtime, press, composed } = setup(t, [
    button('one', { kind: 'state.set', key: 'extra', value: 1 }),
    button('big', { kind: 'state.set', key: 'big', value: 'x'.repeat(500) }),
  ]);
  /** @type {Record<string, number>} */
  const fill = {};
  for (let i = 0; i < LIMITS.state_keys; i++) fill[`k${i}`] = i;
  const used = { keys: [...composed.keys, ...Object.keys(fill)], timers: [] };
  runtime.applyDefaults(fill, used);
  assert.equal(Object.keys(runtime.state()).length, 256);
  const refused = await press('one');
  assert.ok(!refused.ok && /the state is full: it holds at most 256 keys/.test(refused.message));
  assert.equal(runtime.state().extra, undefined);
  assert.equal(runtime.applyDefaults({ another: 1 }, used), false);
  assert.match(runtime.refused()[1].message, /the default for "another" was not set: the state is full/);
  // A new panel that uses none of the fill: the next write drops what is unused.
  runtime.applyDefaults({}, composed);
  assert.deepEqual(await press('one'), { ok: true });
  assert.deepEqual(runtime.state(), { extra: 1 });

  // Bytes: 40 texts of 500 characters are more than 16 KiB.
  /** @type {Record<string, string>} */
  const texts = {};
  for (let i = 0; i < 40; i++) texts[`t${i}`] = String(i).padStart(2, '0') + 'x'.repeat(498);
  runtime.applyDefaults(texts, { keys: [...composed.keys, ...Object.keys(texts)], timers: [] });
  const size = Buffer.byteLength(JSON.stringify(runtime.state()));
  assert.ok(size <= LIMITS.state_bytes && size > LIMITS.state_bytes - 600, String(size));
  const full = await press('big');
  assert.ok(!full.ok && /at most 16384 bytes/.test(full.message));
  assert.equal(runtime.state().big, undefined);
});

test('state is saved atomically after a short delay, and read again', async (t) => {
  const { dir, press, clock, runtime } = setup(t, [button('plus', { kind: 'state.add', key: 'n', value: 1 })], { defaults: { name: 'x' } });
  assert.equal(existsSync(join(dir, 'state.json')), false);
  await press('plus');
  await press('plus');
  clock.advance(199);
  assert.equal(existsSync(join(dir, 'state.json')), false);
  clock.advance(1);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')), { version: 1, state: { name: 'x', n: 2 }, timers: {} });
  await press('plus');
  runtime.close();
  assert.equal(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).state.n, 3);
  const again = setup(t, [], { dir });
  assert.deepEqual(again.runtime.state(), { name: 'x', n: 3 });
});

test('a corrupt or hostile state.json: start empty, keep the bad file aside, drop bad entries', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ui-runtime-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'state.json'), '{"version":1,"state":{"n":');
  const a = setup(t, [], { dir });
  assert.deepEqual(a.runtime.state(), {});
  assert.equal(readFileSync(join(dir, 'state.json.corrupt'), 'utf8'), '{"version":1,"state":{"n":');
  a.runtime.close();

  writeFileSync(join(dir, 'state.json'), JSON.stringify({
    version: 1,
    state: { ok: 1, 'Bad Key': 2, obj: { a: 1 }, nul: null, long: 'y'.repeat(900), ctl: 'a\u0000b', 't.running': true, 'u.running': true },
    timers: { t: { deadline: 'soon' }, 'Bad.Timer': { deadline: 5 }, u: null, far: { deadline: 9e15 } },
  }));
  const b = setup(t, [], { dir });
  const state = b.runtime.state();
  assert.equal(state.ok, 1);
  assert.equal(/** @type {string} */ (state.long).length, 500);
  assert.equal(state.ctl, 'ab');
  assert.equal(state['t.running'], false);
  assert.equal(state['u.running'], false);
  assert.equal(state['far.remaining'], 86_400);
  assert.deepEqual(Object.keys(state).sort(), ['ctl', 'far.remaining', 'far.running', 'long', 'ok', 't.running', 'u.running']);
  b.runtime.close();

  for (const junk of ['[]', 'null', '{"state":[]}', '5', '']) {
    writeFileSync(join(dir, 'state.json'), junk);
    const c = setup(t, [], { dir });
    assert.deepEqual(c.runtime.state(), {});
    c.runtime.close();
  }
});

test('prompt: passed on, refused within 2 s of the last one and while the agent is busy', async (t) => {
  const { press, prompts, host, clock, runtime } = setup(t, [button('ask', { kind: 'prompt', text: 'Refresh the\npanel.' })]);
  assert.deepEqual(await press('ask'), { ok: true });
  assert.deepEqual(prompts, ['Refresh the\npanel.']);
  clock.advance(1999);
  const soon = await press('ask');
  assert.ok(!soon.ok && /less than 2 seconds ago/.test(soon.message));
  clock.advance(1);
  host.busy = true;
  assert.deepEqual(await press('ask'), { ok: false, message: 'The agent is still working.' });
  // A refusal for being busy is not "the last one".
  host.busy = false;
  assert.deepEqual(await press('ask'), { ok: true });
  assert.equal(prompts.length, 2);
  assert.deepEqual(runtime.refused().map((r) => r.kind), ['prompt', 'prompt']);
});

test('world.invoke: sent to the page as that op; a refusal is an answer and is remembered', async (t) => {
  const { press, invoked, host, runtime, composed } = setup(t, [
    button('bell', { kind: 'world.invoke', op: 'play_sound', args: { id: 'bell' } }),
    button('stop', { kind: 'agent.cancel' }),
  ]);
  assert.deepEqual(await press('bell'), { ok: true });
  assert.deepEqual(invoked, [['play_sound', { id: 'bell' }]]);
  // The page gets a copy: it cannot change the document.
  /** @type {any} */ (invoked[0][1]).id = 'changed';
  assert.equal(composed.actions.get('w/bell')?.action?.args.id, 'bell');
  host.failWorld = true;
  assert.deepEqual(await press('bell'), { ok: false, message: 'play_sound failed: No entity "bell".' });
  assert.equal(runtime.refused().length, 1);
  assert.ok(runtime.refused()[0].at_ms > 0);
  assert.deepEqual(await press('stop'), { ok: true });
  assert.equal(host.cancelled, 1);

  // An action that was never validated is checked again here.
  /** @type {Map<string, any>} */
  const forged = new Map([
    ['w/a', { node: { type: 'button', id: 'a' }, action: { kind: 'world.invoke', op: 'clear', args: {} } }],
    ['w/b', { node: { type: 'button', id: 'b' }, action: { kind: 'world.invoke', op: 'say', args: { text: 'x'.repeat(9000) } } }],
    ['w/c', { node: { type: 'button', id: 'c' }, action: { kind: 'shell', cmd: 'ls' } }],
    ['w/d', { node: { type: 'image', id: 'd' }, action: undefined }],
    ['w/e', { node: { type: 'slider', id: 'e', bind: 'x', min: 5, max: 1, step: 0 }, action: undefined }],
  ]);
  const before = invoked.length;
  for (const node of ['a', 'b', 'c', 'd', 'e']) assert.equal((await runtime.dispatch({ widget: 'w', node, value: 1 }, forged)).ok, false, node);
  assert.equal(invoked.length, before);
});

test('dispatch never throws: unknown controls, junk input, failing hosts', async (t) => {
  const { runtime, composed, press } = setup(t, [button('go', { kind: 'state.set', key: 'a', value: 1 })]);
  const unknown = await runtime.dispatch({ widget: 'w', node: 'nope' }, composed.actions);
  assert.deepEqual(unknown, { ok: false, message: 'there is no control "nope" in widget "w" of the current panel' });
  const junk = [undefined, null, 5, 'x', [], {}, { widget: 5, node: 'go' }, { widget: 'w' }, { widget: 'W', node: 'go' }, { widget: 'w', node: '../go' },
    { widget: '__proto__', node: 'constructor' }, { widget: 'w', node: 'go'.repeat(40) }];
  for (const input of junk) {
    const result = await runtime.dispatch(/** @type {any} */ (input), composed.actions);
    assert.equal(result.ok, false);
  }
  for (const actions of [undefined, null, {}, [], 'x']) {
    assert.equal((await runtime.dispatch({ widget: 'w', node: 'go' }, /** @type {any} */ (actions))).ok, false);
  }
  assert.deepEqual(runtime.state(), {});
  assert.deepEqual(await press('go'), { ok: true });

  const dir = mkdtempSync(join(tmpdir(), 'ui-runtime-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = fakeClock();
  const hostile = createUiRuntime({
    dir,
    now: clock.now,
    setTimer: clock.setTimer,
    onState() {
      throw new Error('listener broke');
    },
    invokeWorld: () => Promise.reject('refused'),
    prompt() {
      throw new Error('no agent');
    },
    cancel() {
      throw new Error('no agent');
    },
  });
  const all = compose(filesFromJson({ 'widgets/w.json': widget([
    button('a', { kind: 'world.invoke', op: 'say', args: { text: 'hi' } }), button('b', { kind: 'prompt', text: 'hi' }),
    button('c', { kind: 'agent.cancel' }), button('d', { kind: 'state.set', key: 'k', value: 1 }), button('e', { kind: 'timer.start', key: 't', seconds: 1 }),
  ]) }));
  assert.deepEqual(await hostile.dispatch({ widget: 'w', node: 'a' }, all.actions), { ok: false, message: 'say failed: refused' });
  assert.deepEqual(await hostile.dispatch({ widget: 'w', node: 'b' }, all.actions), { ok: false, message: 'the agent could not be asked: no agent' });
  assert.deepEqual(await hostile.dispatch({ widget: 'w', node: 'c' }, all.actions), { ok: false, message: 'the agent could not be stopped: no agent' });
  assert.deepEqual(await hostile.dispatch({ widget: 'w', node: 'd' }, all.actions), { ok: true });
  assert.deepEqual(await hostile.dispatch({ widget: 'w', node: 'e' }, all.actions), { ok: true });
  assert.doesNotThrow(() => clock.advance(5000));
  assert.equal(hostile.state()['t.done'], true);
  hostile.close();
  hostile.close();
});

test('inputs are rate limited and the list of refusals is bounded', async (t) => {
  const { press, clock, runtime } = setup(t, [button('go', { kind: 'state.add', key: 'n', value: 1 })]);
  for (let i = 0; i < MAX_INPUTS_PER_SECOND; i++) assert.equal((await press('go')).ok, true);
  const over = await press('go');
  assert.ok(!over.ok && /too many inputs/.test(over.message));
  assert.equal(runtime.state().n, MAX_INPUTS_PER_SECOND);
  clock.advance(1000);
  assert.equal((await press('go')).ok, true);
  for (let i = 0; i < 3; i++) {
    clock.advance(1000);
    for (let j = 0; j < 15; j++) await press('missing');
  }
  assert.equal(runtime.refused().length, MAX_REFUSALS);
});
