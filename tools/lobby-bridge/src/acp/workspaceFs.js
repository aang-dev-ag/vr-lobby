import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { SESSION_FILE } from './sessionStore.js';

/** One `fs/write_text_file`, as UTF-8. */
export const MAX_WRITE_BYTES = 128 * 1024;
/** One `fs/read_text_file`, before `line` and `limit` are applied. */
export const MAX_READ_BYTES = 1024 * 1024;
/** Everything below `ui/` together, after a write. Far more than a panel can show. */
export const MAX_UI_BYTES = 2 * 1024 * 1024;
/** Files and directories below `ui/`, so that counting them stays cheap. */
export const MAX_UI_ENTRIES = 1000;
/** The one directory of the workspace that is written for the agent. A coding CLI takes settings, hooks and
 * MCP servers from others (`.claude/`, `.mcp.json`, `CLAUDE.md`), so writing those would let it grant itself more. */
const WRITE_DIR = 'ui';
/** Kept by the bridge at the top of the workspace: the state store, the snapshots of each turn and the agent's session. */
const HOST_OWNED = ['state.json', '.snapshots', SESSION_FILE];

/** A refusal or failure the agent is told about. `code`: `outside`, `read_only`, `too_large`, `not_found`, `invalid`, `no_turn`, `io`. */
export class FsError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** @param {unknown} err */
const errno = (err) => (err && typeof err === 'object' && 'code' in err ? String(err.code) : '');

/**
 * Where a path really is: symbolic links followed as far as the path exists, the rest appended.
 * A link that points at nothing is refused, since writing "through" it would create its target.
 * @param {string} path  Absolute.
 */
async function realLocation(path) {
  /** @type {string[]} */
  const missing = [];
  let at = path;
  for (;;) {
    try {
      return join(await realpath(at), ...missing);
    } catch (err) {
      if (errno(err) !== 'ENOENT' && errno(err) !== 'ENOTDIR') throw new FsError('io', `Cannot look up that path (${errno(err) || 'error'}).`);
    }
    const dangling = await lstat(at).then(() => true, (err) => errno(err) !== 'ENOENT' && errno(err) !== 'ENOTDIR');
    if (dangling) throw new FsError('outside', 'That path goes through a link that leads nowhere.');
    const parent = dirname(at);
    if (parent === at) throw new FsError('io', 'Cannot look up that path.');
    missing.unshift(basename(at));
    at = parent;
  }
}

/**
 * The components of `path` below `root`, compared whole (so `/a/ui-old` is not inside `/a/ui`).
 * @param {string} root  Real path. @param {string} path  Real path.
 * @returns {string[] | null}  `[]` for the root itself, null when outside.
 */
function partsBelow(root, path) {
  const rel = relative(root, path);
  if (rel === '') return [];
  if (isAbsolute(rel)) return null;
  const parts = rel.split(sep);
  return parts[0] === '..' ? null : parts;
}

/**
 * Resolves a path the agent named and says whether it is inside a directory, links followed.
 * @param {string} root  The directory. Has to exist.
 * @param {string} requested  Absolute, or relative to `base`.
 * @param {string} [base]  What a relative path is relative to (default: `root`).
 * @returns {Promise<{ path: string, parts: string[] } | null>}  The real path and its components below the real root; null when outside.
 */
export async function locateInside(root, requested, base = root) {
  if (typeof requested !== 'string' || requested === '' || requested.includes('\0')) return null;
  let realRoot;
  try {
    realRoot = await realpath(root);
  } catch {
    return null;
  }
  let path;
  try {
    path = await realLocation(resolve(base, requested));
  } catch {
    return null;
  }
  const parts = partsBelow(realRoot, path);
  return parts ? { path, parts } : null;
}

/**
 * What is below a directory, links not followed. Stops counting past `MAX_UI_ENTRIES`.
 * @param {string} dir  @returns {Promise<{ bytes: number, entries: number }>}
 */
