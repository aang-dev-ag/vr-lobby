import { describe, expect, it } from 'vitest';

import { exportBackup, importBackup, readBackup } from './backup.ts';
import { memoryBackend, type Backend } from './db.ts';

async function filled(): Promise<Backend> {
  const backend = memoryBackend();
  await backend.write([
    { store: 'records', key: ['setting', 'a'], value: { n: 0, value: '1' } },
    { store: 'records', key: ['mb.prefs', 'prefs'], value: { remotes: [{ token: 'secret-token' }], lend: true } },
    { store: 'records', key: ['mb.pictures', 'p'], value: { data: new Blob([new Uint8Array([1, 2])], { type: 'image/png' }) } },
    { store: 'secrets', key: ['secret', 'vr-lobby.agent'], value: 'secret-pairing' },
    { store: 'blobs', key: 'h', value: new Uint8Array([3, 4]).buffer },
    { store: 'meta', key: 'replica', value: 'r' },
  ]);
  await backend.append('activity', { n: 1 }, 10);
  return backend;
}

const file = async (backend: Backend): Promise<string> => JSON.stringify(await exportBackup(backend));

describe('export and import', () => {
  it('carries records, bytes and logs to another browser, and no secret', async () => {
    const text = await file(await filled());
    expect(text).not.toContain('secret-');
    const other = memoryBackend();
    expect(await importBackup(other, readBackup(text), 'replace')).toBe(3);
    const picture = (await other.get('records', ['mb.pictures', 'p'])) as { data: Blob };
    expect([picture.data.type, new Uint8Array(await picture.data.arrayBuffer())]).toEqual(['image/png', new Uint8Array([1, 2])]);
    expect(new Uint8Array((await other.get('blobs', 'h')) as ArrayBuffer)).toEqual(new Uint8Array([3, 4]));
    expect((await other.rows('activity')).map((r) => r.value)).toEqual([{ n: 1 }]);
  });

  it('merging adds only what is missing; replacing restores the file, and keeps this browser’s secrets', async () => {
    const text = await file(await filled());
    const other = await filled();
    await other.write([
      { store: 'records', key: ['setting', 'a'], value: { n: 0, value: 'mine' } },
      { store: 'records', key: ['setting', 'b'], value: { n: 1, value: 'new' } },
    ]);
    await importBackup(other, readBackup(text), 'merge');
    expect(await other.get('records', ['setting', 'a'])).toEqual({ n: 0, value: 'mine' });
    expect(await other.rows('activity')).toHaveLength(1);
    await importBackup(other, readBackup(text), 'replace');
    expect(await other.get('records', ['setting', 'a'])).toEqual({ n: 0, value: '1' });
    expect(await other.get('records', ['setting', 'b'])).toBeUndefined();
    expect(await other.get('records', ['mb.prefs', 'prefs'])).toEqual({ remotes: [{ token: 'secret-token' }], lend: true });
    expect(await other.get('secrets', ['secret', 'vr-lobby.agent'])).toBe('secret-pairing');
  });

  it('refuses another file and a newer format', () => {
    expect(() => readBackup('{}')).toThrow('not a vr-lobby export');
    expect(() => readBackup('nonsense')).toThrow('not a vr-lobby export');
    expect(() => readBackup(JSON.stringify({ format: 'vr-lobby-backup', version: 2, records: [], blobs: [], log: [] }))).toThrow('newer');
  });
});
