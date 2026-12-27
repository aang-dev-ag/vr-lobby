import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createUiHost } from '../src/ui/index.js';

const TIMER = {
  title: 'kitchen timer',
  defaults: { 'timer.total': 300, 'timer.remaining': 300, 'timer.note': 'tea' },
  root: { type: 'column', children: [
    { type: 'value', bind: 'timer.remaining', format: 'duration' },
    { type: 'button', id: 'start', label: 'start', action: { kind: 'timer.start', key: 'timer' } },
    { type: 'button', id: 'ask', label: 'ask', action: { kind: 'prompt', text: 'Make it nicer.' } },
    { type: 'button', id: 'bell', label: 'bell', action: { kind: 'world.invoke', op: 'play_sound', args: { id: 'bell' } } },
    { type: 'toggle', id: 'loud', bind: 'timer.loud' },
  ] },
};

/**
 * @param {import('node:test').TestContext} t
 * @param {{ dir?: string, files?: Record<string, unknown>, later?: number }} [options]
 */
function setup(t, options = {}) {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), 'ui-host-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'ui', 'widgets'), { recursive: true });
  /** @param {string} rel @param {unknown} json */
  const write = (rel, json) => writeFileSync(join(dir, 'ui', rel), typeof json === 'string' ? json : JSON.stringify(json));
  for (const [rel, json] of Object.entries(options.files ?? {})) write(rel, json);
  let now = 1_700_000_000_000 + (options.later ?? 0);
  /** @type {Array<{ at: number, fn: () => void, live: boolean }>} */
  const timers = [];
  /** @type {any[]} */
  const ui = [];
  /** @type {any[]} */
  const changes = [];
  /** @type {string[]} */
  const prompts = [];
  /** @type {Array<[string, unknown]>} */
  const invoked = [];
  const host = createUiHost({
    dir,
    watch: false,
    pollMs: 0,
    now: () => now,
    setTimer(fn, ms) {
      const timer = { at: now + ms, fn, live: true };
      timers.push(timer);
      return () => {
        timer.live = false;
      };
    },
    onUi: (frame) => ui.push(frame),
    onChange: (change) => changes.push(change),
    async invokeWorld(op, args) {
      invoked.push([op, args]);
      throw new Error('No entity "bell".');
    },
    prompt(text) {
      prompts.push(text);
      return { ok: true };
    },
    cancel() {},
  });
  t.after(() => host.close());
  /** @param {number} ms */
  const advance = (ms) => {
    const end = now + ms;
    for (;;) {
      const next = timers.filter((x) => x.live && x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      next.live = false;
      now = next.at;
      next.fn();
    }
    now = end;
  };
  return { dir, host, ui, changes, prompts, invoked, write, advance };
}

test('start sends nothing; a page that connects gets the whole panel, state and change', (t) => {
  const { host, ui, changes, dir } = setup(t, { files: { 'widgets/timer.json': TIMER } });
  // Safe before start.
  assert.deepEqual(host.snapshotForPage(), { ui: { revision: 0, panel: null, state: {}, errors: [] }, change: null });
  host.refresh();
  assert.equal(host.check().ok, true);
  host.start();
  host.start();
  assert.deepEqual([ui, changes], [[], []]);
  const page = host.snapshotForPage();
  assert.equal(page.ui.revision, 1);
  assert.equal(page.ui.panel?.revision, 1);
  assert.deepEqual(page.ui.panel?.widgets.map((w) => w.id), ['timer']);
  assert.deepEqual(page.ui.state, { 'timer.total': 300, 'timer.remaining': 300, 'timer.note': 'tea' });
  assert.deepEqual(page.ui.errors, []);
  assert.equal(page.change, null);
  assert.deepEqual(Object.keys(page.ui), ['revision', 'panel', 'state', 'errors']);
  assert.ok(existsSync(join(dir, 'AGENTS.md')));
});

