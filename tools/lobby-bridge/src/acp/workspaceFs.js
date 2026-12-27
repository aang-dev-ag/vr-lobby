import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

/** One `fs/write_text_file`, as UTF-8. */
export const MAX_WRITE_BYTES = 128 * 1024;
/** One `fs/read_text_file`, before `line` and `limit` are applied. */
export const MAX_READ_BYTES = 1024 * 1024;
/** Kept by the bridge at the top of the workspace: the state store and the snapshots of each turn. */
const HOST_OWNED = ['state.json', '.snapshots'];

/** A refusal or failure the agent is told about. `code`: `outside`, `read_only`, `too_large`, `not_found`, `invalid`, `io`. */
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
 * The files an ACP agent may reach through the client: `fs/read_text_file` and `fs/write_text_file`,
 * confined to one workspace directory.
 *
 * This limits what the bridge does for the agent. It is not a sandbox: an agent's own tools run with
 * the agent's own rights.
 *
 * @param {object} opts
 * @param {string} opts.root  The workspace, absolute.
 * @param {string[]} [opts.readOnlyPaths]  Files and directories in it that only the host writes; absolute or relative to `root`.
 * @param {(path: string) => void} [opts.onFileWritten]  A file that was just written, as a path below `root`.
 */
export function createWorkspaceFs({ root, readOnlyPaths = [], onFileWritten }) {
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
    async writeTextFile(requested, content) {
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
      const existing = await lstat(at.path).catch(() => null);
      if (existing && !existing.isFile()) throw new FsError('invalid', `${name} is not a file.`);

      const dir = dirname(at.path);
      const temp = join(dir, `.${basename(at.path)}.${randomBytes(6).toString('hex')}.tmp`);
      try {
        await mkdir(dir, { recursive: true });
        // The directory was made between the check and now: look again at where it really is.
        const again = await locateInside(root, dir);
        if (!again || again.path !== dir) throw new FsError('outside', `Refused: ${name} is outside the workspace.`);
        await writeFile(temp, content, { encoding: 'utf8', flag: 'wx' });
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
    },
  };
}
