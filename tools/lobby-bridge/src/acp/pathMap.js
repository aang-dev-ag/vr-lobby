/**
 * Workspace path translation between two machines (e.g. a Windows bridge workspace and a macOS/Linux
 * remote agent mirror), used by both the relay transport and `acp-relay`.
 */

const PATH_KEYS = new Set([
  'path', 'filepath', 'file', 'filename', 'abspath', 'absolutepath', 'notebookpath', 'targetfile', 'target',
  'destination', 'oldpath', 'newpath', 'directory', 'dir', 'cwd', 'workdir', 'workingdirectory',
]);
const PATH_LIST_KEYS = new Set(['paths', 'files', 'filepaths', 'filenames']);

/** @param {string} key */
const plainKey = (key) => key.toLowerCase().replace(/[_-]/g, '');

/** @param {string} p */
const trimSep = (p) => p.replace(/[\\/]+$/, '');

/** @param {string} p */
const looksWindows = (p) => /^[A-Za-z]:[\\/]/.test(p) || p.includes('\\');

/**
 * Rewrites a path prefix from `fromRoot` to `toRoot`, preserving the destination platform's separator.
 * Also strips macOS `/private` when `fromRoot` starts with `/var/` or `/tmp/` (or matches `/private<fromRoot>`).
 * @param {string} value @param {string} fromRoot @param {string} toRoot
 */
export function mapWorkspacePath(value, fromRoot, toRoot) {
  if (typeof value !== 'string' || !fromRoot || !toRoot) return value;
  const src = trimSep(fromRoot);
  const dst = trimSep(toRoot);
  const dstWin = looksWindows(dst);
  const srcWin = looksWindows(src);

  const normSrc = srcWin ? src.replace(/\//g, '\\') : src;
  let candidate = srcWin ? value.replace(/\//g, '\\') : value;
  if (!srcWin && candidate.startsWith(`/private${normSrc}`)) candidate = candidate.slice('/private'.length);

  const matchesExact = srcWin ? candidate.toLowerCase() === normSrc.toLowerCase() : candidate === normSrc;
  if (matchesExact) return dst;

  const sep = srcWin ? '\\' : '/';
  const prefix = `${normSrc}${sep}`;
  const matchesPrefix = srcWin ? candidate.toLowerCase().startsWith(prefix.toLowerCase()) : candidate.startsWith(prefix);
  if (!matchesPrefix) return value;

  const rel = candidate.slice(prefix.length).split(sep).filter(Boolean);
  return `${dst}${dstWin ? '\\' : '/'}${rel.join(dstWin ? '\\' : '/')}`;
}

/** @param {unknown} value @param {(p: string) => string} fn @param {number} [depth] */
function mapPathFields(value, fn, depth = 0) {
  if (depth > 8 || value === null || typeof value !== 'object') return value;
  for (const [key, val] of Object.entries(value)) {
    const nk = plainKey(key);
    if (PATH_KEYS.has(nk) && typeof val === 'string') {
      /** @type {Record<string, unknown>} */ (value)[key] = fn(val);
    } else if (PATH_LIST_KEYS.has(nk) && Array.isArray(val)) {
      /** @type {Record<string, unknown>} */ (value)[key] = val.map((v) => (typeof v === 'string' ? fn(v) : v));
    } else if (val && typeof val === 'object') {
      mapPathFields(val, fn, depth + 1);
    }
  }
  return value;
}

/** @param {unknown} holder @param {(p: string) => string} fn */
function rewriteLocations(holder, fn) {
  if (!holder || typeof holder !== 'object') return;
  const obj = /** @type {Record<string, unknown>} */ (holder);
  if (Array.isArray(obj.locations)) {
    for (const loc of obj.locations) {
      if (loc && typeof loc === 'object' && typeof loc.path === 'string') loc.path = fn(loc.path);
    }
  }
  if (obj.rawInput && typeof obj.rawInput === 'object') mapPathFields(obj.rawInput, fn);
}

/**
 * Translates paths in a JSON-RPC message going from client/bridge → agent.
 * @param {unknown} msg @param {string} localRoot @param {string} remoteRoot
 */
export function rewriteClientToAgent(msg, localRoot, remoteRoot) {
  if (!msg || typeof msg !== 'object' || !localRoot || !remoteRoot || localRoot === remoteRoot) return msg;
  const m = /** @type {Record<string, unknown>} */ (msg);
  const p = /** @type {Record<string, unknown> | null} */ (m.params && typeof m.params === 'object' ? m.params : null);
  if (!p || typeof m.method !== 'string') return msg;
  const fn = (/** @type {string} */ s) => mapWorkspacePath(s, localRoot, remoteRoot);
  if (m.method === 'session/new' || m.method === 'session/load' || m.method === 'session/list') {
    if (typeof p.cwd === 'string') p.cwd = fn(p.cwd);
    if (Array.isArray(p.additionalDirectories)) p.additionalDirectories = p.additionalDirectories.map((d) => (typeof d === 'string' ? fn(d) : d));
  }
  return msg;
}

/**
 * Translates paths in a JSON-RPC message going from agent → client/bridge.
 * @param {unknown} msg @param {string} remoteRoot @param {string} localRoot
 */
export function rewriteAgentToClient(msg, remoteRoot, localRoot) {
  if (!msg || typeof msg !== 'object' || !localRoot || !remoteRoot || localRoot === remoteRoot) return msg;
  const m = /** @type {Record<string, unknown>} */ (msg);
  const p = /** @type {Record<string, unknown> | null} */ (m.params && typeof m.params === 'object' ? m.params : null);
  if (!p || typeof m.method !== 'string') return msg;
  const fn = (/** @type {string} */ s) => mapWorkspacePath(s, remoteRoot, localRoot);
  if (m.method === 'fs/read_text_file' || m.method === 'fs/write_text_file') {
    if (typeof p.path === 'string') p.path = fn(p.path);
  } else if (m.method === 'session/request_permission') {
    rewriteLocations(p.toolCall, fn);
  } else if (m.method === 'session/update') {
    rewriteLocations(p.update, fn);
  }
  return msg;
}
