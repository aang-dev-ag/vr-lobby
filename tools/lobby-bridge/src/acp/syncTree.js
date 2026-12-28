import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from '../ui/workspace.js';

/**
 * Safe workspace tree snapshot/apply helpers shared by the relay transport (on the bridge) and
 * `acp-relay` (on the agent host). Strictly confined to `AGENTS.md`, `recipes/**`, and `ui/**`.
 *
 * @typedef {{ path: string, hash: string, size: number }} FileDigest
 * @typedef {{ path: string, data: string, hash: string }} FileEntry  `data` is base64.
 */

export const MAX_SYNC_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SYNC_FILES = 1000;

/** @param {string} rel @param {boolean} uiOnly */
export function isAllowedSyncPath(rel, uiOnly = false) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0') || rel.includes('\\')) return false;
  const parts = rel.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..' || p.startsWith('.'))) return false;
  if (uiOnly) return parts[0] === 'ui' && parts.length >= 2;
  if (rel === 'AGENTS.md') return true;
  return (parts[0] === 'recipes' || parts[0] === 'ui') && parts.length >= 2;
}

/** @param {Buffer} buf */
export function sha1Hex(buf) {
  return createHash('sha1').update(buf).digest('hex');
}

/**
 * Scans allowed files under `root`, skipping dotfiles, symlinks, and files over 2 MiB.
 * @param {string} root
 * @param {{ uiOnly?: boolean }} [opts]
 * @returns {Map<string, FileDigest>}
 */
export function scanSyncTree(root, { uiOnly = false } = {}) {
  /** @type {Map<string, FileDigest>} */
  const out = new Map();
  /** @param {string} dir @param {string} relDir */
  const walk = (dir, relDir) => {
    if (out.size >= MAX_SYNC_FILES) return;
    /** @type {import('node:fs').Dirent[]} */
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.size >= MAX_SYNC_FILES) break;
      if (entry.name.startsWith('.')) continue;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (relDir === '') {
          if (rel === 'ui' || (!uiOnly && rel === 'recipes')) walk(full, rel);
        } else {
          walk(full, rel);
        }
        continue;
      }
      if (!entry.isFile() || !isAllowedSyncPath(rel, uiOnly)) continue;
      try {
        const st = lstatSync(full);
        if (!st.isFile() || st.size > MAX_SYNC_FILE_BYTES) continue;
        const data = readFileSync(full);
        out.set(rel, { path: rel, size: data.length, hash: sha1Hex(data) });
      } catch {
        // Disappeared mid-scan.
      }
    }
  };
  walk(root, '');
  return out;
}

/**
 * Reads all files in `paths` (or full scan if omitted) as base64 entries.
 * @param {string} root
 * @param {Iterable<string>} [paths]
 * @param {{ uiOnly?: boolean }} [opts]
 * @returns {FileEntry[]}
 */
export function readSyncEntries(root, paths, { uiOnly = false } = {}) {
  const list = paths ? [...paths] : [...scanSyncTree(root, { uiOnly }).keys()];
  /** @type {FileEntry[]} */
  const entries = [];
  for (const rel of list) {
    if (!isAllowedSyncPath(rel, uiOnly)) continue;
    const full = join(root, ...rel.split('/'));
    try {
      const st = lstatSync(full);
      if (!st.isFile() || st.size > MAX_SYNC_FILE_BYTES) continue;
      const data = readFileSync(full);
      entries.push({ path: rel, data: data.toString('base64'), hash: sha1Hex(data) });
    } catch {
      // Skipped.
    }
  }
  return entries;
}

/**
 * Computes `{ files, deleted }` needed to update a peer from `knownHashes` to current disk state.
 * @param {string} root
 * @param {Map<string, string>} knownHashes
 * @param {{ uiOnly?: boolean }} [opts]
 */
export function diffSyncTree(root, knownHashes, { uiOnly = false } = {}) {
  const current = scanSyncTree(root, { uiOnly });
  /** @type {string[]} */
  const changed = [];
  /** @type {string[]} */
  const deleted = [];
  for (const [rel, info] of current) {
    if (knownHashes.get(rel) !== info.hash) changed.push(rel);
  }
  for (const rel of knownHashes.keys()) {
    if (!isAllowedSyncPath(rel, uiOnly)) continue;
    if (!current.has(rel)) deleted.push(rel);
  }
  const files = readSyncEntries(root, changed, { uiOnly });
  return { files, deleted, current };
}

/**
 * Ensures `dir` is a real directory (not a symlink or file) before writing inside it.
 * @param {string} dir
 */
function ensureRealDir(dir) {
  if (existsSync(dir)) {
    const st = lstatSync(dir);
    if (!st.isDirectory()) throw new Error(`${dir} is not a real directory`);
    return;
  }
  mkdirSync(dir, { recursive: true });
}

/**
 * Applies received file entries and deletions to `root`. Returns whether anything changed.
 * @param {string} root
 * @param {{ files?: unknown, deleted?: unknown, uiOnly?: boolean, readOnlySeeds?: boolean, knownHashes?: Map<string, string> }} opts
 * @returns {boolean}
 */
export function applySyncTree(root, { files = [], deleted = [], uiOnly = false, readOnlySeeds = false, knownHashes }) {
  let touched = false;
  if (Array.isArray(files)) {
    for (const raw of files) {
      if (!raw || typeof raw !== 'object') continue;
      const { path: rel, data } = /** @type {{ path?: unknown, data?: unknown }} */ (raw);
      if (typeof rel !== 'string' || typeof data !== 'string' || !isAllowedSyncPath(rel, uiOnly)) continue;
      const buf = Buffer.from(data, 'base64');
      if (buf.length > MAX_SYNC_FILE_BYTES) continue;
      const hash = sha1Hex(buf);
      const full = join(root, ...rel.split('/'));
      try {
        const existing = lstatSync(full);
        if (!existing.isFile()) continue;
        if (sha1Hex(readFileSync(full)) === hash) {
          knownHashes?.set(rel, hash);
          continue;
        }
      } catch {
        // File does not exist yet.
      }
      // Walk segments from `root` to reject symlinks anywhere inside the workspace.
      const parts = rel.split('/');
      let cur = root;
      let bad = false;
      for (let i = 0; i < parts.length - 1; i++) {
        cur = join(cur, parts[i]);
        try {
          const st = lstatSync(cur);
          if (!st.isDirectory()) {
            bad = true;
            break;
          }
        } catch {
          ensureRealDir(cur);
        }
      }
      if (bad) continue;
      const isSeed = readOnlySeeds && (rel === 'AGENTS.md' || rel.startsWith('recipes/'));
      writeFileAtomic(full, buf, isSeed ? 0o444 : undefined);
      knownHashes?.set(rel, hash);
      touched = true;
    }
  }
  if (Array.isArray(deleted)) {
    for (const rel of deleted) {
      if (typeof rel !== 'string' || !isAllowedSyncPath(rel, uiOnly)) continue;
      const full = join(root, ...rel.split('/'));
      try {
        const st = lstatSync(full);
        if (st.isFile()) {
          unlinkSync(full);
          touched = true;
        }
      } catch {
        // Already gone.
      }
      knownHashes?.delete(rel);
    }
  }
  return touched;
}
