import assert from 'node:assert/strict';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SNAPSHOT_LIMITS, createChangeSessions, describeChange } from '../src/ui/changes.js';

/** @param {import('node:test').TestContext} t */
function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ui-changes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'ui', 'widgets'), { recursive: true });
  /** @param {string} rel @param {string} text */
  const write = (rel, text) => {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), text);
  };
  return { dir, write };
}

/** Everything under `root`: path → kind, mode and bytes. @param {string} root */
function tree(root) {
  /** @type {Record<string, string>} */
  const out = {};
  /** @param {string} rel */
  const walk = (rel) => {
    for (const name of readdirSync(join(root, rel)).sort()) {
      const path = rel ? `${rel}/${name}` : name;
      const s = lstatSync(join(root, path));
      if (s.isSymbolicLink()) out[path] = `link ${readlinkSync(join(root, path))}`;
      else if (s.isDirectory()) {
        out[path] = 'dir';
        walk(path);
      } else out[path] = `file ${(s.mode & 0o777).toString(8)} ${readFileSync(join(root, path)).toString('base64')}`;
    }
  };
  walk('');
  return out;
}

/** @param {Array<[string, 'added' | 'updated' | 'removed']>} list */
const label = (list) => describeChange(list.map(([path, kind]) => ({ path, kind })))?.label;

test('labels: one widget, several, the layout, other files, and mixtures', () => {
  assert.equal(describeChange([]), null);
  assert.equal(label([['widgets/timer.json', 'added']]), 'Added the timer widget');
  assert.equal(label([['widgets/timer.json', 'updated']]), 'Updated the timer widget');
  assert.equal(label([['widgets/kit.json', 'removed']]), 'Removed the kit widget');
  assert.equal(label([['layout.json', 'updated']]), 'Updated the layout');
  assert.equal(label([['layout.json', 'added']]), 'Added the layout');
  assert.equal(label([['layout.json', 'removed']]), 'Removed the layout');
  assert.equal(label([['widgets/a.json', 'updated'], ['widgets/b.json', 'updated']]), 'Updated 2 widgets');
  assert.equal(label([['widgets/a.json', 'added'], ['widgets/b.json', 'added'], ['widgets/c.json', 'added']]), 'Added 3 widgets');
  assert.equal(label([['widgets/timer.json', 'added'], ['layout.json', 'updated']]), 'Added the timer widget, updated the layout');
  assert.equal(label([['widgets/a.json', 'added'], ['widgets/b.json', 'updated'], ['widgets/c.json', 'updated'], ['widgets/d.json', 'removed']]),
    'Added the a widget, updated 2 widgets, removed the d widget');
  assert.equal(label([['notes.md', 'added']]), 'Changed 1 other file');
  assert.equal(label([['notes.md', 'added'], ['widgets/Bad.json', 'updated'], ['widgets/sub/a.json', 'removed']]), 'Changed 3 other files');
  assert.equal(label([['widgets/a.json', 'updated'], ['notes.md', 'removed']]), 'Updated the a widget, changed 1 other file');

  // Too long for the bar: counts instead of names.
  const long = 'w'.repeat(32);
  const mixed = describeChange([
    { path: `widgets/${long}.json`, kind: 'added' }, { path: `widgets/x${long.slice(1)}.json`, kind: 'updated' },
    { path: `widgets/y${long.slice(1)}.json`, kind: 'removed' }, { path: 'layout.json', kind: 'updated' }, { path: 'a.txt', kind: 'added' },
  ]);
  assert.equal(mixed?.label, 'Changed 3 widgets, the layout and 1 other file');
  assert.deepEqual(mixed?.changes, [
    { kind: 'added', what: 'widget', id: long }, { kind: 'updated', what: 'widget', id: `x${long.slice(1)}` },
    { kind: 'removed', what: 'widget', id: `y${long.slice(1)}` }, { kind: 'updated', what: 'layout' }, { kind: 'added', what: 'other' },
  ]);
  // Whatever the mixture, a label fits the bar and the list is bounded.
  /** @type {Array<{ path: string, kind: 'added' | 'updated' | 'removed' }>} */
  const many = [];
  for (let i = 0; i < 200; i++) many.push({ path: i % 3 ? `widgets/${'abcdefgh'[i % 8]}${'z'.repeat(30)}${i % 10}.json` : `other${i}`, kind: (/** @type {const} */ (['added', 'updated', 'removed']))[i % 3] });
  for (let n = 1; n <= many.length; n++) {
    const change = describeChange(many.slice(0, n));
    assert.ok(change && change.label.length <= SNAPSHOT_LIMITS.label_chars && change.label.length > 0, change?.label);
    assert.ok(change.changes.length <= SNAPSHOT_LIMITS.changes);
  }
});

