import { lstatSync, mkdirSync, readlinkSync, statSync, symlinkSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { nameOfCommand } from './naming.js';

/**
 * Isolated launch environments for agents that otherwise load user-level configuration.
 *
 * OpenCode reads `~/.config/opencode`, `~/.claude`, `~/.agents`, project config files, auth files
 * and environment variables. A bridge-hosted OpenCode must see only what the bridge gives it
 * (its workspace, the session MCP server, and the catalog/env permissions), never the player's
 * own OpenCode setup. Putting HOME, XDG dirs and OPENCODE_CONFIG_DIR in a bridge-owned directory
 * and dropping every non-essential inherited variable does that; the explicit disable flags also
 * turn off project and Claude-Code discovery.
 *
 * @typedef {'opencode'} IsolationKind
 */

const OPENCODE_COMMANDS = new Set(['opencode', 'opencode-ai']);
const ISOLATED_NAMES = new Set([
  'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME',
  'TMPDIR', 'TMP', 'TEMP',
  'NPM_CONFIG_CACHE',
  'OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR', 'OPENCODE_TEST_HOME',
  'OPENCODE_CONFIG_PROJECT_DISABLE', 'OPENCODE_DISABLE_PROJECT_CONFIG',
  'OPENCODE_DISABLE_CLAUDE_CODE', 'OPENCODE_DISABLE_CLAUDE_CODE_SKILLS',
  'OPENCODE_DISABLE_AUTOUPDATE',
  'NODE_OPTIONS', 'NODE_PATH',
]);

/**
 * Whether a launch command starts OpenCode. Accepted are its own programs and the npm/bun
 * launchers that start `opencode-ai` (with or without a version tag).
 *
 * @param {string[] | null | undefined} argv
 * @returns {IsolationKind | undefined}
 */
export function detectIsolation(argv) {
  if (!Array.isArray(argv) || argv.length === 0) return undefined;
  const name = nameOfCommand(argv).toLowerCase();
  return OPENCODE_COMMANDS.has(name) ? 'opencode' : undefined;
}

/** @param {string} cwd */
export function defaultIsolationRoot(cwd) {
  return join(dirname(resolve(cwd)), '.vr-lobby-opencode-isolated');
}

/** @param {NodeJS.Platform} platform */
function inheritedKeys(platform) {
  return platform === 'win32'
    ? ['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMDATA', 'LANG']
    : ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE'];
}

/** @param {Record<string, string | undefined>} env @param {string} name */
function readKey(env, name) {
  if (typeof env[name] === 'string') return env[name];
  const found = Object.keys(env).find((key) => key.toUpperCase() === name.toUpperCase());
  return found === undefined ? undefined : env[found];
}

/**
 * Shares only OpenCode's auth.json with the isolated environment (macOS): a symlink at
 * `<isolated XDG_DATA_HOME>/opencode/auth.json` pointing at the user's real
 * `~/.local/share/opencode/auth.json`. If the real file does not exist yet, no link is made;
 * the next launch links it once it exists. Every other file/config stays isolated.
 *
 * @param {string} opencodeData  The isolated `<XDG_DATA_HOME>/opencode` directory.
 * @param {Record<string, string | undefined>} baseEnv
 */
function shareOpenCodeAuth(opencodeData, baseEnv) {
  const realHome = readKey(baseEnv, 'HOME') || homedir();
  if (!realHome) return;
  const realAuth = join(realHome, '.local', 'share', 'opencode', 'auth.json');
  const link = join(opencodeData, 'auth.json');
  let hasReal = false;
  try {
    hasReal = statSync(realAuth).isFile();
  } catch {
    hasReal = false;
  }
  /** @type {import('node:fs').Stats | null} */
  let existing = null;
  try {
    existing = lstatSync(link);
  } catch {
    existing = null;
  }
  if (!hasReal) {
    // Remove an old or dangling link when the user's real auth file is gone; leave it absent.
    if (existing && (existing.isSymbolicLink() || existing.isFile())) {
      try {
        unlinkSync(link);
      } catch {
        // Nothing useful to do; startup must not fail for this.
      }
    }
    return;
  }
  if (existing?.isSymbolicLink()) {
    let points = '';
    try {
      points = resolve(dirname(link), readlinkSync(link, 'utf8'));
    } catch {
      points = '';
    }
    if (points === resolve(realAuth)) return;
    try {
      unlinkSync(link);
    } catch {
      return;
    }
  } else if (existing) {
    if (!existing.isFile()) return;
    try {
      unlinkSync(link);
    } catch {
      return;
    }
  }
  try {
    symlinkSync(realAuth, link, 'file');
  } catch {
    // Never fail the agent launch just because the auth link could not be made.
  }
}

/**
 * Builds a clean environment for an isolated agent and creates its bridge-owned directories.
 *
 * Only an allowlist of process-level variables (PATH, locale, Windows system paths) survives from
 * `baseEnv`; everything else a person may have set (HOME, OPENCODE_*, API keys, proxies, T3_*,
 * NODE_OPTIONS, ...) is dropped. `extraEnv` is the bridge/provider config explicitly given to the
 * agent, but cannot redirect the isolation directories or re-enable project/Claude discovery.
 *
 * @param {object} opts
 * @param {IsolationKind} opts.kind
 * @param {string} opts.root  The bridge-owned isolation directory.
 * @param {Record<string, string | undefined>} [opts.baseEnv]
 * @param {Record<string, string>} [opts.extraEnv]
 * @param {NodeJS.Platform} [opts.platform]
 * @returns {Record<string, string | undefined>}
 */
export function isolatedEnv({ kind, root, baseEnv = process.env, extraEnv = {}, platform = process.platform }) {
  if (kind !== 'opencode') throw new Error(`Unknown isolation kind "${String(kind)}".`);
  const at = resolve(root);
  const home = join(at, 'home');
  const config = join(at, 'config');
  const data = join(at, 'xdg', 'data');
  const opencodeData = join(data, 'opencode');
  const cache = join(at, 'xdg', 'cache');
  const state = join(at, 'xdg', 'state');
  const xdgConfig = join(at, 'xdg', 'config');
  const temp = join(at, 'tmp');
  const appData = join(at, 'appdata');
  const localAppData = join(at, 'local-appdata');
  const npmCache = join(at, 'npm-cache');
  for (const dir of [at, home, config, data, opencodeData, cache, state, xdgConfig, temp, appData, localAppData, npmCache]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  if (platform === 'darwin') shareOpenCodeAuth(opencodeData, baseEnv);

  /** @type {Record<string, string | undefined>} */
  const env = {};
  for (const name of inheritedKeys(platform)) {
    const value = readKey(baseEnv, name);
    if (typeof value === 'string' && value !== '') env[name] = value;
  }
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value === undefined || ISOLATED_NAMES.has(key.toUpperCase())) continue;
    if (/^LOBBY_/i.test(key)) continue;
    env[key] = value;
  }
  const fixed = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_DATA_HOME: data,
    XDG_CACHE_HOME: cache,
    XDG_STATE_HOME: state,
    TMPDIR: temp,
    TMP: temp,
    TEMP: temp,
    npm_config_cache: npmCache,
    OPENCODE_CONFIG_DIR: config,
    OPENCODE_CONFIG_PROJECT_DISABLE: '1',
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    OPENCODE_DISABLE_CLAUDE_CODE: '1',
    OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
  };
  return { ...env, ...fixed };
}
