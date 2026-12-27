import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const DEFAULT_PAGES = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:4173',
  'http://127.0.0.1:4173',
];

/**
 * True when a `Host` header names this machine's loopback. A web page that rebinds its own DNS
 * name to 127.0.0.1 still sends that name here, so it is refused.
 * @param {string | undefined} host
 */
export function isLoopbackHost(host) {
  return host !== undefined && /^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/i.test(host);
}

/**
 * Turns an `--origin` value into the page to open and the origin its browser will report. The value
 * may be a full page address: a site such as `https://<owner>.github.io/vr-lobby/` has the origin
 * `https://<owner>.github.io`.
 * @param {string} value
 * @returns {{ origin: string, page: string }}
 */
export function parsePage(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`--origin needs an address such as https://example.com, got "${value}"`);
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.hostname.includes('*')) {
    throw new Error(`--origin needs one http or https address without wildcards, got "${value}"`);
  }
  url.hash = '';
  return { origin: url.origin, page: url.toString() };
}

/**
 * Compares without revealing, through timing, how much of the token was right.
 * @param {string | null | undefined} given
 * @param {string} expected
 */
export function tokenMatches(given, expected) {
  if (!given || !expected) return false;
  /** @param {string} s */
  const digest = (s) => createHash('sha256').update(s).digest();
  return timingSafeEqual(digest(given), digest(expected));
}

/** Where the pairing token is kept: the user's own configuration folder. */
export function defaultConfigDir() {
  if (process.platform === 'win32') {
    return join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'vr-lobby-bridge');
  }
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'vr-lobby-bridge');
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'vr-lobby-bridge');
}

/** The file in `dir` that holds the pairing token. @param {string} dir */
export const tokenFile = (dir) => join(dir, 'token');

/**
 * The pairing token: read from `dir`, or made on the first run (and again with `renew`).
 * @param {string} dir
 * @param {boolean} [renew]
 * @returns {string}
 */
export function loadToken(dir, renew = false) {
  const file = tokenFile(dir);
  if (!renew) {
    try {
      const token = readFileSync(file, 'utf8').trim();
      if (/^[A-Za-z0-9_-]{32,}$/.test(token)) {
        // Windows has no such mode bits; there the profile folder's own permissions apply.
        if (process.platform !== 'win32' && statSync(file).mode & 0o077) chmodSync(file, 0o600);
        return token;
      }
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ENOENT') throw err;
    }
  }
  const token = randomBytes(32).toString('base64url');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(file, `${token}\n`, { mode: 0o600 });
  // `mode` only applies to a file that did not exist yet.
  if (process.platform !== 'win32') chmodSync(file, 0o600);
  return token;
}
