import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { API_PATH, DEFAULT_PORT } from '../src/protocol.js';
import { defaultConfigDir } from '../src/security.js';

const base = `http://127.0.0.1:${process.env.LOBBY_BRIDGE_PORT ?? DEFAULT_PORT}${API_PATH}`;
const token = process.env.LOBBY_BRIDGE_TOKEN ?? readFileSync(join(defaultConfigDir(), 'token'), 'utf8').trim();

/**
 * One call to the bridge's plain HTTP API: a POST when there are `args`, otherwise a GET.
 * Resolves with `result` and throws `code: message` when the bridge or the page refuses.
 * @param {string} name @param {object} [args] @returns {Promise<any>}
 */
export async function api(name, args) {
  const res = await fetch(base + name, {
    method: args ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: args && JSON.stringify(args),
  });
  const { ok, result, error } = await res.json();
  if (!ok) throw new Error(`${error.code ?? res.status}: ${error.message}`);
  return result;
}

/**
 * Uploads a file for entities to refer to: a .glb, a picture or a sound. The page finds out its type.
 * @param {string | URL} file @returns {Promise<{ hash: string }>}
 */
export async function upload(file) {
  const res = await fetch(`${base}asset`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' },
    body: readFileSync(file),
  });
  const { ok, result, error } = await res.json();
  if (!ok) throw new Error(`${error.code ?? res.status}: ${error.message}`);
  return result;
}

/** @param {number} seconds */
export const wait = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));