test('a press changes state and sends state alone; a changed file sends the document with a new revision', async (t) => {
  const { host, ui, write } = setup(t, { files: { 'widgets/timer.json': TIMER } });
  host.start();
  assert.deepEqual(await host.input({ event: 'ui_input', revision: 1, widget: 'timer', node: 'loud', value: true }), { ok: true });
  assert.deepEqual(ui[0], { revision: 1, state: { 'timer.total': 300, 'timer.remaining': 300, 'timer.note': 'tea', 'timer.loud': true } });
  assert.equal(ui.length, 1);
  assert.equal('panel' in ui[0], false);

  // A second widget with a default of its own: one frame, with the document and the default in its state.
  write('widgets/score.json', { defaults: { 'score.red': 0 }, root: { type: 'value', bind: 'score.red' } });
  host.refresh();
  assert.equal(ui.length, 2);
  assert.deepEqual(Object.keys(ui[1]), ['revision', 'panel', 'state', 'errors']);
  assert.equal(ui[1].revision, 2);
  assert.equal(ui[1].panel.revision, 2);
  assert.deepEqual(ui[1].panel.widgets.map((/** @type {any} */ w) => w.id), ['score', 'timer']);
  assert.equal(ui[1].state['score.red'], 0);
  assert.equal(ui[1].state['timer.loud'], true);
  host.refresh();
  assert.equal(ui.length, 2);

  // An error appears: the full frame again, same revision, same panel. It goes: once more.
  write('widgets/score.json', '{"root":');
  host.refresh();
  assert.equal(ui.length, 3);
  assert.deepEqual([ui[2].revision, ui[2].panel.widgets.length, ui[2].errors.length], [2, 2, 1]);
  host.refresh();
  assert.equal(ui.length, 3);
  write('widgets/score.json', { defaults: { 'score.red': 0 }, root: { type: 'value', bind: 'score.red' } });
  host.refresh();
  assert.deepEqual([ui.length, ui[3].revision, ui[3].errors], [4, 2, []]);

  // No widget left: the panel is null.
  write('widgets/score.json', '[]');
  write('widgets/timer.json', '[]');
  host.refresh();
  assert.equal(ui.length, 5);
});

test('an input for a stale revision does nothing and gets the panel sent again', async (t) => {
  const { host, ui, prompts } = setup(t, { files: { 'widgets/timer.json': TIMER } });
  host.start();
  for (const revision of [0, 2, '1', undefined, null, 1.5]) {
    const result = await host.input({ revision, widget: 'timer', node: 'ask' });
    assert.deepEqual(result, { ok: false, stale: true, message: 'The panel has changed; it was sent again.' });
  }
  assert.equal(ui.length, 6);
  assert.deepEqual(Object.keys(ui[0]), ['revision', 'panel', 'state', 'errors']);
  assert.equal(ui[0].revision, 1);
  assert.deepEqual(prompts, []);
  for (const junk of [undefined, null, 5, 'x', []]) assert.equal((await host.input(junk)).ok, false);
  assert.deepEqual(await host.input({ revision: 1, widget: 'timer', node: 'ask' }), { ok: true });
  assert.deepEqual(prompts, ['Make it nicer.']);
  assert.equal((await host.input({ revision: 1, widget: 'timer', node: 'nope' })).ok, false);
  assert.equal((await host.input({ revision: 1, widget: 'timer' })).ok, false);
});

test('timers push state frames; refused actions show up in check', async (t) => {
  const { host, ui, advance, invoked } = setup(t, { files: { 'widgets/timer.json': TIMER } });
  host.start();
  assert.deepEqual(await host.input({ revision: 1, widget: 'timer', node: 'start' }), { ok: true });
  ui.length = 0;
  advance(3000);
  assert.deepEqual(ui.map((f) => [Object.keys(f).join(), f.state['timer.remaining']]), [['revision,state', 299], ['revision,state', 298], ['revision,state', 297]]);

  assert.deepEqual(await host.input({ revision: 1, widget: 'timer', node: 'bell' }), { ok: false, message: 'play_sound failed: No entity "bell".' });
  assert.deepEqual(invoked, [['play_sound', { id: 'bell' }]]);
  const check = host.check();
  assert.deepEqual([check.ok, check.widgets, check.node_count], [true, [{ id: 'timer', title: 'kitchen timer', nodes: 6 }], 6]);
  assert.equal(check.refused_actions.length, 1);
  assert.deepEqual([check.refused_actions[0].widget, check.refused_actions[0].node, check.refused_actions[0].kind], ['timer', 'bell', 'world.invoke']);
});

