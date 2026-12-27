import { lstatSync, mkdirSync, readFileSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { ID_PATTERN, LIMITS } from './schema.js';
import { writeFileAtomic } from './workspace.js';

/**
 * Change sessions (design §7.6): what one turn of the agent did to `ui/`, for the player's Keep
 * and Undo.
 *
 * Before a turn the tree is copied into memory and to `<workspace>/.snapshots/pending.json`, so
 * that a pending change outlives the bridge. After the turn the copy is compared with the disk.
 * Undo puts the copy back; it writes and deletes only inside `ui/`, never through a link.
 *
 * Bounded: dotfiles are ignored; a file that is too large, a link, and whatever lies beyond the
 * limits is skipped, which means it is neither compared nor ever touched by Undo.
 */

/**
 * @typedef {{ kind: 'added' | 'updated' | 'removed', what: 'widget' | 'layout' | 'other', id?: string }} ChangeEntry
 * @typedef {{ label: string, changes: ChangeEntry[] }} Change  As in contract §7.
 *
 * @typedef {object} Snapshot
 * @property {Map<string, { mode: number, data: Buffer }>} files  By path under `ui/`, with `/`.
 * @property {Set<string>} dirs  The directories under `ui/`.
 * @property {Set<string>} skipped  Paths that were there but not copied. A directory stands for all in it.
 *
 * @typedef {object} ChangeSessions
 * @property {() => Change | null} load  Reads a snapshot an earlier run left. Call once at start.
 * @property {() => boolean} snapshot  Before a turn. Keeps what was pending. True if one was.
 * @property {() => Change | null} diff  After the turn: what it changed, which is then pending.
 * @property {() => Change | null} pending
 * @property {() => boolean} inTurn  Between `snapshot()` and `diff()`.
 * @property {() => boolean} keep  False if nothing was pending.
 * @property {() => { ok: true } | { ok: false, message: string }} undo
 */

export const SNAPSHOT_LIMITS = Object.freeze({
  files: 64,
  file_bytes: LIMITS.file_bytes,
  total_bytes: 1024 * 1024,
  depth: 4,
  entries: 256,
  changes: 32,
  label_chars: 80,
});
/** Entries of a new directory that Undo looks through; a larger one it leaves. */
const MAX_REMOVED = 5000;
/** Undo looks again after it made room, as what was beyond the limits may come into view. */
const MAX_PASSES = 8;
const MAX_SNAPSHOT_FILE_BYTES = 4 * 1024 * 1024;
const SEGMENT = /^[^./\\\u0000][^/\\\u0000]{0,99}$/;

/** @param {string} path */
function lstatOrNull(path) {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

/** @param {unknown} rel @returns {rel is string}  A path under `ui/` that Undo may write. */
function safeRel(rel) {
  if (typeof rel !== 'string' || rel.length === 0 || rel.length > 512) return false;
  const parts = rel.split('/');
  return parts.length <= SNAPSHOT_LIMITS.depth + 1 && parts.every((p) => SEGMENT.test(p) && p !== '..');
}

/** @param {Set<string>} skipped @param {string} rel */
function covered(skipped, rel) {
  for (let at = rel; ; at = at.slice(0, at.lastIndexOf('/'))) {
    if (skipped.has(at)) return true;
    if (!at.includes('/')) return false;
  }
}

/** Every directory above one of the paths. @param {Iterable<string>} paths */
function above(paths) {
  /** @type {Set<string>} */
  const out = new Set();
  for (const path of paths) {
    for (let at = path; at.includes('/'); ) {
      at = at.slice(0, at.lastIndexOf('/'));
      out.add(at);
    }
  }
  return out;
}

/** Whether the file at `rel` is there with these bytes, reached through real directories only. @param {string} root @param {string} rel @param {Buffer} data */
function holds(root, rel, data) {
  let path = root;
  const parts = rel.split('/');
  for (const [i, part] of parts.entries()) {
    path = join(path, part);
    const s = lstatOrNull(path);
    if (!s || (i < parts.length - 1 ? !s.isDirectory() : !s.isFile() || s.size !== data.length)) return false;
  }
  try {
    return readFileSync(path).equals(data);
  } catch {
    return false;
  }
}

/**
 * Removes a file, a link, or a directory made since the snapshot. A directory is looked through first, and only what was
 * found in it is removed; dotfiles, and so the directories they are in, stay. @param {string} path
 * @returns {boolean}  False when it is too large to look through, or something resists; nothing is removed that was not seen.
 */
function removeNew(path) {
  const s = lstatOrNull(path);
  if (!s) return true;
  /** @type {string[]} */
  const files = [];
  /** Parents first. @type {string[]} */
  const dirs = [];
  let kept = false;
  if (s.isDirectory()) dirs.push(path);
  else files.push(path);
  try {
    for (let i = 0; i < dirs.length; i++) {
      for (const entry of readdirSync(dirs[i], { withFileTypes: true })) {
        if (files.length + dirs.length >= MAX_REMOVED) return false;
        if (entry.name.startsWith('.')) kept = true;
        else (entry.isDirectory() ? dirs : files).push(join(dirs[i], entry.name));
      }
    }
    for (const file of files) unlinkSync(file);
  } catch {
    return false;
  }
  for (const dir of dirs.reverse()) {
    try {
      rmdirSync(dir);
    } catch {
      if (!kept) return false;
    }
  }
  return true;
}

/**
 * Copies the `ui/` tree.
 * @param {string} dir  The workspace.
 * @returns {Snapshot}
 */
export function takeSnapshot(dir) {
  /** @type {Snapshot} */
  const snap = { files: new Map(), dirs: new Set(), skipped: new Set() };
  const root = join(dir, 'ui');
  const rootStat = lstatOrNull(root);
  if (!rootStat || !rootStat.isDirectory()) return snap;
  let entries = 0;
  let total = 0;
  /** @param {string} rel @param {number} depth */
  const walk = (rel, depth) => {
    let names;
    try {
      names = readdirSync(join(root, rel), { withFileTypes: true });
    } catch (e) {
      // Not an empty tree: against one, everything would count as new.
      if (!rel) throw e;
      snap.skipped.add(rel);
      return;
    }
    names.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of names) {
      if (entry.name.startsWith('.')) continue;
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      entries += 1;
      if (entries > SNAPSHOT_LIMITS.entries || !SEGMENT.test(entry.name)) {
        snap.skipped.add(path);
      } else if (entry.isDirectory()) {
        if (depth >= SNAPSHOT_LIMITS.depth) {
          snap.skipped.add(path);
        } else {
          snap.dirs.add(path);
          walk(path, depth + 1);
        }
      } else if (entry.isFile()) {
        const s = lstatOrNull(join(root, path));
        if (!s || !s.isFile() || s.size > SNAPSHOT_LIMITS.file_bytes || snap.files.size >= SNAPSHOT_LIMITS.files || total + s.size > SNAPSHOT_LIMITS.total_bytes) {
          snap.skipped.add(path);
          continue;
        }
        try {
          const data = readFileSync(join(root, path));
          if (data.length > SNAPSHOT_LIMITS.file_bytes) {
            snap.skipped.add(path);
            continue;
          }
          total += data.length;
          snap.files.set(path, { mode: s.mode & 0o777, data });
        } catch {
          snap.skipped.add(path);
        }
      } else {
        snap.skipped.add(path);
      }
    }
  };
  walk('', 1);
  return snap;
}

/**
 * What differs between a snapshot and the disk now, one entry per path.
 * @param {Snapshot} before
 * @param {string} dir  The workspace.
 * @returns {Array<{ path: string, kind: 'added' | 'updated' | 'removed' }>}
 */
export function diffSnapshot(before, dir) {
  const now = takeSnapshot(dir);
  /** @type {Array<{ path: string, kind: 'added' | 'updated' | 'removed' }>} */
  const out = [];
  for (const [path, file] of before.files) {
    const current = now.files.get(path);
    if (current) {
      if (!current.data.equals(file.data)) out.push({ path, kind: 'updated' });
    } else if (covered(now.skipped, path) || now.dirs.has(path)) {
      // Beyond the limits now, which says nothing about the file itself.
      if (!holds(join(dir, 'ui'), path, file.data)) out.push({ path, kind: 'updated' });
    } else {
      out.push({ path, kind: 'removed' });
    }
  }
  const holdsSkipped = above(before.skipped);
  for (const path of [...now.files.keys(), ...now.skipped]) {
    if (before.files.has(path) || covered(before.skipped, path)) continue;
    // A directory that was there before and only lies beyond the limits now. What is new in it cannot be told.
    if (now.skipped.has(path) && (before.dirs.has(path) || holdsSkipped.has(path)) && lstatOrNull(join(dir, 'ui', path))?.isDirectory()) continue;
    // A file where a directory was: its files are reported as removed already.
    out.push({ path, kind: 'added' });
  }
  out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return out;
}

/**
 * The entries and the label of a change (contract §7, design §7.6).
 * @param {Array<{ path: string, kind: 'added' | 'updated' | 'removed' }>} paths
 * @returns {Change | null}  Null when nothing differs.
 */
export function describeChange(paths) {
  if (paths.length === 0) return null;
  /** @type {ChangeEntry[]} */
  const widgets = [];
  /** @type {ChangeEntry[]} */
  const layout = [];
  /** @type {Record<string, number>} */
  const other = { added: 0, updated: 0, removed: 0 };
  for (const { path, kind } of paths) {
    const m = /^widgets\/([^/]+)\.json$/.exec(path);
    if (m && ID_PATTERN.test(m[1])) widgets.push({ kind, what: 'widget', id: m[1] });
    else if (path === 'layout.json') layout.push({ kind, what: 'layout' });
    else other[kind] += 1;
  }
  const kinds = /** @type {const} */ (['added', 'updated', 'removed']);
  const verb = { added: 'added', updated: 'updated', removed: 'removed' };
  /** @type {ChangeEntry[]} */
  const changes = [];
  /** @type {string[]} */
  const parts = [];
  for (const kind of kinds) {
    const list = widgets.filter((w) => w.kind === kind);
    changes.push(...list);
    if (list.length === 1) parts.push(`${verb[kind]} the ${list[0].id} widget`);
    else if (list.length > 1) parts.push(`${verb[kind]} ${list.length} widgets`);
  }
  for (const entry of layout) {
    changes.push(entry);
    parts.push(`${verb[entry.kind]} the layout`);
  }
  let others = 0;
  for (const kind of kinds) {
    others += other[kind];
    if (other[kind] > 0) changes.push({ kind, what: 'other' });
  }
  if (others > 0) parts.push(`changed ${others === 1 ? '1 other file' : `${others} other files`}`);

  let label = parts.join(', ');
  if (label.length > SNAPSHOT_LIMITS.label_chars) {
    const short = [];
    if (widgets.length > 0) short.push(widgets.length === 1 ? '1 widget' : `${widgets.length} widgets`);
    if (layout.length > 0) short.push('the layout');
    if (others > 0) short.push(others === 1 ? '1 other file' : `${others} other files`);
    label = `changed ${short.length === 3 ? `${short[0]}, ${short[1]} and ${short[2]}` : short.join(' and ')}`;
  }
  label = label.charAt(0).toUpperCase() + label.slice(1);
  return { label, changes: changes.slice(0, SNAPSHOT_LIMITS.changes) };
}

/**
 * Puts the tree back as the snapshot has it.
 * @param {Snapshot} before
 * @param {string} dir  The workspace.
 * @returns {string[]}  The paths that could not be restored.
 */
export function restoreSnapshot(before, dir) {
  const root = join(dir, 'ui');
  /** @type {string[]} */
  const failed = [];
  /** Makes `rel` a real directory, removing a file or link that is in its place. @param {string} rel */
  const ensureDir = (rel) => {
    let path = root;
    for (const part of ['', ...(rel ? rel.split('/') : [])]) {
      if (part) path = join(path, part);
      const s = lstatOrNull(path);
      if (s && !s.isDirectory()) unlinkSync(path);
      if (!s || !s.isDirectory()) mkdirSync(path);
    }
  };
  /** @param {string} rel */
  const parent = (rel) => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '');

  try {
    mkdirSync(dir, { recursive: true });
    ensureDir('');
  } catch {
    return ['ui'];
  }
  let changes = diffSnapshot(before, dir);
  for (let pass = 0; pass < MAX_PASSES && changes.length > 0; pass++) {
    // What the turn created goes first, so that a file can take the place of a directory and back. These names come from
    // the disk, not from the saved snapshot.
    for (const { path, kind } of changes) if (kind === 'added') removeNew(join(root, path));
    for (const { path, kind } of changes) {
      const file = before.files.get(path);
      if (kind === 'added' || !file || !safeRel(path)) continue;
      try {
        ensureDir(parent(path));
        const target = join(root, path);
        const s = lstatOrNull(target);
        if (s && !s.isFile() && !removeNew(target)) continue;
        writeFileAtomic(target, file.data, file.mode);
      } catch {
        // Still different, so it is reported below.
      }
    }
    const left = diffSnapshot(before, dir);
    const stuck = JSON.stringify(left) === JSON.stringify(changes);
    changes = left;
    if (stuck) break;
  }
  for (const { path } of changes) failed.push(path);
  // Directories: those of the snapshot exist again, those the turn made go if they are empty.
  for (const rel of [...before.dirs].sort()) {
    if (!safeRel(rel)) continue;
    try {
      ensureDir(rel);
    } catch {
      failed.push(rel);
    }
  }
  const now = takeSnapshot(dir);
  for (const rel of [...now.dirs].sort().reverse()) {
    if (before.dirs.has(rel) || covered(before.skipped, rel) || !safeRel(rel)) continue;
    try {
      rmdirSync(join(root, rel));
    } catch {
      // Not empty: it holds something Undo does not own, such as a dotfile.
    }
  }
  // Directories that were copied and cannot be looked through now: there may be something new in them.
  for (const rel of now.skipped) if (before.dirs.has(rel) && !failed.includes(rel)) failed.push(rel);
  return failed;
}

