import { SIGNALING_PORT, type SignalingMessage } from '../protocol/packets.ts';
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

export function readInviteFromHash(): string | null {
  const hash = window.location.hash.replace(/^#/, '');
  if (!hash) return null;
  const params = new URLSearchParams(hash);
  const invite = params.get('invite')?.trim();
  return invite && invite.startsWith('tc') ? invite : null;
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
  private readonly inviteAddr?: string;
  private readonly verbose: boolean;
  private _inviteUrl = '';
  private listener: TailcatListenerHandle | null = null;
  private conn: TailcatBrowserConn | null = null;
  private writeChain: Promise<void> = Promise.resolve();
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
      this.listener = await g.tailcatListen!({
        derpMapURL: this.derpMapURL,
        verbose: this.verbose,
        onConnection: (conn) => this.handleIncomingConn(conn),
      });
      const baseUrl = window.location.href.split('#')[0].split('?')[0];
      this._inviteUrl = `${baseUrl}#invite=${encodeURIComponent(this.listener.addr)}`;
      events.onStatus?.('Lobby ready — share invite link');
      return;
    }

    if (!this.inviteAddr) {
      throw new Error('Tailcat guest requires an #invite=tc... address');
    }
    events.onStatus?.('Dialing host via tailcat…');
    const conn = await g.tailcatDial!({
      addr: this.inviteAddr,
      port: SIGNALING_PORT,
      derpMapURL: this.derpMapURL,
      verbose: this.verbose,
    });
    if (this.closed) {
      conn.close();
      return;
    }
    this.conn = conn;
    this._inviteUrl = window.location.href;
    events.onStatus?.('Connected to host signaling');
    events.onPeerConnected?.();
    void this.readLoop(conn);
  }

  private handleIncomingConn(conn: TailcatBrowserConn): void {
    // Reject unexpected ports or extra concurrent peers (v1 is strictly 2-person).
    if (conn.port !== SIGNALING_PORT || this.conn !== null || this.closed) {
      conn.close();
      return;
    }
    this.conn = conn;
    this.events.onStatus?.('Guest connected via tailcat');
    this.events.onPeerConnected?.();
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
          this.events.onMessage?.(msg);
        }
      }
      if (!this.closed && this.conn === conn) {
        this.conn = null;
        this.events.onPeerDisconnected?.('tailcat stream closed');
      }
    } catch (err) {
      if (!this.closed) {
        this.events.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
      if (this.conn === conn) {
        this.conn = null;
        this.events.onPeerDisconnected?.('tailcat read error');
      }
    } finally {
      conn.close();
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

  close(): void {
    this.closed = true;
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
