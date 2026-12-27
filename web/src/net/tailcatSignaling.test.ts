import { describe, expect, it } from 'vitest';
import {
  clearStoredLobby,
  decodeWasmBytes,
  isPermanentDialError,
  nextDialRetryDelayMs,
  parseInvite,
  readStoredLobby,
  roleForInvite,
  writeStoredLobby,
} from './tailcatSignaling.ts';

const RAW_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

async function gzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Response(bytes as Uint8Array<ArrayBuffer>).body!.pipeThrough(
    new CompressionStream('gzip'),
  );
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

describe('decodeWasmBytes', () => {
  it('passes through raw \\0asm bytes already decompressed by Vite dev server', async () => {
    const out = await decodeWasmBytes(RAW_WASM);
    expect(Array.from(out)).toEqual(Array.from(RAW_WASM));
  });

  it('decompresses gzip-encoded \\0asm bytes served by static hosts', async () => {
    const gz = await gzipBytes(RAW_WASM);
    expect(gz[0]).toBe(0x1f);
    expect(gz[1]).toBe(0x8b);
    const out = await decodeWasmBytes(gz);
    expect(Array.from(out)).toEqual(Array.from(RAW_WASM));
  });

  it('rejects non-WASM, non-gzip payloads', async () => {
    await expect(decodeWasmBytes(new Uint8Array([0x3c, 0x21, 0x64, 0x6f]))).rejects.toThrow(
      /magic bytes/i,
    );
  });
});

function memoryStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> {
  const items = new Map<string, string>();
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
  };
}

describe('persistent lobby link', () => {
  const lobby = { addr: 'tcABC123', privateKeyJSON: '{"Private":"x","Public":{}}' };

  it('remembers and clears the hosted lobby across page loads', () => {
    const storage = memoryStorage();
    expect(readStoredLobby(storage)).toBeNull();
    expect(writeStoredLobby(lobby, storage)).toBe(true);
    expect(readStoredLobby(storage)).toEqual(lobby);
    clearStoredLobby(storage);
    expect(readStoredLobby(storage)).toBeNull();
  });

  it('returns false when storage is unavailable or rejects writes', () => {
    expect(writeStoredLobby(lobby, null)).toBe(false);
    const throwing = {
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    expect(writeStoredLobby(lobby, throwing)).toBe(false);
  });

  it('applies exponential backoff to guest dial retries and throttles hidden tabs', () => {
    expect(nextDialRetryDelayMs(0, false)).toBe(2000);
    expect(nextDialRetryDelayMs(1, false)).toBe(4000);
    expect(nextDialRetryDelayMs(2, false)).toBe(8000);
    expect(nextDialRetryDelayMs(3, false)).toBe(15_000);
    expect(nextDialRetryDelayMs(10, false)).toBe(15_000);
    expect(nextDialRetryDelayMs(0, true)).toBe(30_000);
    expect(nextDialRetryDelayMs(5, true)).toBe(30_000);
  });

  it('ignores corrupt or incomplete saved lobbies', () => {
    const storage = memoryStorage();
    storage.setItem('vr-lobby.lobby', '{not json');
    expect(readStoredLobby(storage)).toBeNull();
    storage.setItem('vr-lobby.lobby', JSON.stringify({ addr: 'tcABC123' }));
    expect(readStoredLobby(storage)).toBeNull();
    expect(readStoredLobby(null)).toBeNull();
  });

  it('makes the browser that owns the link the host and everyone else a guest', () => {
    expect(roleForInvite('tcABC123', lobby)).toBe('host');
    expect(roleForInvite('tcOTHER', lobby)).toBe('guest');
    expect(roleForInvite('tcABC123', null)).toBe('guest');
  });

  it('reads the lobby address from a link or a bare address', () => {
    expect(parseInvite('https://example.github.io/vr-lobby/?autoupdate=0#invite=tcABC%2B123')).toBe('tcABC+123');
    expect(parseInvite('  tcABC123 ')).toBe('tcABC123');
    expect(parseInvite('#invite=nope')).toBeNull();
    expect(parseInvite('https://example.github.io/vr-lobby/')).toBeNull();
    expect(parseInvite('')).toBeNull();
  });

  it('keeps retrying while the host is away but not on a bad invite', () => {
    expect(isPermanentDialError(new Error('meow handshake timed out'))).toBe(false);
    expect(isPermanentDialError('TCP connection refused')).toBe(false);
    expect(isPermanentDialError(new Error('invalid tailcat address: bad checksum'))).toBe(true);
  });
});
