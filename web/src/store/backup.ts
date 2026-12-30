/**
 * Everything the lobby keeps, as one file, and back (docs/STORAGE.md §7). Secrets are not in it: the backend
 * gives no way to list them, and tokens that sit inside other records are taken out here.
 */
import { canonical } from '../sync/ledger.ts';
import type { Backend, Key, Write } from './db.ts';

export const BACKUP_FORMAT = 'vr-lobby-backup';
export const BACKUP_VERSION = 1;

export interface Backup {
  format: typeof BACKUP_FORMAT;
  version: number;
  exported: string;
  records: Array<[kind: string, id: string, value: unknown]>;
  log: Array<{ kind: string; value: unknown }>;
  blobs: Array<[key: string, value: unknown]>;
}

export type ImportMode = 'merge' | 'replace';

const toBase64 = (bytes: Uint8Array): string => {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
};
const fromBase64 = (text: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

/** JSON has no bytes: `Blob`s and buffers are written as marked objects. */
async function packed(value: unknown): Promise<unknown> {
  if (value instanceof Blob) return { $blob: toBase64(new Uint8Array(await value.arrayBuffer())), type: value.type };
  if (value instanceof ArrayBuffer) return { $buffer: toBase64(new Uint8Array(value)) };
  if (value instanceof Uint8Array) return { $bytes: toBase64(value) };
  if (Array.isArray(value)) return Promise.all(value.map(packed));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(await Promise.all(Object.entries(value).map(async ([k, v]) => [k, await packed(v)])));
}

function unpacked(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(unpacked);
  if (value === null || typeof value !== 'object') return value;
  const marked = value as { $blob?: unknown; $buffer?: unknown; $bytes?: unknown; type?: unknown };
  if (typeof marked.$blob === 'string') return new Blob([fromBase64(marked.$blob)], { type: typeof marked.type === 'string' ? marked.type : '' });
  if (typeof marked.$buffer === 'string') return fromBase64(marked.$buffer).buffer;
  if (typeof marked.$bytes === 'string') return fromBase64(marked.$bytes);
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, unpacked(v)]));
}

/** The Minimal Bridge's preferences name further bridges with their tokens. */
const isPrefs = (kind: string): boolean => kind === 'mb.prefs';
const withRemotes = (value: unknown, remotes: unknown): unknown => ({ ...(value as object), remotes });
const remotesOf = (value: unknown): unknown => (value as { remotes?: unknown } | undefined)?.remotes ?? [];

export async function exportBackup(backend: Backend, now: Date = new Date()): Promise<Backup> {
  const records = (await backend.every('records')).map(([key, value]): [string, string, unknown] => {
    const [kind, id] = key as [string, string];
    return [kind, id, isPrefs(kind) ? withRemotes(value, []) : value];
  });
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exported: now.toISOString(),
    records: (await packed(records)) as Backup['records'],
    log: (await packed((await backend.everyRow()).map(({ kind, value }) => ({ kind, value })))) as Backup['log'],
    blobs: (await packed((await backend.every('blobs')).map(([key, value]) => [key, value]))) as Backup['blobs'],
  };
}

export function readBackup(text: string): Backup {
  let file: Partial<Backup>;
  try {
    file = JSON.parse(text) as Partial<Backup>;
  } catch {
    throw new Error('This is not a vr-lobby export.');
  }
  const pairs = (list: unknown, n: number): boolean => Array.isArray(list) && list.every((e) => Array.isArray(e) && e.length === n && typeof e[0] === 'string');
  if (file?.format !== BACKUP_FORMAT || !pairs(file.records, 3) || !pairs(file.blobs, 2) || !Array.isArray(file.log)) {
    throw new Error('This is not a vr-lobby export.');
  }
  if (!(Number(file.version) <= BACKUP_VERSION)) throw new Error('This export is from a newer version of the lobby. Reload the page and try again.');
  return file as Backup;
}

/**
 * `merge` adds what is not here and leaves what is, so that what was removed stays removed (it is kept as
 * removed). `replace` makes the records as the file has them. Neither touches secrets or this browser's id.
 * Returns how many records were written.
 */
export async function importBackup(backend: Backend, backup: Backup, mode: ImportMode): Promise<number> {
  const here = new Map((await backend.every('records')).map(([key, value]) => [canonical(key), { key, value }]));
  const writes: Write[] = [];
  for (const [kind, id, raw] of backup.records) {
    const key: Key = [kind, id];
    const found = here.get(canonical(key));
    here.delete(canonical(key));
    if (mode === 'merge' && found) continue;
    const value = unpacked(raw);
    writes.push({ store: 'records', key, value: isPrefs(kind) ? withRemotes(value, remotesOf(found?.value)) : value });
  }
  if (mode === 'replace') for (const { key } of here.values()) writes.push({ store: 'records', key });
  const written = writes.filter((w) => w.value !== undefined).length;
  for (const [key, value] of backup.blobs) writes.push({ store: 'blobs', key, value: unpacked(value) });
  await backend.write(writes);
  const rows = await backend.everyRow();
  if (mode === 'replace') await backend.unlog(rows.map((r) => r.seq));
  const known = new Set(mode === 'replace' ? [] : rows.map((r) => canonical([r.kind, r.value])));
  for (const { kind, value } of backup.log) {
    const entry = unpacked(value);
    if (typeof kind === 'string' && !known.has(canonical([kind, entry]))) await backend.append(kind, entry, Number.MAX_SAFE_INTEGER);
  }
  return written;
}
