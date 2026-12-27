import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { compose, filesFromJson } from '../src/ui/compose.js';
import { LIMITS, formatValue, sanitizeText, validateLayout, validateWidget } from '../src/ui/schema.js';

const vectors = JSON.parse(readFileSync(new URL('../../../protocol/agent-ui-vectors.json', import.meta.url), 'utf8'));
const seed = new URL('../src/ui/seed/', import.meta.url);

/** @param {unknown[]} children */
const column = (children) => ({ type: 'column', children });

test('vectors: widgets are accepted or refused as the contract says', () => {
  assert.ok(vectors.widgets.length > 100);
  for (const v of vectors.widgets) {
    const result = validateWidget(v.id, v.file);
    assert.equal(result.ok, v.valid, `${v.name}: ${JSON.stringify(result).slice(0, 300)}`);
    if (!result.ok) {
      assert.ok(result.errors.some((e) => e.includes(v.error_contains)), `${v.name}: ${JSON.stringify(result.errors)}`);
      for (const e of result.errors) assert.ok(e.startsWith('widgets/'), `${v.name}: an error names its file: ${e}`);
    } else if (v.normalized) {
      assert.deepEqual(result.widget, v.normalized, v.name);
      assert.deepEqual(result.defaults, v.defaults, v.name);
      // What was checked once stays valid and the same when checked again.
      const again = validateWidget(v.id, { ...(v.normalized.title === undefined ? {} : { title: v.normalized.title }), root: v.normalized.root });
      assert.ok(again.ok && JSON.stringify(again.widget) === JSON.stringify(v.normalized), v.name);
    }
  }
});

test('vectors: layouts', () => {
  for (const v of vectors.layouts) {
    const result = validateLayout(v.file);
    assert.equal(result.ok, v.valid, v.name);
    if (result.ok) assert.deepEqual(result.layout, v.normalized, v.name);
    else assert.ok(result.errors.some((e) => e.includes(v.error_contains)), `${v.name}: ${JSON.stringify(result.errors)}`);
  }
});

test('vectors: composing files into a panel', () => {
  for (const v of vectors.compose) {
    const result = compose(filesFromJson(v.files));
    assert.deepEqual(result.panel, v.panel, v.name);
    assert.equal(result.errors.length, v.error_count, `${v.name}: ${JSON.stringify(result.errors)}`);
    assert.equal(result.warnings.length, v.warning_count, `${v.name}: ${JSON.stringify(result.warnings)}`);
  }
});

test('vectors: formats and text cleaning', () => {
  for (const v of vectors.formats) assert.equal(formatValue(v.value, v.format), v.text, JSON.stringify(v));
  for (const v of vectors.sanitize) assert.equal(sanitizeText(v.in, v.keep_newlines === true), v.out, JSON.stringify(v));
  assert.equal(sanitizeText(5), '');
  assert.equal(formatValue(NaN, 'integer'), '\u2014');
  assert.equal(formatValue(Infinity), '\u2014');
  assert.equal(formatValue({}), '\u2014');
});

test('the vectors file is plain ASCII: control and bidi characters are escaped', () => {
  const raw = readFileSync(new URL('../../../protocol/agent-ui-vectors.json', import.meta.url), 'utf8');
  assert.equal(/[^\n\x20-\x7e]/.test(raw), false);
});