async function measure(dir) {
  let bytes = 0;
  let entries = 0;
  const dirs = [dir];
  for (let at = dirs.pop(); at !== undefined; at = dirs.pop()) {
    const list = await readdir(at, { withFileTypes: true }).catch((err) => {
      if (errno(err) === 'ENOENT') return [];
      throw err;
    });
    entries += list.length;
    if (entries > MAX_UI_ENTRIES) break;
    for (const entry of list) {
      if (entry.isDirectory()) dirs.push(join(at, entry.name));
      else bytes += (await lstat(join(at, entry.name)).catch(() => null))?.size ?? 0;
    }
  }
  return { bytes, entries };
}

/**
 * The files an ACP agent may reach through the client: `fs/read_text_file` in one workspace
 * directory, `fs/write_text_file` only below its `ui/`.
 *
 * This limits what the bridge does for the agent. It is not a sandbox: an agent's own tools run with
 * the agent's own rights.
 *
 * @param {object} opts
 * @param {string} opts.root  The workspace, absolute.
 * @param {string[]} [opts.readOnlyPaths]  Files and directories in it that only the host writes; absolute or relative to `root`.
 * @param {(path: string) => void} [opts.onFileWritten]  A file that was just written, as a path below `root`.
 * @param {() => boolean} [opts.mayWrite]  False: writes are refused now. Asked at the start of a write and right before it takes effect.
 */