test('a turn: snapshot before, the change after, keep or undo', (t) => {
  const { host, ui, changes, write, dir } = setup(t, { files: { 'widgets/timer.json': TIMER } });
  host.start();
  assert.deepEqual(host.changeAction('undo'), { ok: false, message: 'There is no change to undo.' });
  assert.deepEqual(host.changeAction('keep'), { ok: false, message: 'There is no change to keep.' });
  assert.equal(host.changeAction('delete').ok, false);
  assert.equal(host.changeAction(undefined).ok, false);

  // A turn that changes nothing: no bar.
  host.beginTurn();
  assert.equal(host.endTurn(), null);
  assert.deepEqual(changes, []);

  host.beginTurn();
  write('widgets/score.json', { root: { type: 'label', text: 'score' } });
  host.refresh();
  assert.equal(ui.length, 1);
  assert.deepEqual(host.changeAction('undo'), { ok: false, message: 'There is no change to undo.' });
  const change = host.endTurn();
  assert.deepEqual(change, { label: 'Added the score widget', changes: [{ kind: 'added', what: 'widget', id: 'score' }] });
  assert.deepEqual(changes, [change]);
  assert.deepEqual(host.snapshotForPage().change, change);
  assert.deepEqual(host.changeAction('keep'), { ok: true });
  assert.deepEqual(changes, [change, null]);
  assert.ok(existsSync(join(dir, 'ui/widgets/score.json')));

  // A turn whose change is undone: the old document comes back as a new revision.
  host.beginTurn();
  write('widgets/score.json', { root: { type: 'label', text: 'points' } });
  rmSync(join(dir, 'ui/widgets/timer.json'));
  const second = host.endTurn();
  assert.equal(second?.label, 'Updated the score widget, removed the timer widget');
  const revision = host.snapshotForPage().ui.revision;
  assert.deepEqual(host.changeAction('undo'), { ok: true });
  assert.equal(changes[changes.length - 1], null);
  const page = host.snapshotForPage();
  assert.equal(page.ui.revision, revision + 1);
  assert.deepEqual(page.ui.panel?.widgets.map((w) => w.id), ['score', 'timer']);
  assert.equal(page.ui.panel?.widgets[0].root.text, 'score');
  assert.deepEqual(ui[ui.length - 1], page.ui);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'ui/widgets/timer.json'), 'utf8')), TIMER);

  // A new turn while a change is pending keeps it.
  host.beginTurn();
  write('layout.json', { rows: [['timer', 'score']] });
  assert.equal(host.endTurn()?.label, 'Added the layout');
  const before = changes.length;
  host.beginTurn();
  assert.deepEqual(changes.slice(before), [null]);
  assert.equal(host.snapshotForPage().change, null);
  assert.equal(host.endTurn(), null);
  assert.ok(existsSync(join(dir, 'ui/layout.json')));
});

test('after a restart the state, the running timer and the pending change are still there', async (t) => {
  const first = setup(t, { files: { 'widgets/timer.json': TIMER } });
  first.host.start();
  await first.host.input({ revision: 1, widget: 'timer', node: 'start' });
  first.advance(10_000);
  first.host.beginTurn();
  first.write('widgets/timer.json', { ...TIMER, title: 'egg timer' });
  const change = first.host.endTurn();
  assert.equal(change?.label, 'Updated the timer widget');
  first.host.close();
  first.host.close();
  // Closed: nothing more is sent, nothing throws.
  first.host.refresh();
  first.host.beginTurn();
  assert.equal(first.host.endTurn(), null);
  assert.equal(first.host.changeAction('undo').ok, false);
  assert.equal((await first.host.input({ revision: 1, widget: 'timer', node: 'start' })).ok, false);

  const second = setup(t, { dir: first.dir, later: 10_000 });
  second.host.start();
  const page = second.host.snapshotForPage();
  assert.deepEqual(page.change, change);
  assert.equal(page.ui.panel?.widgets[0].title, 'egg timer');
  assert.equal(page.ui.state['timer.running'], true);
  assert.equal(page.ui.state['timer.remaining'], 290);
  assert.equal(page.ui.state['timer.note'], 'tea');
  assert.deepEqual(second.host.changeAction('undo'), { ok: true });
  assert.equal(second.host.snapshotForPage().ui.panel?.widgets[0].title, 'kitchen timer');
  assert.deepEqual(second.changes, [null]);
});

test('a host whose callbacks throw is not brought down by them', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ui-host-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'ui', 'widgets'), { recursive: true });
  writeFileSync(join(dir, 'ui/widgets/timer.json'), JSON.stringify(TIMER));
  /** @type {string[]} */
  const logged = [];
  const host = createUiHost({
    dir,
    watch: false,
    pollMs: 0,
    log: (line) => logged.push(line),
    onUi() {
      throw new Error('socket closed');
    },
    onChange() {
      throw new Error('socket closed');
    },
    invokeWorld: async () => ({}),
    prompt: () => ({ ok: true }),
    cancel() {},
  });
  t.after(() => host.close());
  host.start();
  assert.deepEqual(await host.input({ revision: 1, widget: 'timer', node: 'loud', value: true }), { ok: true });
  assert.equal((await host.input({ revision: 7, widget: 'timer', node: 'loud', value: true })).ok, false);
  host.beginTurn();
  writeFileSync(join(dir, 'ui/widgets/more.json'), '{"root":{"type":"divider"}}');
  assert.equal(host.endTurn()?.label, 'Added the more widget');
  assert.deepEqual(host.changeAction('undo'), { ok: true });
  assert.ok(logged.length >= 4 && logged.every((line) => line.startsWith('ui: ')));
});
