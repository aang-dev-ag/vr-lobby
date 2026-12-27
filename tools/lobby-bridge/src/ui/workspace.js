import {
  chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync,
  unlinkSync, watch, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compose } from './compose.js';
import { LIMITS, sanitizeText } from './schema.js';

/**
 * The agent's workspace: seeds the host-managed files, reads `ui/`, composes the panel document
 * and keeps it current while the agent writes.
 *
 * Reading is synchronous and bounded (a few files of at most 64 KiB), so a refresh is one step and
 * cannot interleave with another. Symbolic links are never followed: `ui/` may hold only real
 * directories and files.
 */

/**
 * @typedef {import('./compose.js').Composed} Composed
 * @typedef {import('./compose.js').UiFiles} UiFiles
 * @typedef {import('./schema.js').PanelDoc} PanelDoc
 * @typedef {PanelDoc & { revision: number }} RevisedPanel
 *
 * @typedef {object} PanelState
 * @property {number} revision  Grows by one whenever `panel` changes. 0 before `start()`.
 * @property {RevisedPanel | null} panel
 * @property {string[]} errors
 * @property {string[]} warnings
 *
 * @typedef {object} UiCheck  The result of the `ui_check` tool.
 * @property {boolean} ok  No errors. Warnings do not count.
 * @property {string[]} errors
 * @property {string[]} warnings
 * @property {Array<{ id: string, title: string, nodes: number }>} widgets  Those shown.
 * @property {number} node_count
 * @property {typeof LIMITS} limits
 *
 * @typedef {object} UiWorkspace
 * @property {() => PanelState} start  Seeds, reads and starts watching. Does not call `onPanel`.
 * @property {() => PanelState} refresh  Reads now. Calls `onPanel` first if something changed.
 * @property {() => PanelState} current
 * @property {() => Composed} composed  The last composition: actions, defaults, keys.
 * @property {() => UiCheck} check  Refreshes, then reports.
 * @property {() => void} close
 */

/** More files than this in `ui/widgets/` are not read: 8 can be shown. */
export const MAX_WIDGET_FILES = 32;
const SEED_DIR = join(dirname(fileURLToPath(import.meta.url)), 'seed');

