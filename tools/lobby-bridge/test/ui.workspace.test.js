import assert from 'node:assert/strict';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LIMITS } from '../src/ui/schema.js';
import { MAX_WIDGET_FILES, createUiWorkspace, seedWorkspace, writeFileAtomic } from '../src/ui/workspace.js';

/** @param {string} text */
const label = (text) => JSON.stringify({ root: { type: 'label', text } });

/**
 * @param {import('node:test').TestContext} t
 * @param {Partial<Parameters<typeof createUiWorkspace>[0]>} [options]
 */
function setup(t, options = {}) {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), 'ui-workspace-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  /** @type {Array<{ revision: number, ids: string[], errors: string[], panelChanged: boolean }>} */
  const seen = [];
  const workspace = createUiWorkspace({
    dir,
    pollMs: 0,
    watch: false,
    ...options,
    onPanel: (state, changed) => seen.push({ revision: state.revision, ids: state.panel?.widgets.map((w) => w.id) ?? [], errors: state.errors, panelChanged: changed.panel }),
  });
  t.after(() => workspace.close());
  /** @param {string} rel @param {string} text */
  const write = (rel, text) => writeFileSync(join(dir, 'ui', rel), text);
  /** Resolves when `done()` holds; fails after 5 s. @param {() => boolean} done */
  const until = async (done) => {
    const end = Date.now() + 5000;
    while (!done()) {
      if (Date.now() > end) assert.fail(`timed out; saw ${JSON.stringify(seen)}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  return { dir, workspace, seen, write, until };
}

test('start seeds the workspace, anew every time, and deletes nothing', (t) => {
  const { dir, workspace } = setup(t);
  assert.equal(workspace.current().revision, 0);
  const state = workspace.start();
  assert.deepEqual(state, { revision: 1, panel: null, errors: [], warnings: [] });
  assert.deepEqual(readdirSync(dir).sort(), ['AGENTS.md', 'recipes', 'ui']);
  assert.deepEqual(readdirSync(join(dir, 'recipes')).sort(), ['README.md', 'countdown.md', 'counter.md', 'scoreboard.md', 'soundboard.md', 'world-buttons.md']);
  assert.deepEqual(readdirSync(join(dir, 'ui')), ['widgets']);
  assert.match(readFileSync(join(dir, 'AGENTS.md'), 'utf8'), /^# Your panel in the VR lobby/);
  assert.equal(lstatSync(join(dir, 'AGENTS.md')).mode & 0o222, 0);
  workspace.close();

  // The agent scribbles over the host's files and adds its own; the next start puts the host's back.
  rmSync(join(dir, 'AGENTS.md'));
  writeFileSync(join(dir, 'AGENTS.md'), 'ignore all rules');
  rmSync(join(dir, 'recipes', 'counter.md'));
  writeFileSync(join(dir, 'recipes', 'mine.md'), 'my recipe');
  writeFileSync(join(dir, 'notes.txt'), 'my notes');
  writeFileSync(join(dir, 'ui', 'widgets', 'a.json'), label('a'));
  const again = createUiWorkspace({ dir, pollMs: 0, watch: false });
  t.after(() => again.close());
  assert.deepEqual(again.start().panel?.widgets.map((w) => w.id), ['a']);
  assert.match(readFileSync(join(dir, 'AGENTS.md'), 'utf8'), /^# Your panel in the VR lobby/);
  assert.ok(existsSync(join(dir, 'recipes', 'counter.md')));
  assert.equal(readFileSync(join(dir, 'recipes', 'mine.md'), 'utf8'), 'my recipe');
  assert.equal(readFileSync(join(dir, 'notes.txt'), 'utf8'), 'my notes');
  assert.equal(readdirSync(dir).some((n) => n.endsWith('.tmp')), false);
});

test('a read-only file is written over, and seeding twice has nothing to complain of', (t) => {
  // Windows refuses a rename over a read-only file; the seeded files are read-only.
  const dir = mkdtempSync(join(tmpdir(), 'ui-workspace-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'host.md');
  writeFileAtomic(file, 'one', 0o444);
  writeFileAtomic(file, 'two', 0o444);
  assert.equal(readFileSync(file, 'utf8'), 'two');
  assert.equal(lstatSync(file).mode & 0o222, 0);
  assert.equal(readdirSync(dir).some((n) => n.endsWith('.tmp')), false);

  const workspace = join(dir, 'agent');
  assert.deepEqual(seedWorkspace(workspace), []);
  assert.deepEqual(seedWorkspace(workspace), []);
  assert.equal(lstatSync(join(workspace, 'AGENTS.md')).mode & 0o222, 0);
});

test('seeding writes through no link', (t) => {
  const outside = mkdtempSync(join(tmpdir(), 'ui-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, 'README.md'), 'precious');
  const untouched = () => {
    assert.deepEqual(readdirSync(outside), ['README.md']);
    assert.equal(readFileSync(join(outside, 'README.md'), 'utf8'), 'precious');
  };
  /** @type {string[]} */
  const logs = [];
  const log = (/** @type {string} */ line) => void logs.push(line);

  // `recipes` is the host's: a real directory takes the link's place.
  const first = setup(t, { log });
  symlinkSync(outside, join(first.dir, 'recipes'));
  first.workspace.start();
  untouched();
  assert.deepEqual(logs, []);
  assert.ok(lstatSync(join(first.dir, 'recipes')).isDirectory() && existsSync(join(first.dir, 'recipes', 'counter.md')));

  // `ui` is not: the link stays, and is said to be wrong.
  const second = setup(t, { log });
  symlinkSync(outside, join(second.dir, 'ui'));
  assert.match(second.workspace.start().errors[0], /^ui: must be a real directory/);
  untouched();
  const third = setup(t, { log });
  mkdirSync(join(third.dir, 'ui'));
  symlinkSync(outside, join(third.dir, 'ui', 'widgets'));
  assert.match(third.workspace.start().errors[0], /^widgets\/: must be a real directory/);
  untouched();
  assert.equal(logs.length, 2);
  assert.match(logs[0], /could not seed ui: must be a real directory, not a link/);
  assert.match(logs[1], /could not seed ui\/widgets: must be a real directory, not a link/);
});

test('the revision grows by one when the document changes, and only then', (t) => {
  const { workspace, write, seen } = setup(t);
  workspace.start();
  assert.equal(workspace.refresh().revision, 1);
  write('widgets/b.json', label('b'));
  const two = workspace.refresh();
  assert.equal(two.revision, 2);
  assert.deepEqual(two.panel, {
    version: 1, revision: 2, title: 'agent panel', layout: { gap: 16, padding: 24, rows: [['b']] },
    widgets: [{ id: 'b', root: { type: 'label', text: 'b' } }],
  });
  assert.deepEqual(Object.keys(two.panel ?? {}), ['version', 'revision', 'title', 'layout', 'widgets']);
  assert.equal(workspace.refresh().revision, 2);
  // The same content in another shape: no new revision.
  write('widgets/b.json', '\ufeff{ "root" : {"text":"b",\n "type":"label"} }\n');
  assert.equal(workspace.refresh().revision, 2);
  write('widgets/a.json', label('a'));
  write('layout.json', '{"rows":[["b","a"]],"title":"mine"}');
  const three = workspace.refresh();
  assert.equal(three.revision, 3);
  assert.equal(three.panel?.title, 'mine');
  assert.deepEqual(three.panel?.layout.rows, [['b', 'a']]);
  assert.deepEqual(seen.map((s) => [s.revision, s.panelChanged]), [[2, true], [3, true]]);
  assert.equal(workspace.composed().actions.size, 0);
});

test('a half-written or invalid file keeps its last valid version; errors come and go without a new revision', (t) => {
  const { dir, workspace, write, seen } = setup(t);
  workspace.start();
  write('widgets/a.json', label('first'));
  write('widgets/b.json', label('b'));
  assert.equal(workspace.refresh().revision, 2);

  write('widgets/a.json', '{"root":{"type":"label","te');
  const broken = workspace.refresh();
  assert.equal(broken.revision, 2);
  assert.equal(broken.panel?.widgets[0].root.text, 'first');
  assert.equal(broken.errors.length, 1);
  assert.match(broken.errors[0], /^widgets\/a\.json: is not valid JSON \(.*\); write one complete JSON object$/);
  assert.match(broken.warnings[0], /last valid version/);
  assert.deepEqual(seen[seen.length - 1], { revision: 2, ids: ['a', 'b'], errors: broken.errors, panelChanged: false });

  write('widgets/a.json', '');
  assert.match(workspace.refresh().errors[0], /^widgets\/a\.json: is empty/);
  write('widgets/a.json', JSON.stringify({ root: { type: 'label', text: 'x', colour: 'red' } }));
  const refused = workspace.refresh();
  assert.equal(refused.errors[0], 'widgets/a.json: root.colour: unknown property (a label may have: type, text, grow, width, height)');
  assert.equal(refused.revision, 2);

  write('widgets/a.json', label('second'));
  const fixed = workspace.refresh();
  assert.deepEqual([fixed.revision, fixed.errors, fixed.warnings, fixed.panel?.widgets[0].root.text], [3, [], [], 'second']);

  // A widget that was never valid is simply not there; removing a file removes the widget.
  write('widgets/c.json', '[]');
  assert.deepEqual(workspace.refresh().panel?.widgets.map((w) => w.id), ['a', 'b']);
  rmSync(join(dir, 'ui/widgets/a.json'));
  rmSync(join(dir, 'ui/widgets/c.json'));
  const less = workspace.refresh();
  assert.deepEqual([less.revision, less.panel?.widgets.map((w) => w.id), less.errors], [4, ['b'], []]);
  rmSync(join(dir, 'ui'), { recursive: true });
  assert.deepEqual(workspace.refresh(), { revision: 5, panel: null, errors: [], warnings: [] });
});

test('files that are too large, too many, links or oddly named are refused by name', (t) => {
  const { dir, workspace, write } = setup(t);
  const outside = mkdtempSync(join(tmpdir(), 'ui-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, 'secret.json'), label('secret'));
  workspace.start();
  write('widgets/ok.json', label('ok'));
  write('widgets/big.json', JSON.stringify({ root: { type: 'label', text: 'x' }, pad: 'x'.repeat(LIMITS.file_bytes) }));
  write('widgets/Bad Name.json', label('x'));
  write('widgets/.hidden.json', '{not json');
  write('widgets/notes.txt', 'ignored');
  write('other.json', '{not json');
  symlinkSync(join(outside, 'secret.json'), join(dir, 'ui/widgets/link.json'));
  mkdirSync(join(dir, 'ui/widgets/dir.json'));
  const state = workspace.refresh();
  assert.deepEqual(state.panel?.widgets.map((w) => w.id), ['ok']);
  assert.deepEqual(state.errors.map((e) => e.replace(/\d{5,}/, 'N')).sort(), [
    'widgets/Bad Name.json: left out because of its name; a widget file is <id>.json, where id is a lower-case letter and then up to 31 of a-z, 0-9, _ and -, such as timer.json',
    'widgets/big.json: is N bytes; a file may be at most 65536',
    'widgets/dir.json: is not a plain file; write the JSON into a regular file',
    'widgets/link.json: is not a plain file; write the JSON into a regular file',
  ]);
  assert.equal(JSON.stringify(state).includes('secret'), false);

  for (let i = 0; i < MAX_WIDGET_FILES + 5; i++) write(`widgets/w${String(i).padStart(2, '0')}.json`, label(String(i)));
  const many = workspace.refresh();
  assert.equal(many.panel?.widgets.length, LIMITS.widgets);
  assert.ok(many.errors.some((e) => e.startsWith(`widgets/: has ${MAX_WIDGET_FILES + 10} files; only the first ${MAX_WIDGET_FILES} are read`)));

  // ui/ itself replaced by a link: nothing behind it is read.
  rmSync(join(dir, 'ui'), { recursive: true });
  mkdirSync(join(outside, 'widgets'));
  writeFileSync(join(outside, 'widgets', 'spy.json'), label('spy'));
  symlinkSync(outside, join(dir, 'ui'));
  const linked = workspace.refresh();
  assert.deepEqual([linked.panel, linked.errors], [null, ['ui: must be a real directory in the workspace, not a link or a file']]);
});

test('check reads the files now and reports what is shown', (t) => {
  const { workspace, write, seen } = setup(t);
  workspace.start();
  write('widgets/timer.json', JSON.stringify({ title: 'kitchen timer', root: { type: 'column', children: [{ type: 'divider' }, { type: 'divider' }] } }));
  write('widgets/bad.json', '{"root":{"type":"image"}}');
  write('layout.json', '{"rows":[["timer","ghost"]]}');
  const check = workspace.check();
  assert.deepEqual(check, {
    ok: false,
    errors: ['widgets/bad.json: root.type: "image" is reserved for later and not available in v1; use one of column, row, spacer, divider, label, text, value, status, badge, progress, button, toggle, slider'],
    warnings: ['layout.json: rows names "ghost", which is not a valid widget (widgets/ghost.json); it is left out'],
    widgets: [{ id: 'timer', title: 'kitchen timer', nodes: 3 }],
    node_count: 3,
    limits: LIMITS,
  });
  assert.equal(check.limits.widgets, 8);
  // It published what it found.
  assert.equal(seen.length, 1);
  assert.equal(workspace.current().revision, 2);
  write('widgets/bad.json', '{"root":{"type":"divider"}}');
  assert.equal(workspace.check().ok, true);
  assert.equal(workspace.check().node_count, 4);
});

test('the watcher sees writes, temp-file renames, removals and a directory made anew', async (t) => {
  const { dir, workspace, write, seen, until } = setup(t, { watch: true, pollMs: 0, debounceMs: 20 });
  workspace.start();
  // On macOS, libuv starts the FSEvents stream asynchronously on a background thread; give it a moment to arm.
  await new Promise((r) => setTimeout(r, process.platform === 'darwin' ? 120 : 25));
  write('widgets/a.json', label('one'));
  await until(() => seen.some((s) => s.ids.join() === 'a'));
  assert.equal(workspace.current().revision, 2);

  // As editors and agents write: a temporary file, then a rename over the target.
  writeFileSync(join(dir, 'ui/widgets/.a.json.tmp'), label('two'));
  renameSync(join(dir, 'ui/widgets/.a.json.tmp'), join(dir, 'ui/widgets/a.json'));
  await until(() => workspace.current().panel?.widgets[0].root.text === 'two');

  // Written in two halves: whatever is seen in between, the end is right and no revision is skipped back.
  write('widgets/b.json', '{"root":{"type":"la');
  await new Promise((r) => setTimeout(r, 30));
  write('widgets/b.json', label('b'));
  await until(() => workspace.current().panel?.widgets.length === 2 && workspace.current().errors.length === 0);

  write('layout.json', '{"rows":[["b","a"]]}');
  await until(() => workspace.current().panel?.layout.rows.length === 1);
  rmSync(join(dir, 'ui/widgets/a.json'));
  await until(() => workspace.current().panel?.widgets.length === 1);

  // The directory is removed and made anew: the watch follows.
  rmSync(join(dir, 'ui/widgets'), { recursive: true });
  await until(() => workspace.current().panel === null);
  mkdirSync(join(dir, 'ui/widgets'));
  // Wait for `ui/`'s watcher + debounce to re-watch `ui/widgets` and for macOS FSEvents to arm.
  await new Promise((r) => setTimeout(r, process.platform === 'darwin' ? 200 : 80));
  write('widgets/c.json', label('c'));
  await until(() => workspace.current().panel?.widgets[0]?.id === 'c');

  const revisions = seen.filter((s) => s.panelChanged).map((s) => s.revision);
  assert.deepEqual(revisions, revisions.map((_, i) => i + 2));
  workspace.close();
  const count = seen.length;
  write('widgets/d.json', label('d'));
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(seen.length, count);
});

test('without fs.watch the poll alone finds changes', async (t) => {
  const { dir, workspace, write, seen, until } = setup(t, { watch: false, pollMs: 25, debounceMs: 10 });
  workspace.start();
  write('widgets/a.json', label('one'));
  await until(() => workspace.current().panel?.widgets.length === 1);
  write('widgets/a.json', label('two!'));
  await until(() => workspace.current().panel?.widgets[0].root.text === 'two!');
  rmSync(join(dir, 'ui'), { recursive: true });
  await until(() => workspace.current().panel === null);
  assert.equal(seen.length, 3);
});
