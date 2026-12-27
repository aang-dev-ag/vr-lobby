import { parseInvite } from './tailcatSignaling.ts';

/**
 * The one lobby shown on the plain page URL. `lobby.json` is a public static file, so it holds
 * the lobby address only in encrypted form (PBKDF2-SHA256 -> AES-256-GCM). The password is
 * checked by decrypting in the browser; it is never sent or stored anywhere. Anyone can download
 * the file and guess offline, so the password's length is what protects the lobby.
 */
export interface SealedLobby {
  v: 1;
  /** Shown before unlocking, so it is public. */
  name: string;
  iterations: number;
  salt: string;
  iv: string;
  data: string;
}

export const LOBBY_FILE = 'lobby.json';
/** Where the host pastes a newly sealed lobby; saving it to `main` redeploys the site. */
export const LOBBY_FILE_EDIT_URL =
  'https://github.com/aang-dev-ag/vr-lobby/edit/main/web/public/lobby.json';
export const MIN_LOBBY_PASSWORD_LENGTH = 12;

const KDF_ITERATIONS = 600_000;
const MAX_KDF_ITERATIONS = 5_000_000;
const UNLOCKED_STORAGE_KEY = 'vr-lobby.unlockedLobby';

type LobbyStorage = Pick<Storage, 'getItem' | 'setItem'>;

function defaultStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function toBase64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

/** NFKC, because the same characters can be typed as different code points on different keyboards. */
async function deriveKey(
  password: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number,
  usage: KeyUsage,
): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password.normalize('NFKC')),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    [usage],
  );
}

export async function sealLobby(
  opts: { name: string; addr: string; password: string },
  iterations = KDF_ITERATIONS,
): Promise<SealedLobby> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(opts.password, salt, iterations, 'encrypt');
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(opts.addr));
  return {
    v: 1,
    name: opts.name,
    iterations,
    salt: toBase64(salt),
    iv: toBase64(iv),
    data: toBase64(new Uint8Array(data)),
  };
}

/** The lobby address, or null when the password is wrong. */
export async function openSealedLobby(lobby: SealedLobby, password: string): Promise<string | null> {
  const key = await deriveKey(password, fromBase64(lobby.salt), lobby.iterations, 'decrypt');
  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromBase64(lobby.iv) },
      key,
      fromBase64(lobby.data),
    );
    return parseInvite(new TextDecoder().decode(plain));
  } catch (err) {
    if (err instanceof DOMException && err.name === 'OperationError') return null;
    throw err;
  }
}

export function lobbyFileText(lobby: SealedLobby): string {
  return `${JSON.stringify({ lobby }, null, 2)}\n`;
}

/** Reads `lobby.json`; null when no lobby is published or the file is not one we understand. */
export function parseLobbyFile(file: unknown): SealedLobby | null {
  const lobby = (file as { lobby?: Partial<SealedLobby> | null } | null)?.lobby;
  if (!lobby || lobby.v !== 1) return null;
  const { name, iterations, salt, iv, data } = lobby;
  if (typeof name !== 'string' || typeof salt !== 'string' || typeof iv !== 'string') return null;
  if (typeof data !== 'string' || !Number.isInteger(iterations)) return null;
  if (iterations! < 1 || iterations! > MAX_KDF_ITERATIONS) return null;
  return { v: 1, name: name.slice(0, 40) || 'Lobby', iterations: iterations!, salt, iv, data };
}

export async function fetchPublishedLobby(): Promise<SealedLobby | null> {
  const res = await fetch(new URL(LOBBY_FILE, document.baseURI), { cache: 'no-store' });
  if (!res.ok) throw new Error(`${LOBBY_FILE}: HTTP ${res.status}`);
  return parseLobbyFile(await res.json());
}

/** The address this browser already unlocked, as long as the published lobby is still the same. */
export function readUnlockedLobby(
  lobby: SealedLobby,
  storage: LobbyStorage | null = defaultStorage(),
): string | null {
  try {
    const saved = JSON.parse(storage?.getItem(UNLOCKED_STORAGE_KEY) ?? 'null') as {
      data?: unknown;
      addr?: unknown;
    } | null;
    return saved?.data === lobby.data && typeof saved.addr === 'string' ? parseInvite(saved.addr) : null;
  } catch {
    return null;
  }
}

export function writeUnlockedLobby(
  lobby: SealedLobby,
  addr: string,
  storage: LobbyStorage | null = defaultStorage(),
): void {
  try {
    storage?.setItem(UNLOCKED_STORAGE_KEY, JSON.stringify({ data: lobby.data, addr }));
  } catch {
    // storage unavailable (private mode) — the password is asked again next time
  }
}