/** @param {string} path */
function lstatOrNull(path) {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

/**
 * Writes a file by way of a temporary one beside it, so that no reader sees half of it.
 * @param {string} path @param {string | Uint8Array} data @param {number} [mode]
 */
export function writeFileAtomic(path, data, mode) {
  const tmp = join(dirname(path), `.${process.pid}-${Math.random().toString(36).slice(2, 10)}.tmp`);
  try {
    writeFileSync(tmp, data, mode === undefined ? {} : { mode });
    if (mode !== undefined) chmodSync(tmp, mode);
    try {
      renameSync(tmp, path);
    } catch (e) {
      // Windows refuses to rename over a read-only file, as the seeded ones are. Only a real file is made
      // writable: chmod would follow a link.
      const target = lstatOrNull(path);
      if (process.platform !== 'win32' || !target?.isFile() || (target.mode & 0o200) !== 0) throw e;
      chmodSync(path, 0o666);
      renameSync(tmp, path);
    }
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/**
 * Makes sure of a real directory. `mkdir` alone is content with a link to one, and what is written "in" it then lands
 * elsewhere.
 * @param {string} path @param {boolean} [replaceLink]  Removes a link in its place (never what it points to); else refuses.
 */
function realDirectory(path, replaceLink = false) {
  const s = lstatOrNull(path);
  if (s?.isDirectory()) return;
  if (s?.isSymbolicLink() && replaceLink) unlinkSync(path);
  else if (s) throw new Error(`must be a real directory, not a ${s.isSymbolicLink() ? 'link' : 'file'}; move it away and start again`);
  mkdirSync(path);
}

/**
 * Writes `AGENTS.md` and `recipes/*.md` anew and makes sure `ui/widgets/` exists. Deletes nothing,
 * except a link in the place of `recipes`, which is the host's.
 * @param {string} dir  The workspace.
 * @returns {string[]}  What went wrong, if anything.
 */
export function seedWorkspace(dir) {
  /** @type {string[]} */
  const problems = [];
  /** @param {() => void} step @param {string} what */
  const attempt = (step, what) => {
    try {
      step();
    } catch (e) {
      problems.push(`${what}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  attempt(() => mkdirSync(dir, { recursive: true }), 'the workspace');
  // A link here is the player's or the agent's doing, and stays: the panel says what is wrong with it.
  attempt(() => {
    realDirectory(join(dir, 'ui'));
    attempt(() => realDirectory(join(dir, 'ui', 'widgets')), 'ui/widgets');
  }, 'ui');
  attempt(() => writeFileAtomic(join(dir, 'AGENTS.md'), readFileSync(join(SEED_DIR, 'AGENTS.md')), 0o444), 'AGENTS.md');
  attempt(() => {
    realDirectory(join(dir, 'recipes'), true);
    for (const name of readdirSync(join(SEED_DIR, 'recipes'))) {
      if (!name.endsWith('.md')) continue;
      writeFileAtomic(join(dir, 'recipes', name), readFileSync(join(SEED_DIR, 'recipes', name)), 0o444);
    }
  }, 'recipes');
  return problems;
}

/**
 * @param {string} path
 * @returns {import('./compose.js').UiFile}
 */
function readJsonFile(path) {
  /** @type {number | undefined} */
  let fd;
  try {
    const link = lstatSync(path);
    if (!link.isFile()) return { error: 'is not a plain file; write the JSON into a regular file' };
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const size = fstatSync(fd).size;
    if (size > LIMITS.file_bytes) return { error: `is ${size} bytes; a file may be at most ${LIMITS.file_bytes}` };
    const buffer = Buffer.alloc(LIMITS.file_bytes + 1);
    let length = 0;
    for (;;) {
      const n = readSync(fd, buffer, length, buffer.length - length, null);
      if (n === 0) break;
      length += n;
      if (length > LIMITS.file_bytes) return { error: `is more than ${LIMITS.file_bytes} bytes; a file may be at most that` };
    }
    let text = buffer.toString('utf8', 0, length);
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    if (text.trim() === '') return { error: 'is empty; write a JSON object' };
    try {
      return { json: JSON.parse(text) };
    } catch (e) {
      const why = e instanceof RangeError ? 'nested too deeply' : sanitizeText(e instanceof Error ? e.message : '').slice(0, 160);
      return { error: `is not valid JSON (${why}); write one complete JSON object` };
    }
  } catch {
    return { error: 'could not be read' };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Reads `ui/layout.json` and `ui/widgets/*.json`. Dotfiles and other files are ignored.
 * @param {string} dir  The workspace.
 * @returns {{ files: UiFiles, errors: string[] }}
 */
export function readUiFiles(dir) {
  /** @type {UiFiles} */
  const files = new Map();
  /** @type {string[]} */
  const errors = [];
  const ui = join(dir, 'ui');
  const uiStat = lstatOrNull(ui);
  if (!uiStat) return { files, errors };
  if (!uiStat.isDirectory()) {
    errors.push('ui: must be a real directory in the workspace, not a link or a file');
    return { files, errors };
  }
  if (lstatOrNull(join(ui, 'layout.json'))) files.set('layout.json', readJsonFile(join(ui, 'layout.json')));
  const widgets = join(ui, 'widgets');
  const widgetsStat = lstatOrNull(widgets);
  if (!widgetsStat) return { files, errors };
  if (!widgetsStat.isDirectory()) {
    errors.push('widgets/: must be a real directory, not a link or a file');
    return { files, errors };
  }
  /** @type {string[]} */
  let names = [];
  try {
    names = readdirSync(widgets).filter((n) => n.endsWith('.json') && !n.startsWith('.')).sort();
  } catch {
    errors.push('widgets/: could not be read');
  }
  if (names.length > MAX_WIDGET_FILES) {
    errors.push(`widgets/: has ${names.length} files; only the first ${MAX_WIDGET_FILES} are read and at most ${LIMITS.widgets} widgets are shown`);
    names = names.slice(0, MAX_WIDGET_FILES);
  }
  for (const name of names) files.set(`widgets/${name}`, readJsonFile(join(widgets, name)));
  return { files, errors };
}

/**
 * @param {object} options
 * @param {string} options.dir  The workspace, also the agent's working directory.
 * @param {(line: string) => void} [options.log]
 * @param {(state: PanelState, changed: { panel: boolean }) => void} [options.onPanel]
 *   Called when the panel, the errors or the warnings changed. `changed.panel` says whether the
 *   document, and so the revision, did.
 * @param {number} [options.debounceMs]  After a file event. 150.
 * @param {number} [options.pollMs]  A stat of the files this often catches what the watcher missed. 1000; 0 for never.
 * @param {boolean} [options.watch]  Use `fs.watch`. True.
 * @returns {UiWorkspace}
 */
export function createUiWorkspace({ dir, log = () => {}, onPanel = () => {}, debounceMs = 150, pollMs = 1000, watch: useWatch = true }) {
  const ui = join(dir, 'ui');
  const widgets = join(ui, 'widgets');
  /** @type {Composed} */
  let composed = compose(new Map());
  /** @type {PanelState} */
  let state = { revision: 0, panel: null, errors: [], warnings: [] };
  let panelJson = 'null';
  let noticeJson = '[[],[]]';
  let signature = '';
  let started = false;
  let closed = false;
  /** @type {NodeJS.Timeout | undefined} */
  let debounce;
  /** @type {NodeJS.Timeout | undefined} */
  let poll;
  /** @type {Map<string, { watcher: import('node:fs').FSWatcher, ino: number }>} */
  const watchers = new Map();

  /** What the files look like from outside: changes whenever one is written, added or removed. */
  function sign() {
    const parts = [];
    for (const path of [ui, widgets, join(ui, 'layout.json')]) {
      const s = lstatOrNull(path);
      parts.push(s ? `${s.ino}:${s.size}:${s.mtimeMs}` : '-');
    }
    try {
      for (const name of readdirSync(widgets).sort().slice(0, MAX_WIDGET_FILES * 4)) {
        if (name.startsWith('.') || !name.endsWith('.json')) continue;
        const s = lstatOrNull(join(widgets, name));
        parts.push(`${name}:${s ? `${s.ino}:${s.size}:${s.mtimeMs}` : '-'}`);
      }
    } catch {
      // No directory: the parts above say so.
    }
    return parts.join('|');
  }

  function schedule() {
    if (closed || !started) return;
    clearTimeout(debounce);
    debounce = setTimeout(() => {
      try {
        refresh();
      } catch (e) {
        log(`ui: refresh failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }, debounceMs);
    debounce.unref();
  }

  /** Watches `ui/` and `ui/widgets/`, again after one was removed and made anew. */
  function watchDirs() {
    if (!useWatch || closed) return;
    for (const path of [ui, widgets]) {
      const s = lstatOrNull(path);
      const have = watchers.get(path);
      if (have && s && s.isDirectory() && s.ino === have.ino) continue;
      if (have) {
        have.watcher.close();
        watchers.delete(path);
      }
      if (!s || !s.isDirectory()) continue;
      try {
        const watcher = watch(path, { persistent: false }, schedule);
        watcher.on('error', () => {
          watcher.close();
          if (watchers.get(path)?.watcher === watcher) watchers.delete(path);
          schedule();
        });
        watchers.set(path, { watcher, ino: s.ino });
      } catch (e) {
        log(`ui: cannot watch ${path}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  /** @returns {PanelState} */
  function refresh() {
    if (closed) return state;
    signature = sign();
    const read = readUiFiles(dir);
    const next = compose(read.files, composed.valid);
    next.errors.unshift(...read.errors);
    composed = next;
    const nextPanelJson = JSON.stringify(next.panel);
    const nextNoticeJson = JSON.stringify([next.errors, next.warnings]);
    const panelChanged = nextPanelJson !== panelJson;
    const noticeChanged = nextNoticeJson !== noticeJson;
    if (panelChanged || !started) {
      panelJson = nextPanelJson;
      const revision = state.revision + 1;
      state = {
        revision,
        // `revision` goes second, as in the contract's example.
        panel: next.panel ? { version: 1, revision, title: next.panel.title, layout: next.panel.layout, widgets: next.panel.widgets } : null,
        errors: next.errors,
        warnings: next.warnings,
      };
    } else if (noticeChanged) {
      state = { ...state, errors: next.errors, warnings: next.warnings };
    }
    noticeJson = nextNoticeJson;
    watchDirs();
    if (started && (panelChanged || noticeChanged)) {
      try {
        onPanel(state, { panel: panelChanged });
      } catch (e) {
        log(`ui: onPanel failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return state;
  }

  return {
    start() {
      if (started || closed) return state;
      for (const problem of seedWorkspace(dir)) log(`ui: could not seed ${problem}`);
      refresh();
      started = true;
      if (pollMs > 0) {
        poll = setInterval(() => {
          try {
            watchDirs();
            if (sign() !== signature) schedule();
          } catch {
            // The next tick tries again.
          }
        }, pollMs);
        poll.unref();
      }
      return state;
    },
    refresh() {
      if (!started) return state;
      clearTimeout(debounce);
      return refresh();
    },
    current: () => state,
    composed: () => composed,
    check() {
      if (started) {
        clearTimeout(debounce);
        refresh();
      }
      return {
        ok: state.errors.length === 0,
        errors: [...state.errors],
        warnings: [...state.warnings],
        widgets: composed.widgets.map((w) => ({ ...w })),
        node_count: composed.node_count,
        limits: LIMITS,
      };
    },
    close() {
      closed = true;
      clearTimeout(debounce);
      clearInterval(poll);
      for (const { watcher } of watchers.values()) watcher.close();
      watchers.clear();
    },
  };
}
