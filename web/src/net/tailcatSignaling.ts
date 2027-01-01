import { SIGNALING_PORT, type SignalingMessage } from '../protocol/signalingMessages.ts';
import { NewcomerGate } from './newcomer.ts';
import {
  FrameDecoder,
  encodeFramedMessage,
  type SignalingEvents,
  type SignalingRole,
  type SignalingTransport,
} from './signaling.ts';

export const DEFAULT_DERP_MAP_URL = 'https://tailcat.dev/derpmap.json';

interface TailcatBrowserConn {
  readonly port: number;
  read(): Promise<Uint8Array | null>;
  write(data: Uint8Array): Promise<void>;
  closeWrite(): Promise<void>;
  close(): void;
}

interface TailcatListenerHandle {
  readonly addr: string;
  readonly privateKeyJSON: string;
  close(): void;
}

interface TailcatGlobals {
  tailcatListen?: (opts: {
    derpMapURL: string;
    privateKey?: string;
    verbose?: boolean;
    onConnection: (conn: TailcatBrowserConn) => void;
  }) => Promise<TailcatListenerHandle>;
  tailcatDial?: (opts: {
    addr: string;
    port: number;
    derpMapURL: string;
    privateKey?: string;
    verbose?: boolean;
  }) => Promise<TailcatBrowserConn>;
}

let bootPromise: Promise<void> | null = null;

function isWasmMagic(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x00 &&
    bytes[1] === 0x61 &&
    bytes[2] === 0x73 &&
    bytes[3] === 0x6d
  );
}

function isGzipMagic(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

/**
 * Decodes fetched `.wasm.gz` bytes across both static hosts (raw gzip magic `1f 8b`, e.g.
 * GitHub Pages / `vite preview`) and dev servers that already set `Content-Encoding: gzip`
 * (`vite dev`), where `fetch()` transparently yields raw `\0asm` bytes.
 */
export async function decodeWasmBytes(bytes: Uint8Array): Promise<Uint8Array> {
  if (isWasmMagic(bytes)) {
    return bytes;
  }
  if (!isGzipMagic(bytes)) {
    throw new Error('Unexpected tailcat WASM payload magic bytes');
  }
  const stream = new Response(bytes as Uint8Array<ArrayBuffer>).body;
  if (!stream) {
    throw new Error('Unable to create stream for tailcat WASM decompression');
  }
  const decompressed = new Uint8Array(
    await new Response(stream.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer(),
  );
  if (!isWasmMagic(decompressed)) {
    throw new Error('Decompressed tailcat WASM payload has invalid magic bytes');
  }
  return decompressed;
}

async function fetchTailcatWasm(): Promise<Response> {
  // Static hosts like GitHub Pages cannot negotiate Content-Encoding for .wasm,
  // so prefer pre-gzipped main.wasm.gz and inspect magic bytes before decompressing.
  try {
    const gz = await fetch('./tailcat/main.wasm.gz');
    if (gz.ok) {
      const wasmBytes = await decodeWasmBytes(new Uint8Array(await gz.arrayBuffer()));
      return new Response(wasmBytes as Uint8Array<ArrayBuffer>, {
        headers: { 'Content-Type': 'application/wasm' },
      });
    }
  } catch (err) {
    console.warn('[tailcat] main.wasm.gz fetch/decode failed, falling back to main.wasm:', err);
  }
  const raw = await fetch('./tailcat/main.wasm');
  if (!raw.ok) {
    throw new Error(`tailcat WASM not found (HTTP ${raw.status}). Run ./scripts/build-tailcat-wasm.sh`);
  }
  return new Response(raw.body, { headers: { 'Content-Type': 'application/wasm' } });
}

export async function ensureTailcatLoaded(): Promise<void> {
  if (!bootPromise) {
    bootPromise = (async () => {
      // Dynamic runtime import from public/tailcat/ so Vite never tries to bundle the generated loader.
      const modUrl = new URL('./tailcat/tailcat.js', window.location.href).toString();
      const mod = (await import(/* @vite-ignore */ modUrl)) as {
        default: (opts: { module_or_path: Promise<Response> | Response }) => Promise<unknown>;
      };
      await mod.default({ module_or_path: fetchTailcatWasm() });
      const g = globalThis as unknown as TailcatGlobals;
      if (typeof g.tailcatListen !== 'function' || typeof g.tailcatDial !== 'function') {
        throw new Error('tailcat-rs WASM initialized without globalThis.tailcatListen / tailcatDial');
      }
    })();
  }
  try {
    await bootPromise;
  } catch (err) {
    bootPromise = null;
    throw err;
  }
}

/** Extracts the lobby address from an invite URL (`…#invite=tc…`) or a bare `tc…` address. */
export function parseInvite(raw: string): string | null {
  const text = raw.trim();
  const hashAt = text.indexOf('#');
  const invite =
    hashAt >= 0 ? new URLSearchParams(text.slice(hashAt + 1)).get('invite')?.trim() : text;
  return invite && /^tc\S+$/.test(invite) ? invite : null;
}

export function readInviteFromHash(): string | null {
  return parseInvite(window.location.hash || '#');
}

const LOBBY_STORAGE_KEY = 'vr-lobby.lobby';
const DIAL_RETRY_MS = 2000;
const DIAL_RETRY_MAX_MS = 15_000;
const DIAL_RETRY_HIDDEN_MIN_MS = 30_000;

/** The lobby this browser hosts: its permanent address and the key that address is derived from. */
export interface StoredLobby {
  addr: string;
  privateKeyJSON: string;
}

type LobbyStorage = Pick<Storage, 'getItem' | 'setItem'>;
type RemovableStorage = Pick<Storage, 'removeItem'>;

let lobbyStorage: (LobbyStorage & RemovableStorage) | null = null;

/** Where the lobby link is kept from now on; without this, `localStorage`. */
export function useLobbyStorage(storage: LobbyStorage & RemovableStorage): void {
  lobbyStorage = storage;
}

function defaultStorage(): (LobbyStorage & RemovableStorage) | null {
  try {
    return lobbyStorage ?? window.localStorage;
  } catch {
    return null;
  }
}

export function readStoredLobby(storage: LobbyStorage | null = defaultStorage()): StoredLobby | null {
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(LOBBY_STORAGE_KEY) ?? 'null');
    if (typeof parsed !== 'object' || parsed === null) return null;
    const { addr, privateKeyJSON } = parsed as Partial<StoredLobby>;
    if (typeof addr !== 'string' || typeof privateKeyJSON !== 'string') return null;
    return addr.startsWith('tc') && privateKeyJSON ? { addr, privateKeyJSON } : null;
  } catch {
    return null;
  }
}

