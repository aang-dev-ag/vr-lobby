/**
 * Who a player is (docs/PERSONAS.md §4): a key pair this browser makes once. The other player's page
 * challenges it, and approvals are bound to its id.
 */
import type { Backend } from '../store/db.ts';
import { copyOnce, diskStore } from '../store/records.ts';

const ALGORITHM = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const SIGNING = { name: 'ECDSA', hash: 'SHA-256' } as const;

export interface KeyStorage {
  load(): Promise<CryptoKeyPair | undefined>;
  save(pair: CryptoKeyPair): Promise<void>;
}

export interface PersonKey {
  /** The public key, raw, base64url. */
  publicKey: string;
  id: string;
  sign(text: string): Promise<string>;
}

export function base64url(bytes: ArrayBuffer | Uint8Array): string {
  let raw = '';
  for (const b of new Uint8Array(bytes)) raw += String.fromCharCode(b);
  return btoa(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  const raw = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export async function personId(publicKey: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', fromBase64url(publicKey));
  return base64url(digest.slice(0, 16));
}

/**
 * What is signed. The fingerprints are those of this very connection, both of them, so a proof made
 * for another connection cannot be passed on.
 */
export function proofText(nonce: string, fingerprints: readonly string[], signer: string): string {
  return ['vr-lobby-person-1', nonce, ...[...fingerprints].sort(), signer].join('\n');
}

export async function verifyProof(publicKey: string, text: string, signature: string): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey('raw', fromBase64url(publicKey), ALGORITHM, false, ['verify']);
    return await crypto.subtle.verify(SIGNING, key, fromBase64url(signature), new TextEncoder().encode(text));
  } catch {
    return false;
  }
}

/** The `a=fingerprint` lines of a session description. */
export function fingerprintsOf(sdp: string): string[] {
  return [...sdp.matchAll(/^a=fingerprint:(\S+ [0-9A-Fa-f:]+)\s*$/gm)].map((m) => m[1]!.toLowerCase());
}

export async function loadPersonKey(storage: KeyStorage): Promise<PersonKey> {
  let pair = await storage.load().catch(() => undefined);
  if (!pair) {
    pair = await crypto.subtle.generateKey(ALGORITHM, false, ['sign', 'verify']);
    // Without storage the key lasts as long as the page: approvals are asked for again.
    await storage.save(pair).catch((err: unknown) => console.warn('[vr-lobby] your person key cannot be kept:', err));
  }
  const { privateKey } = pair;
  const publicKey = base64url(await crypto.subtle.exportKey('raw', pair.publicKey));
  return {
    publicKey,
    id: await personId(publicKey),
    sign: async (text) => base64url(await crypto.subtle.sign(SIGNING, privateKey, new TextEncoder().encode(text))),
  };
}

/** Among the secrets of the lobby's one database, which are neither exported nor synced. */
function keptKeyStorage(backend: Backend): KeyStorage {
  const key: [string, string] = ['key', 'person'];
  const copied = copyOnce(backend, 'vr-lobby-person', async (old) =>
    (await old('keys')).map(([id, value]) => ({ store: 'secrets' as const, key: ['key', id] as [string, string], value })),
  );
  return {
    async load() {
      await copied;
      return (await backend.get('secrets', key)) as CryptoKeyPair | undefined;
    },
    async save(pair) {
      await copied;
      await backend.write([{ store: 'secrets', key, value: pair }]);
    },
  };
}

/** The pair in IndexedDB, which keeps a key without ever showing it. */
export function indexedKeyStorage(factory: IDBFactory = indexedDB): KeyStorage {
  const kept = diskStore();
  if (kept) return keptKeyStorage(kept.backend);
  const run = <T>(mode: IDBTransactionMode, use: (store: IDBObjectStore) => IDBRequest): Promise<T> =>
    new Promise((resolve, reject) => {
      const open = factory.open('vr-lobby-person', 1);
      open.onupgradeneeded = () => void open.result.createObjectStore('keys');
      open.onerror = () => reject(open.error ?? new Error('IndexedDB failed'));
      open.onsuccess = () => {
        const db = open.result;
        const transaction = db.transaction('keys', mode);
        const request = use(transaction.objectStore('keys'));
        transaction.oncomplete = () => {
          db.close();
          resolve(request.result as T);
        };
        transaction.onabort = () => {
          db.close();
          reject(transaction.error ?? new Error('IndexedDB failed'));
        };
      };
    });
  return {
    load: () => run<CryptoKeyPair | undefined>('readonly', (s) => s.get('person')),
    save: async (pair) => {
      await run('readwrite', (s) => s.put(pair, 'person'));
    },
  };
}