test('a turn that changes nothing leaves no change and no snapshot', (t) => {
  const { dir, write } = workspace(t);
  write('ui/widgets/a.json', '{"a":1}');
  const sessions = createChangeSessions({ dir });
  assert.equal(sessions.pending(), null);
  assert.equal(sessions.snapshot(), false);
  assert.equal(sessions.inTurn(), true);
  assert.ok(existsSync(join(dir, '.snapshots', 'pending.json')));
  // Rewritten with the same bytes: not a change.
  write('ui/widgets/a.json', '{"a":1}');
  write('ui/.hidden', 'dotfiles are ignored');
  assert.equal(sessions.diff(), null);
  assert.equal(sessions.inTurn(), false);
  assert.equal(sessions.pending(), null);
  assert.equal(existsSync(join(dir, '.snapshots', 'pending.json')), false);
  assert.equal(sessions.keep(), false);
  assert.deepEqual(sessions.undo(), { ok: false, message: 'There is no change to undo.' });
  assert.equal(sessions.diff(), null);
});

test('undo restores the tree exactly and touches nothing outside ui/', (t) => {
  const { dir, write } = workspace(t);
  write('AGENTS.md', 'host file');
  write('state.json', '{"state":{}}');
  write('outside.txt', 'mine');
  write('ui/layout.json', '{"rows":[["a"]]}');
  write('ui/widgets/a.json', '{"root":{"type":"divider"}}\n');
  write('ui/widgets/b.json', Buffer.from([0x7b, 0x7d, 0x0a, 0xff, 0x00]).toString('latin1'));
  writeFileSync(join(dir, 'ui/widgets/b.json'), Buffer.from([0x7b, 0x7d, 0x0a, 0xff, 0x00]));
  write('ui/widgets/c.json', 'c');
  write('ui/notes/todo.md', 'notes');
  write('ui/.keep', 'dot');
  mkdirSync(join(dir, 'ui', 'empty'));
  chmodSync(join(dir, 'ui/widgets/c.json'), 0o640);
  const before = tree(dir);

  const sessions = createChangeSessions({ dir });
  sessions.snapshot();
  delete before['.snapshots'];
  delete before['.snapshots/pending.json'];
  // The turn: update, remove, add, move things about.
  write('ui/widgets/a.json', '{"root":{"type":"label","text":"new"}}');
  rmSync(join(dir, 'ui/widgets/b.json'));
  write('ui/widgets/c.json', 'c2');
  chmodSync(join(dir, 'ui/widgets/c.json'), 0o600);
  write('ui/widgets/d.json', 'd');
  write('ui/layout.json', '{"rows":[["d"]]}');
  rmSync(join(dir, 'ui/notes'), { recursive: true });
  write('ui/notes', 'now a file');
  rmSync(join(dir, 'ui/empty'), { recursive: true });
  write('ui/deep/er/x.txt', 'x');
  write('ui/.keep', 'dot changed');
  write('ui/.new', 'new dot');
  write('outside.txt', 'mine, changed by the agent');

  const change = sessions.diff();
  assert.equal(change?.label, 'Changed 4 widgets, the layout and 3 other files');
  assert.deepEqual(change?.changes, [
    { kind: 'added', what: 'widget', id: 'd' }, { kind: 'updated', what: 'widget', id: 'a' }, { kind: 'updated', what: 'widget', id: 'c' },
    { kind: 'removed', what: 'widget', id: 'b' }, { kind: 'updated', what: 'layout' }, { kind: 'added', what: 'other' }, { kind: 'removed', what: 'other' },
  ]);
  assert.deepEqual(sessions.pending(), change);

  assert.deepEqual(sessions.undo(), { ok: true });
  assert.equal(sessions.pending(), null);
  const after = tree(dir);
  delete after['.snapshots'];
  // Outside ui/ and in dotfiles the agent's changes stay: Undo does not own them.
  assert.equal(readFileSync(join(dir, 'outside.txt'), 'utf8'), 'mine, changed by the agent');
  assert.equal(readFileSync(join(dir, 'ui/.keep'), 'utf8'), 'dot changed');
  assert.equal(readFileSync(join(dir, 'ui/.new'), 'utf8'), 'new dot');
  for (const path of ['outside.txt', 'ui/.keep', 'ui/.new']) {
    delete after[path];
    delete before[path];
  }
  assert.deepEqual(after, before);
  assert.deepEqual(readdirSync(join(dir, '.snapshots')), []);
});