test('a widget file and the composed document may be at most 64 KiB', () => {
  /** @param {string} id @param {number} bytes */
  const say = (id, bytes) => ({ type: 'button', id, label: id, action: { kind: 'world.invoke', op: 'say', args: { text: 'x'.repeat(bytes) } } });
  const big = { root: column(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((id) => say(id, 8000))) };
  assert.ok(JSON.stringify(big).length < LIMITS.file_bytes);
  assert.equal(validateWidget('big', big).ok, true);
  const tooBig = { root: column(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'].map((id) => say(id, 8000))) };
  const refused = validateWidget('big', tooBig);
  assert.ok(!refused.ok && /widgets\/big\.json: is \d+ bytes; a widget file may be at most 65536/.test(refused.errors[0]));
  assert.ok(!validateLayout({ rows: [['a']], title: 'x'.repeat(70_000) }).ok);

  // Two widgets that each fit, but not together: the later one is left out and named.
  const half = { root: column(['a', 'b', 'c', 'd', 'e'].map((id) => say(id, 8000))) };
  const result = compose(filesFromJson({ 'widgets/a.json': half, 'widgets/b.json': half, 'widgets/c.json': { root: { type: 'divider' } } }));
  assert.deepEqual(result.panel?.widgets.map((w) => w.id), ['a']);
  assert.equal(result.errors.length, 2);
  assert.match(result.errors[0], /^widgets\/c\.json: left out: the panel as JSON would be more than 65536 bytes/);
  assert.ok(JSON.stringify(result.panel).length <= LIMITS.document_bytes);
  assert.deepEqual([...result.actions.keys()], ['a/a', 'a/b', 'a/c', 'a/d', 'a/e']);
});

test('the validators never throw, whatever they are given', () => {
  /** @type {unknown} */
  let nested = { type: 'divider' };
  for (let i = 0; i < 5000; i++) nested = { type: 'column', children: [nested] };
  const proto = JSON.parse('{"root":{"type":"divider","__proto__":{"x":1}},"constructor":1}');
  const junk = [undefined, null, 0, '', 'x', [], [[]], {}, { root: null }, { root: [] }, { root: { type: {} } }, { root: nested }, proto,
    { root: { type: 'button', id: 'a', label: 'a', action: { kind: 'world.invoke', op: 'say', args: nested } } },
    { root: { type: 'column', children: 'x' } }, { defaults: { toString: 1, constructor: 2 }, root: { type: 'divider' } }];
  for (const j of junk) {
    assert.doesNotThrow(() => validateWidget('w', j));
    assert.doesNotThrow(() => validateLayout(j));
    assert.doesNotThrow(() => validateWidget(/** @type {any} */ (j), j));
    assert.doesNotThrow(() => compose(filesFromJson({ 'layout.json': j, 'widgets/a.json': j })));
  }
  assert.equal(validateWidget('w', proto).ok, false);
  assert.equal(validateWidget('w', { root: nested }).ok, false);
  // Many errors are cut short.
  const many = validateWidget('w', { root: column(Array.from({ length: 16 }, () => column(Array.from({ length: 3 }, () => ({ type: 'x' }))))) });
  assert.ok(!many.ok && many.errors.length <= 25 && /and \d+ more$/.test(many.errors[many.errors.length - 1]));
});

test('a widget reports its controls, keys, timers and counts', () => {
  const v = vectors.widgets.find((/** @type {any} */ w) => w.id === 'all');
  const result = validateWidget('all', v.file);
  assert.ok(result.ok);
  assert.equal(result.nodes, 18);
  assert.equal(result.actions, 3);
  assert.deepEqual(result.controls.map((c) => c.id), ['go', 'on', 'level']);
  assert.ok(result.keys.includes('all.goal') && result.keys.includes('all.touched') && result.keys.includes('all.name'));
  const timer = validateWidget('t', { root: { type: 'button', id: 'a', label: 'a', action: { kind: 'timer.start', key: 'egg' } } });
  assert.ok(timer.ok);
  assert.deepEqual(timer.timers, ['egg']);
  assert.deepEqual(timer.keys.sort(), ['egg.done', 'egg.remaining', 'egg.running', 'egg.total']);
});

test('composing: an invalid file keeps its last valid version, a removed one goes', () => {
  const good = { title: 'one', root: { type: 'label', text: 'first' } };
  const first = compose(filesFromJson({ 'widgets/a.json': good, 'layout.json': { title: 'mine', rows: [['a']] } }));
  assert.equal(first.errors.length, 0);

  const broken = compose(new Map([['widgets/a.json', { error: 'is not valid JSON' }], ['layout.json', { json: { rows: 5 } }], ['widgets/b.json', { json: { root: 1 } }]]), first.valid);
  assert.deepEqual(broken.panel, first.panel);
  assert.equal(broken.errors.length, 3);
  assert.ok(broken.errors.includes('widgets/a.json: is not valid JSON'));
  assert.equal(broken.warnings.filter((w) => w.includes('last valid version')).length, 2);

  // Still broken a second time: the memory is handed on.
  const still = compose(new Map([['widgets/a.json', { error: 'is not valid JSON' }]]), broken.valid);
  assert.deepEqual(still.panel?.widgets, first.panel?.widgets);
  assert.equal(still.panel?.title, 'agent panel');

  const fixed = compose(filesFromJson({ 'widgets/a.json': { root: { type: 'label', text: 'second' } } }), still.valid);
  assert.equal(fixed.errors.length, 0);
  assert.equal(fixed.panel?.widgets[0].root.text, 'second');

  const gone = compose(new Map(), fixed.valid);
  assert.equal(gone.panel, null);
  assert.equal(compose(new Map([['widgets/a.json', { error: 'x' }]]), gone.valid).panel, null);
});

test('composing: defaults, keys and actions of the widgets shown', () => {
  const result = compose(filesFromJson({
    'widgets/a.json': { defaults: { shared: 1, 'a.x': 'a' }, root: column([{ type: 'toggle', id: 't', bind: 'a.on' }]) },
    'widgets/b.json': { defaults: { shared: 2 }, root: column([{ type: 'button', id: 'go', label: 'go', action: { kind: 'timer.start', key: 'b' } }]) },
    'widgets/c.json': { defaults: { 'c.x': 1 }, root: { type: 'nope' } },
  }));
  assert.deepEqual(result.defaults, { shared: 1, 'a.x': 'a' });
  assert.equal(result.warnings.length, 1);
  assert.deepEqual([...result.actions.keys()], ['a/t', 'b/go']);
  assert.equal(result.actions.get('a/t')?.action, undefined);
  assert.equal(result.actions.get('b/go')?.action?.kind, 'timer.start');
  assert.deepEqual([...result.timers], ['b']);
  assert.ok(result.keys.has('b.remaining') && result.keys.has('a.on') && result.keys.has('shared') && !result.keys.has('c.x'));
  assert.deepEqual(result.widgets, [{ id: 'a', title: 'a', nodes: 2 }, { id: 'b', title: 'b', nodes: 2 }]);
  assert.equal(result.node_count, 4);
});

/** @param {string} markdown @returns {unknown[]} */
function jsonBlocks(markdown) {
  const blocks = [];
  for (const m of markdown.matchAll(/```json\n([\s\S]*?)```/g)) blocks.push(JSON.parse(m[1]));
  return blocks;
}

test('every JSON example in the seeded AGENTS.md and recipes is valid', () => {
  const files = ['AGENTS.md', ...readdirSync(new URL('recipes/', seed)).map((n) => `recipes/${n}`)];
  assert.deepEqual(files.sort(), ['AGENTS.md', 'recipes/README.md', 'recipes/countdown.md', 'recipes/counter.md', 'recipes/scoreboard.md', 'recipes/soundboard.md', 'recipes/world-buttons.md']);
  let widgets = 0;
  for (const file of files) {
    const text = readFileSync(new URL(file, seed), 'utf8');
    assert.equal(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/.test(text), false, file);
    for (const block of jsonBlocks(text)) {
      const example = /** @type {Record<string, unknown>} */ (block);
      let result;
      if ('root' in example) {
        result = validateWidget('example', example);
        widgets += 1;
      } else if ('rows' in example) {
        result = validateLayout(example);
      } else if ('type' in example) {
        result = validateWidget('example', { root: example });
      } else {
        assert.fail(`${file}: a json block that is neither a widget, a layout nor a node: ${JSON.stringify(block).slice(0, 80)}`);
      }
      assert.deepEqual(result.ok ? [] : result.errors, [], file);
    }
    if (file.startsWith('recipes/') && file !== 'recipes/README.md') {
      assert.match(text, /## Acceptance checks/, file);
      assert.match(text, /ui_check/, file);
      assert.match(text, /ui_screenshot/, file);
      // The node count a recipe promises is the one its widget has.
      const main = validateWidget('example', jsonBlocks(text)[0]);
      const promised = /the widget has (\d+) nodes|lists the widget with (\d+) nodes/.exec(text);
      assert.ok(main.ok && promised, file);
      assert.equal(main.nodes, Number(promised[1] ?? promised[2]), file);
    }
  }
  assert.ok(widgets >= 6);

  // Four recipes fit on one panel together; all five have 18 actions, two more than a panel may.
  /** @type {Record<string, unknown>} */
  const all = {};
  for (const name of ['countdown', 'counter', 'scoreboard', 'soundboard']) {
    all[`widgets/${name}.json`] = jsonBlocks(readFileSync(new URL(`recipes/${name}.md`, seed), 'utf8'))[0];
  }
  const panel = compose(filesFromJson(all));
  assert.deepEqual([panel.errors, panel.warnings], [[], []]);
  assert.equal(panel.panel?.widgets.length, 4);
  assert.equal(panel.actions.size, 15);
});

test('the seeded AGENTS.md states the limits and names that the code has', () => {
  const text = readFileSync(new URL('AGENTS.md', seed), 'utf8');
  for (const word of ['ui_check', 'ui_screenshot', 'world.invoke', 'timer.start', 'state.add', 'agent.cancel', 'refused_actions', 'lobby_say',
    'play_sound', 'rules_unload', '64 KiB', '2 000', '256 keys', '16 KiB', '86400', 'decimal1', 'duration']) {
    assert.ok(text.includes(word), word);
  }
});