/** @param {Snapshot} snap @param {'turn' | 'pending'} phase */
function encodeSnapshot(snap, phase) {
  /** @type {Record<string, { mode: number, data_b64: string }>} */
  const files = {};
  for (const [path, file] of snap.files) files[path] = { mode: file.mode, data_b64: file.data.toString('base64') };
  return JSON.stringify({ version: 1, phase, files, dirs: [...snap.dirs], skipped: [...snap.skipped] });
}

/** @param {string} text @returns {Snapshot | null}  Null for anything but a snapshot this module wrote. */
function decodeSnapshot(text) {
  /** @type {any} */
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null || raw.version !== 1) return null;
  if (typeof raw.files !== 'object' || raw.files === null || !Array.isArray(raw.dirs) || !Array.isArray(raw.skipped)) return null;
  /** @type {Snapshot} */
  const snap = { files: new Map(), dirs: new Set(), skipped: new Set() };
  let total = 0;
  for (const [path, file] of Object.entries(raw.files)) {
    if (!safeRel(path) || typeof file !== 'object' || file === null) return null;
    const { mode, data_b64: b64 } = /** @type {Record<string, unknown>} */ (file);
    if (typeof b64 !== 'string' || typeof mode !== 'number' || !Number.isInteger(mode)) return null;
    const data = Buffer.from(b64, 'base64');
    total += data.length;
    if (data.length > SNAPSHOT_LIMITS.file_bytes || total > SNAPSHOT_LIMITS.total_bytes || snap.files.size >= SNAPSHOT_LIMITS.files) return null;
    // Never more than read and write: a restored file is data, not a program.
    snap.files.set(path, { mode: (mode & 0o666) | 0o600, data });
  }
  for (const rel of raw.dirs) {
    if (!safeRel(rel) || snap.dirs.size >= SNAPSHOT_LIMITS.entries) return null;
    snap.dirs.add(rel);
  }
  for (const rel of raw.skipped) {
    // Only compared with, never written. None may be lost: Undo would take that path for a new one, and delete it.
    if (typeof rel !== 'string') return null;
    snap.skipped.add(rel);
  }
  return snap;
}