test('keep clears the change; a new turn keeps a pending one', (t) => {
  const { dir, write } = workspace(t);
  const sessions = createChangeSessions({ dir });
  sessions.snapshot();
  write('ui/widgets/timer.json', '1');
  assert.equal(sessions.diff()?.label, 'Added the timer widget');
  assert.equal(sessions.keep(), true);
  assert.equal(sessions.pending(), null);
  assert.equal(sessions.keep(), false);
  assert.equal(readFileSync(join(dir, 'ui/widgets/timer.json'), 'utf8'), '1');

  sessions.snapshot();
  write('ui/widgets/timer.json', '2');
  assert.equal(sessions.diff()?.label, 'Updated the timer widget');
  // The next turn begins while that is pending: it is kept, and undo goes back to "2" only.
  assert.equal(sessions.snapshot(), true);
  assert.equal(sessions.pending(), null);
  write('ui/widgets/timer.json', '3');
  rmSync(join(dir, 'ui/widgets/timer.json'));
  assert.equal(sessions.diff()?.label, 'Removed the timer widget');
  assert.deepEqual(sessions.undo(), { ok: true });
  assert.equal(readFileSync(join(dir, 'ui/widgets/timer.json'), 'utf8'), '2');
});

test('a pending change survives a restart; so does a turn that never ended', (t) => {
  const { dir, write } = workspace(t);
  write('ui/widgets/a.json', 'before');
  const first = createChangeSessions({ dir });
  first.snapshot();
  write('ui/widgets/a.json', 'after');
  write('ui/widgets/b.json', 'new');
  const change = first.diff();
  assert.equal(change?.label, 'Added the b widget, updated the a widget');

  const second = createChangeSessions({ dir });
  assert.equal(second.pending(), null);
  assert.deepEqual(second.load(), change);
  assert.deepEqual(second.pending(), change);
  assert.deepEqual(second.undo(), { ok: true });
  assert.equal(readFileSync(join(dir, 'ui/widgets/a.json'), 'utf8'), 'before');
  assert.equal(existsSync(join(dir, 'ui/widgets/b.json')), false);
  assert.equal(createChangeSessions({ dir }).load(), null);

  // The bridge dies in the middle of a turn.
  const third = createChangeSessions({ dir });
  third.snapshot();
  write('ui/layout.json', '{}');
  const fourth = createChangeSessions({ dir });
  assert.equal(fourth.load()?.label, 'Added the layout');
  assert.equal(fourth.keep(), true);
  assert.equal(createChangeSessions({ dir }).load(), null);

  // It dies in a turn that had changed nothing: nothing is pending afterwards.
  const fifth = createChangeSessions({ dir });
  fifth.snapshot();
  assert.equal(createChangeSessions({ dir }).load(), null);
  assert.equal(existsSync(join(dir, '.snapshots', 'pending.json')), false);
});