export function writeStoredLobby(lobby: StoredLobby, storage: LobbyStorage | null = defaultStorage()): boolean {
  if (!storage) return false;
  try {
    storage.setItem(LOBBY_STORAGE_KEY, JSON.stringify(lobby));
    return true;
  } catch {
    // storage unavailable (private mode) — the lobby link just won't survive a reload
    return false;
  }
}

export function clearStoredLobby(storage: RemovableStorage | null = defaultStorage()): void {
  try {
    storage?.removeItem(LOBBY_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
}

/** Exponential backoff for guest dial retries, throttled further when the tab is hidden. */
export function nextDialRetryDelayMs(attempt: number, hidden = false): number {
  const exp = Math.max(0, Math.min(attempt, 10));
  const base = Math.min(DIAL_RETRY_MAX_MS, DIAL_RETRY_MS * 2 ** exp);
  return hidden ? Math.max(DIAL_RETRY_HIDDEN_MIN_MS, base) : base;
}

/**
 * One link serves both players: the browser holding the key behind the invite address opens
 * the lobby (host), every other browser dials it (guest).
 */
export function roleForInvite(invite: string, stored: StoredLobby | null): SignalingRole {
  return stored?.addr === invite ? 'host' : 'guest';
}

export function inviteUrlFor(addr: string): string {
  const baseUrl = window.location.href.split('#')[0].split('?')[0];
  return `${baseUrl}#invite=${encodeURIComponent(addr)}`;
}

/** Dial failures that will never succeed on retry (malformed or unsupported invite). */
export function isPermanentDialError(err: unknown): boolean {
  return /invalid|legacy|parsing|required|must be/i.test(err instanceof Error ? err.message : String(err));
}

export interface TailcatSignalingOptions {
  role: SignalingRole;
  inviteAddr?: string;
  derpMapURL?: string;
  verbose?: boolean;
}

/**
 * E2E-encrypted signaling transport backed by spullara/tailcat-rs WASM over public DERP (WSS).
 * Strictly used for WebRTC signaling & lobby handshake — real-time media/poses go direct via WebRTC.
 */
export class TailcatSignaling implements SignalingTransport {
  readonly kind = 'tailcat' as const;
  readonly role: SignalingRole;

  private readonly derpMapURL: string;
  private readonly inviteAddr: string | undefined;
  private readonly verbose: boolean;
  private _inviteUrl = '';
  private listener: TailcatListenerHandle | null = null;
  private conn: TailcatBrowserConn | null = null;
  /** The host's: who of those that dial has the friend's place (net/newcomer.ts). */
  private gate: NewcomerGate<TailcatBrowserConn> | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private dialSleepCancel: (() => void) | null = null;
  private closed = false;
  private events: SignalingEvents = {};

  constructor(options: TailcatSignalingOptions) {
    this.role = options.role;
    this.inviteAddr = options.inviteAddr;
    this.derpMapURL = options.derpMapURL ?? DEFAULT_DERP_MAP_URL;
    this.verbose = options.verbose ?? false;
  }

  get inviteUrl(): string {
    return this._inviteUrl;
  }

  async start(events: SignalingEvents): Promise<void> {
    this.events = events;
    this.closed = false;
    events.onStatus?.('Loading tailcat-rs WASM…');
    await ensureTailcatLoaded();
    const g = globalThis as unknown as TailcatGlobals;

    if (this.role === 'host') {
      events.onStatus?.('Connecting to tailcat DERP relay…');
      const listen = (privateKey?: string) =>
        g.tailcatListen!({
          derpMapURL: this.derpMapURL,
          verbose: this.verbose,
          ...(privateKey ? { privateKey } : {}),
          onConnection: (conn) => this.handleIncomingConn(conn),
        });
      // Reusing the saved key keeps the lobby address — and so the invite link — the same forever.
      const stored = readStoredLobby();
      let listener: TailcatListenerHandle;
      try {
        listener = await listen(stored?.privateKeyJSON);
      } catch (err) {
        // Only an unreadable saved key is replaced; a network failure must not cost the link.
        if (!stored || !/privateKey/i.test(String(err))) throw err;
        console.warn('[tailcat] Saved lobby key is unusable; creating a new lobby link:', err);
        listener = await listen();
      }
      if (this.closed) {
        listener.close();
        return;
      }
      this.listener = listener;
      const saved = writeStoredLobby({ addr: listener.addr, privateKeyJSON: listener.privateKeyJSON });
      this._inviteUrl = inviteUrlFor(listener.addr);
      events.onStatus?.(
        saved
          ? 'Lobby open — waiting for your friend (this link is permanent, bookmark it)'
          : 'Lobby open — waiting for your friend (private browsing: link will reset on reload)',
      );
      return;
    }

    if (!this.inviteAddr) {
      throw new Error('Tailcat guest requires an #invite=tc... address');
    }
    this._inviteUrl = inviteUrlFor(this.inviteAddr);
    events.onStatus?.('Joining lobby…');
    // The host may not have opened the lobby yet (or may be reloading), so keep dialing until it answers.
    let conn: TailcatBrowserConn | null = null;
    let attempt = 0;
    while (!conn) {
      try {
        conn = await g.tailcatDial!({
          addr: this.inviteAddr,
          port: SIGNALING_PORT,
          derpMapURL: this.derpMapURL,
          verbose: this.verbose,
        });
      } catch (err) {
        if (this.closed) return;
        if (isPermanentDialError(err)) throw err;
        events.onStatus?.('Waiting for your friend to open the lobby…');
        const hidden = typeof document !== 'undefined' && document.hidden;
        await this.sleepDial(nextDialRetryDelayMs(attempt, hidden));
        attempt = Math.min(attempt + 1, 10);
      }
      if (this.closed) {
        conn?.close();
        return;
      }
    }
    this.conn = conn;
    // Only the signalling stream so far: the players are together once the page says "Connected".
    events.onStatus?.('Reached your friend’s lobby — joining…');
    events.onPeerConnected?.();
    void this.readLoop(conn);
  }

  private handleIncomingConn(conn: TailcatBrowserConn): void {
    if (conn.port !== SIGNALING_PORT || this.closed) {
      conn.close();
      return;
    }
    // v1 is strictly 2-person, and a new arrival may be the friend coming back (reload, rejoin) or anything
    // else that has the link: it takes the friend's place only once their connection is not alive.
    this.gate ??= new NewcomerGate<TailcatBrowserConn>({
      alive: () => this.events.linkAlive?.() ?? false,
      accept: (friend, queued) => {
        this.conn = friend;
        // Only the signalling stream so far: the players are together once the page says "Connected".
        this.events.onStatus?.('Your friend is joining…');
        this.events.onPeerConnected?.();
        for (const msg of queued) this.events.onMessage?.(msg);
      },
      drop: (old) => {
        try {
          old.close();
        } catch {
          // ignore
        }
      },
      onCaller: (event, caller) => this.events.onCaller?.(event, caller),
    });
    this.gate.arrive(conn);
    void this.readLoop(conn);
  }

  private async readLoop(conn: TailcatBrowserConn): Promise<void> {
    const decoder = new FrameDecoder();
    try {
      while (!this.closed) {
        const chunk = await conn.read();
        if (chunk === null) break;
        const msgs = decoder.push(chunk);
        for (const msg of msgs) {
          // One who waits for the friend's place has what they say kept for them.
          if (!this.gate || this.gate.message(conn, msg)) this.events.onMessage?.(msg);
        }
      }
      if (!this.closed && this.conn === conn) {
        this.conn = null;
        this.events.onPeerDisconnected?.('tailcat stream closed');
      }
    } catch (err) {
      if (!this.closed && this.conn === conn) {
        this.events.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
      if (this.conn === conn) {
        this.conn = null;
        this.events.onPeerDisconnected?.('tailcat read error');
      }
    } finally {
      conn.close();
      // After the page has heard that the friend's stream ended: one who waited is let in now.
      if (!this.closed) this.gate?.closed(conn);
    }
  }

  async send(msg: SignalingMessage): Promise<void> {
    const conn = this.conn;
    if (!conn || this.closed) {
      throw new Error('tailcat signaling stream is not connected');
    }
    const framed = encodeFramedMessage(msg);
    // Serialize writes because tailcat-rs BrowserConn rejects concurrent write() calls.
    this.writeChain = this.writeChain
      .then(() => {
        if (this.closed || this.conn !== conn) return;
        return conn.write(framed);
      })
      .catch((err) => {
        this.events.onError?.(err instanceof Error ? err : new Error(String(err)));
      });
    await this.writeChain;
  }

  private sleepDial(ms: number): Promise<void> {
    if (this.closed) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        if (typeof document !== 'undefined') {
          document.removeEventListener('visibilitychange', onVis);
        }
        if (this.dialSleepCancel === finish) {
          this.dialSleepCancel = null;
        }
        resolve();
      };
      const onVis = () => {
        if (typeof document !== 'undefined' && !document.hidden) {
          finish();
        }
      };
      const timer = window.setTimeout(finish, ms);
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', onVis);
      }
      this.dialSleepCancel = finish;
    });
  }

  redial(): SignalingTransport | null {
    const invite = parseInvite(this.inviteUrl);
    return invite ? new TailcatSignaling({ role: 'guest', inviteAddr: invite }) : null;
  }

  close(): void {
    this.closed = true;
    this.dialSleepCancel?.();
    this.dialSleepCancel = null;
    this.gate?.dispose();
    this.gate = null;
    try {
      this.conn?.close();
    } catch {
      // ignore
    }
    this.conn = null;
    try {
      this.listener?.close();
    } catch {
      // ignore
    }
    this.listener = null;
  }
}