/**
 * @param {object} options
 * @param {string} options.dir  The workspace.
 * @param {(line: string) => void} [options.log]
 * @returns {ChangeSessions}
 */
export function createChangeSessions({ dir, log = () => {} }) {
  const store = join(dir, '.snapshots');
  const file = join(store, 'pending.json');
  /** @type {Snapshot | null} */
  let snap = null;
  /** @type {Change | null} */
  let change = null;
  let turn = false;

  /** @param {'turn' | 'pending'} phase */
  function persist(phase) {
    if (!snap) return;
    try {
      const s = lstatOrNull(store);
      if (s && !s.isDirectory()) throw new Error('.snapshots is not a directory');
      if (!s) mkdirSync(store, { recursive: true, mode: 0o700 });
      writeFileAtomic(file, encodeSnapshot(snap, phase), 0o600);
    } catch (e) {
      log(`ui: the change cannot be saved, it will not survive a restart: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  function forget() {
    snap = null;
    change = null;
    turn = false;
    try {
      const s = lstatOrNull(file);
      if (s) unlinkSync(file);
    } catch (e) {
      log(`ui: cannot remove the saved change: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** @returns {Change | null} */
  function settle() {
    turn = false;
    if (!snap) return null;
    try {
      change = describeChange(diffSnapshot(snap, dir));
    } catch (e) {
      log(`ui: cannot compare the workspace: ${e instanceof Error ? e.message : String(e)}`);
      change = null;
    }
    if (!change) forget();
    return change;
  }

  return {
    load() {
      try {
        const s = lstatOrNull(file);
        const storeStat = lstatOrNull(store);
        if (!s || !s.isFile() || !storeStat?.isDirectory()) return null;
        if (s.size > MAX_SNAPSHOT_FILE_BYTES) throw new Error('too large');
        snap = decodeSnapshot(readFileSync(file, 'utf8'));
        if (!snap) throw new Error('not a snapshot');
      } catch (e) {
        log(`ui: the saved change is unusable and dropped: ${e instanceof Error ? e.message : String(e)}`);
        forget();
        return null;
      }
      // Left by a turn that never ended, or pending: both are what the player can still undo.
      const found = settle();
      if (found) persist('pending');
      return found;
    },
    snapshot() {
      const kept = change !== null;
      forget();
      try {
        snap = takeSnapshot(dir);
      } catch (e) {
        log(`ui: cannot copy the workspace before the turn: ${e instanceof Error ? e.message : String(e)}`);
        snap = null;
        return kept;
      }
      turn = true;
      persist('turn');
      return kept;
    },
    diff() {
      if (!turn) return change;
      const found = settle();
      if (found) persist('pending');
      return found;
    },
    pending: () => change,
    inTurn: () => turn,
    keep() {
      if (!change) return false;
      forget();
      return true;
    },
    undo() {
      if (!change || !snap) return { ok: false, message: 'There is no change to undo.' };
      /** @type {string[]} */
      let failed;
      try {
        failed = restoreSnapshot(snap, dir);
      } catch (e) {
        log(`ui: undo failed: ${e instanceof Error ? e.message : String(e)}`);
        failed = ['ui'];
      }
      if (failed.length > 0) {
        // What is still different stays pending, so that Undo can be tried again.
        if (settle()) persist('pending');
        return { ok: false, message: `Could not restore ${failed.length === 1 ? failed[0] : `${failed.length} files`}.` };
      }
      forget();
      return { ok: true };
    },
  };
}