test('a saved snapshot that was tampered with is dropped, never obeyed', (t) => {
  const { dir, write } = workspace(t);
  const b64 = Buffer.from('evil').toString('base64');
  const file = join(dir, '.snapshots', 'pending.json');
  mkdirSync(join(dir, '.snapshots'));
  /** @type {string[]} */
  const logged = [];
  const cases = [
    '{not json',
    JSON.stringify({ version: 2, files: {}, dirs: [], skipped: [] }),
    JSON.stringify({ version: 1, files: { '../evil.txt': { mode: 0o644, data_b64: b64 } }, dirs: [], skipped: [] }),
    JSON.stringify({ version: 1, files: { '/etc/evil': { mode: 0o644, data_b64: b64 } }, dirs: [], skipped: [] }),
    JSON.stringify({ version: 1, files: { 'widgets/../../evil.txt': { mode: 0o644, data_b64: b64 } }, dirs: [], skipped: [] }),
    JSON.stringify({ version: 1, files: { 'widgets\\..\\evil.txt': { mode: 0o644, data_b64: b64 } }, dirs: [], skipped: [] }),
    JSON.stringify({ version: 1, files: { '.hidden': { mode: 0o644, data_b64: b64 } }, dirs: [], skipped: [] }),
    JSON.stringify({ version: 1, files: { 'a.json': { mode: 'x', data_b64: b64 } }, dirs: [], skipped: [] }),
    JSON.stringify({ version: 1, files: { 'a.json': { mode: 0o644, data_b64: 'A'.repeat(100_000) } }, dirs: [], skipped: [] }),
    JSON.stringify({ version: 1, files: {}, dirs: ['../x'], skipped: [] }),
    JSON.stringify({ version: 1, files: [], dirs: {}, skipped: 5 }),
    'null',
  ];
  for (const text of cases) {
    writeFileSync(file, text);
    const sessions = createChangeSessions({ dir, log: (line) => logged.push(line) });
    assert.equal(sessions.load(), null, text.slice(0, 60));
    assert.equal(existsSync(file), false);
    assert.equal(sessions.undo().ok, false);
  }
  assert.equal(logged.length, cases.length);
  assert.deepEqual(readdirSync(dir).sort(), ['.snapshots', 'ui']);

  // A snapshot with a set-uid mode is restored as a plain data file.
  write('ui/widgets/a.json', 'now');
  writeFileSync(file, JSON.stringify({ version: 1, files: { 'widgets/a.json': { mode: 0o4777, data_b64: b64 } }, dirs: ['widgets'], skipped: [] }));
  const sessions = createChangeSessions({ dir });
  assert.equal(sessions.load()?.label, 'Updated the a widget');
  assert.deepEqual(sessions.undo(), { ok: true });
  assert.equal(readFileSync(join(dir, 'ui/widgets/a.json'), 'utf8'), 'evil');
  assert.equal(lstatSync(join(dir, 'ui/widgets/a.json')).mode & 0o7777, 0o666);
});