export function createWorkspaceFs({ root, readOnlyPaths = [], onFileWritten, mayWrite = () => true }) {
  // File systems that ignore case would let `agents.md` through as another name for `AGENTS.md`.
  const key = (/** @type {string[]} */ parts) => parts.join('/').toLowerCase();
  const topLevel = HOST_OWNED.map((name) => name.toLowerCase());

  /** @returns {Promise<string[]>} */
  const readOnlyKeys = async () => {
    /** @type {string[]} */
    const keys = [];
    for (const entry of readOnlyPaths) {
      const at = await locateInside(root, entry);
      if (at) keys.push(key(at.parts));
      // The name as given, too: the entry may be a link, or not exist yet.
      const plain = relative(root, resolve(root, entry));
      if (plain && !plain.startsWith('..') && !isAbsolute(plain)) keys.push(key(plain.split(sep)));
    }
    return keys;
  };

  /** @param {unknown} requested */
  const locate = async (requested) => {
    if (typeof requested !== 'string' || requested === '') throw new FsError('invalid', '"path" has to be a file path.');
    const at = await locateInside(root, requested);
    if (!at) throw new FsError('outside', `Refused: ${basename(requested) || 'that path'} is outside the workspace. Only files inside the session's working directory can be reached.`);
    return at;
  };

  const checkTime = () => {
    if (!mayWrite()) throw new FsError('no_turn', 'Refused: files are only written while you work on a request. Wait for the next one.');
  };

  /** @param {unknown} requested @param {unknown} content @returns {Promise<string>} */
  const write = async (requested, content) => {
    checkTime();
    if (typeof content !== 'string') throw new FsError('invalid', '"content" has to be text.');
    const size = Buffer.byteLength(content, 'utf8');
    if (size > MAX_WRITE_BYTES) {
      throw new FsError('too_large', `Refused: ${size} bytes is more than one file may have (${MAX_WRITE_BYTES / 1024} KiB). Make it smaller, or split it.`);
    }
    const at = await locate(requested);
    const name = at.parts.join('/');
    if (at.parts.length === 0) throw new FsError('invalid', 'That is the workspace directory, not a file.');
    if (topLevel.includes(at.parts[0].toLowerCase())) {
      throw new FsError('read_only', `Refused: ${at.parts[0]} is kept by the host and cannot be written.`);
    }
    const mine = key(at.parts);
    for (const locked of await readOnlyKeys()) {
      if (mine === locked || mine.startsWith(`${locked}/`)) {
        throw new FsError('read_only', `Refused: ${name} is managed by the host and read-only. Your own files belong under ui/.`);
      }
    }
    if (at.parts[0] !== WRITE_DIR) {
      throw new FsError('read_only', `Refused: ${name} is not below ${WRITE_DIR}/. Only files below ${WRITE_DIR}/ are written; the rest of the workspace can be read.`);
    }
    if (at.parts.length === 1) throw new FsError('invalid', `${name} is a directory, not a file.`);
    const existing = await lstat(at.path).catch(() => null);
    if (existing && !existing.isFile()) throw new FsError('invalid', `${name} is not a file.`);
    // `at.path` is a real path, and so is what is left of it without its own components.
    const tree = await measure(join(at.path, ...at.parts.slice(1).map(() => '..'))).catch((err) => {
      throw new FsError('io', `Could not look through ${WRITE_DIR}/ (${errno(err) || 'error'}).`);
    });
    if (tree.bytes - (existing?.size ?? 0) + size > MAX_UI_BYTES) {
      throw new FsError('too_large', `Refused: with this file ${WRITE_DIR}/ would hold more than ${MAX_UI_BYTES / 1024 / 1024} MiB. Remove files you no longer need, or make it smaller.`);
    }
    if (tree.entries + (existing ? 0 : 1) > MAX_UI_ENTRIES) {
      throw new FsError('too_large', `Refused: ${WRITE_DIR}/ would hold more than ${MAX_UI_ENTRIES} files. Remove those you no longer need.`);
    }

    const dir = dirname(at.path);
    const temp = join(dir, `.${basename(at.path)}.${randomBytes(6).toString('hex')}.tmp`);
    try {
      await mkdir(dir, { recursive: true });
      // The directory was made between the check and now: look again at where it really is.
      const again = await locateInside(root, dir);
      if (!again || again.path !== dir) throw new FsError('outside', `Refused: ${name} is outside the workspace.`);
      await writeFile(temp, content, { encoding: 'utf8', flag: 'wx' });
      checkTime();
      await rename(temp, at.path);
    } catch (err) {
      await unlink(temp).catch(() => {});
      if (err instanceof FsError) throw err;
      throw new FsError('io', `Could not write ${name} (${errno(err) || 'error'}).`);
    }
    // Named below the root as the host knows it, which may itself be reached through a link.
    const written = join(root, ...at.parts);
    onFileWritten?.(written);
    return written;
  };

  /** Writes go one after the other, so that two at once cannot both fit under the cap. @type {Promise<unknown>} */
  let writing = Promise.resolve();
  let underWay = 0;

  return {
    /**
     * @param {unknown} requested  @param {unknown} [line]  First line to return, from 1.  @param {unknown} [limit]  How many lines.
     * @returns {Promise<string>}
     */
    async readTextFile(requested, line, limit) {
      const at = await locate(requested);
      const info = await stat(at.path).catch(() => null);
      if (!info) throw new FsError('not_found', `There is no file ${at.parts.join('/') || '.'} in the workspace.`);
      if (!info.isFile()) throw new FsError('invalid', `${at.parts.join('/') || '.'} is not a file.`);
      if (info.size > MAX_READ_BYTES) throw new FsError('too_large', `${at.parts.join('/')} is larger than ${MAX_READ_BYTES / 1024} KiB.`);
      let text;
      try {
        text = await readFile(at.path, 'utf8');
      } catch (err) {
        throw new FsError('io', `Could not read ${at.parts.join('/')} (${errno(err) || 'error'}).`);
      }
      const from = Number.isInteger(line) && /** @type {number} */ (line) > 1 ? /** @type {number} */ (line) - 1 : 0;
      const count = Number.isInteger(limit) && /** @type {number} */ (limit) >= 0 ? /** @type {number} */ (limit) : undefined;
      if (from === 0 && count === undefined) return text;
      const lines = text.split('\n');
      return lines.slice(from, count === undefined ? undefined : from + count).join('\n');
    },

    /**
     * Replaces or creates a file, all of it or nothing.
     * @param {unknown} requested  @param {unknown} content
     * @returns {Promise<string>}  The file, as a path below `root`.
     */
    writeTextFile(requested, content) {
      underWay++;
      const done = writing.then(() => write(requested, content)).finally(() => underWay--);
      writing = done.catch(() => {});
      return done;
    },

    /** A write is under way. */
    get busy() {
      return underWay > 0;
    },

    /** Resolves once none is. */
    async settled() {
      await writing;
    },
  };
}