test('links and oversized files are never followed, read or overwritten', (t) => {
  const { dir, write } = workspace(t);
  const outside = mkdtempSync(join(tmpdir(), 'ui-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, 'secret.json'), 'secret');
  mkdirSync(join(outside, 'dir'));
  writeFileSync(join(outside, 'dir', 'kept.txt'), 'kept');
  write('ui/widgets/a.json', 'a');
  write('ui/widgets/huge.json', 'x'.repeat(SNAPSHOT_LIMITS.file_bytes + 1));
  symlinkSync(join(outside, 'secret.json'), join(dir, 'ui/widgets/old-link.json'));

  const sessions = createChangeSessions({ dir });
  sessions.snapshot();
  const saved = readFileSync(join(dir, '.snapshots', 'pending.json'), 'utf8');
  assert.equal(saved.includes(Buffer.from('secret').toString('base64')), false);
  assert.ok(saved.length < 10_000);
  // The turn: links to the outside, a directory swapped for a link, the big file changed.
  symlinkSync(join(outside, 'secret.json'), join(dir, 'ui/widgets/link.json'));
  symlinkSync(join(outside, 'dir'), join(dir, 'ui/linked-dir'));
  rmSync(join(dir, 'ui/widgets/a.json'));
  write('ui/widgets/huge.json', 'y'.repeat(SNAPSHOT_LIMITS.file_bytes + 2));
  const change = sessions.diff();
  assert.equal(change?.label, 'Added the link widget, removed the a widget, changed 1 other file');
  assert.deepEqual(sessions.undo(), { ok: true });
  assert.deepEqual(readdirSync(join(dir, 'ui')).sort(), ['widgets']);
  assert.deepEqual(readdirSync(join(dir, 'ui/widgets')).sort(), ['a.json', 'huge.json', 'old-link.json']);
  assert.equal(readFileSync(join(dir, 'ui/widgets/huge.json'), 'utf8')[0], 'y');
  assert.equal(readFileSync(join(outside, 'secret.json'), 'utf8'), 'secret');
  assert.equal(readFileSync(join(outside, 'dir', 'kept.txt'), 'utf8'), 'kept');

  // The whole of ui/ swapped for a link: undo puts a real directory back and leaves the target alone.
  sessions.snapshot();
  rmSync(join(dir, 'ui'), { recursive: true });
  symlinkSync(join(outside, 'dir'), join(dir, 'ui'));
  assert.equal(sessions.diff()?.label, 'Removed the a widget');
  assert.deepEqual(sessions.undo(), { ok: true });
  assert.equal(lstatSync(join(dir, 'ui')).isDirectory(), true);
  assert.equal(readFileSync(join(dir, 'ui/widgets/a.json'), 'utf8'), 'a');
  assert.deepEqual(readdirSync(join(outside, 'dir')), ['kept.txt']);
});

test('a snapshot is bounded in files and bytes', (t) => {
  const { dir, write } = workspace(t);
  for (let i = 0; i < SNAPSHOT_LIMITS.files + 10; i++) write(`ui/notes/n${String(i).padStart(3, '0')}.txt`, 'x'.repeat(20_000));
  const sessions = createChangeSessions({ dir });
  sessions.snapshot();
  const saved = JSON.parse(readFileSync(join(dir, '.snapshots', 'pending.json'), 'utf8'));
  const kept = Object.keys(saved.files).length;
  assert.ok(kept <= SNAPSHOT_LIMITS.files && kept * 20_000 <= SNAPSHOT_LIMITS.total_bytes && kept > 40, String(kept));
  assert.equal(saved.skipped.length, SNAPSHOT_LIMITS.files + 10 - kept);
  // A skipped file can change without counting, and undo leaves it alone.
  write('ui/notes/n073.txt', 'y'.repeat(20_000));
  assert.equal(sessions.diff(), null);
  sessions.snapshot();
  write('ui/notes/n073.txt', 'z'.repeat(20_000));
  write('ui/notes/n000.txt', 'changed');
  assert.equal(sessions.diff()?.label, 'Changed 1 other file');
  assert.deepEqual(sessions.undo(), { ok: true });
  assert.equal(readFileSync(join(dir, 'ui/notes/n073.txt'), 'utf8')[0], 'z');
  assert.equal(readFileSync(join(dir, 'ui/notes/n000.txt'), 'utf8').length, 20_000);
});

test('undo never deletes what it did not save, also when the turn pushes ui/ past the limits', (t) => {
  const { dir, write } = workspace(t);
  write('ui/widgets/a.json', '{}');
  write('ui/widgets/big.txt', 'x'.repeat(SNAPSHOT_LIMITS.file_bytes + 1));
  write('ui/widgets/.keep', 'k');
  write('ui/plain/b.txt', 'b');
  mkdirSync(join(dir, 'ui', 'z-empty'));
  const before = tree(join(dir, 'ui'));
  for (const restart of [false, true]) {
    let sessions = createChangeSessions({ dir });
    sessions.snapshot();
    // These sort before `plain/` and `widgets/`, which are no longer looked into.
    for (let i = 0; i < SNAPSHOT_LIMITS.entries; i++) write(`ui/a${i}.txt`, '');
    const change = sessions.diff();
    assert.deepEqual(change?.changes, [{ kind: 'added', what: 'other' }], 'nothing that was there is reported');
    if (restart) {
      sessions = createChangeSessions({ dir });
      assert.deepEqual(sessions.load(), change);
    }
    assert.deepEqual(sessions.undo(), { ok: true });
    assert.deepEqual(tree(join(dir, 'ui')), before);
  }
});

test('undo restores a file that was beyond the limits after the turn', (t) => {
  const { dir, write } = workspace(t);
  write('ui/widgets/a.json', 'before');
  const sessions = createChangeSessions({ dir });
  sessions.snapshot();
  for (let i = 0; i < SNAPSHOT_LIMITS.entries; i++) write(`ui/a${i}.txt`, '');
  write('ui/widgets/a.json', 'after');
  write('ui/widgets/new.json', 'new');
  assert.ok(sessions.diff()?.changes.some((c) => c.kind === 'updated' && c.id === 'a'));
  assert.deepEqual(sessions.undo(), { ok: true });
  assert.equal(readFileSync(join(dir, 'ui/widgets/a.json'), 'utf8'), 'before');
  assert.deepEqual(readdirSync(join(dir, 'ui/widgets')), ['a.json'], 'the new one came into view once there was room');
});

test('what was skipped before the turn is remembered over a restart, however much it is', (t) => {
  const { dir, write } = workspace(t);
  const count = SNAPSHOT_LIMITS.entries * 3;
  for (let i = 0; i < count; i++) write(`ui/old${i}.txt`, 'mine');
  write('ui/odd\\name.txt', 'mine');
  const first = createChangeSessions({ dir });
  first.snapshot();
  write('ui/widgets/a.json', '{}');
  write('ui/a.txt', 'new');
  first.diff();
  const second = createChangeSessions({ dir });
  second.load();
  second.undo();
  assert.equal(readdirSync(join(dir, 'ui')).filter((n) => n.startsWith('o')).length, count + 1);
  assert.equal(existsSync(join(dir, 'ui/a.txt')), false);
});

test('undo leaves a new directory that is too large to look through, and says that it did', (t) => {
  const { dir, write } = workspace(t);
  const sessions = createChangeSessions({ dir });
  sessions.snapshot();
  // Below the depth of a snapshot, so that it is one entry.
  for (let i = 0; i < 5001; i++) write(`ui/a/b/c/d/e/${i}`, '');
  write('ui/widgets/a.json', '{}');
  sessions.diff();
  const done = sessions.undo();
  assert.equal(done.ok, false);
  assert.match(done.ok ? '' : done.message, /^Could not restore a\/b\/c\/d/);
  assert.equal(readdirSync(join(dir, 'ui/a/b/c/d/e')).length, 5001);
  assert.equal(existsSync(join(dir, 'ui/widgets/a.json')), false, 'the rest is undone');
  assert.ok(sessions.pending(), 'and can be tried again');
  for (let i = 0; i < 100; i++) rmSync(join(dir, `ui/a/b/c/d/e/${i}`));
  assert.deepEqual(sessions.undo(), { ok: true });
  assert.deepEqual(readdirSync(join(dir, 'ui')), ['widgets']);
});
