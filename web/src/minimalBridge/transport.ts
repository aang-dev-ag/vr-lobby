/**
 * One connection to one minimal bridge (protocol/minimal-bridge-v1.md): the `hello`, the numbered
 * requests, the binary stream sockets and the reconnecting. It says nothing about what the frames
 * mean.
 */
import type { AgentLinkState } from '../agents/agentLink.ts';
import type { BridgeFrameOf, MinimalReplies, MinimalStream, MinimalTransport, RequestBody, RequestType } from './contracts.ts';
import {
  MINIMAL_CLOSE_BAD_TOKEN,
  MINIMAL_CLOSE_PROTOCOL,
  MINIMAL_CLOSE_REPLACED,
  MINIMAL_PROTOCOL_NAME,
  MINIMAL_PROTOCOL_VERSION,
  MINIMAL_STREAM_PATH_PREFIX,
  MINIMAL_WS_PATH,
} from './wire.ts';
import type { BridgeFrame, Manifest, PageFrame } from './wire.ts';

export const RETRY_MIN_MS = 1_000;
export const RETRY_MAX_MS = 30_000;
/** As long as the bridge waits for the `hello`. */
export const WELCOME_TIMEOUT_MS = 10_000;
/** As long as the bridge keeps an unclaimed stream id. */
export const STREAM_OPEN_TIMEOUT_MS = 10_000;
export const REQUEST_TIMEOUT_MS = 30_000;
/** A program run once may transcribe or synthesise for a while. */
export const RUN_TIMEOUT_MS = 150_000;
/** On top of the `timeout_ms` of a request, so that the bridge's own answer comes first. */
const TIMEOUT_MARGIN_MS = 5_000;
/** How long a closed stream waits for `stream.closed`, which has the close code of the far end. */
export const STREAM_CLOSE_GRACE_MS = 250;

const OPEN = 1;
const CLOSED = 3;
const NORMAL_CLOSE = 1000;
const ABNORMAL_CLOSE = 1006;
/** Close codes from here on are an application's own, and mean what they say. */
const APP_CLOSE_CODES = 4000;

/** The part of `WebSocket` the transport uses. */
export interface TransportSocket {
  readonly readyState: number;
  binaryType?: string;
  onopen: (() => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number }) => void) | null;
  send(data: string | ArrayBufferView<ArrayBuffer>): void;
  close(): void;
}

export interface SocketTarget {
  url: string;
  protocols: string[];
  /** Set for the socket of a stream, absent for the control socket. */
  streamId?: string;
}

export interface MinimalTransportOptions {
  WebSocket?: new (url: string, protocols?: string[]) => TransportSocket;
  /** Makes the sockets instead of `WebSocket`: a bridge reached through another one has no address. */
  createSocket?: (target: SocketTarget) => TransportSocket;
  setTimeout?: (run: () => void, ms: number) => unknown;
  clearTimeout?: (timer: unknown) => void;
  clientVersion?: string;
  requestTimeoutMs?: number;
}

/** A refusal of the bridge's (its `code`), or `disconnected` or `timeout`. */
export class MinimalBridgeError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'MinimalBridgeError';
    this.code = code;
  }
}

/**
 * A stream that is still being opened, as a socket: a transport can speak `/minimal/v1` inside it.
 */
export function createStreamSocket(openStream: () => Promise<MinimalStream>): TransportSocket {
  let stream: MinimalStream | null = null;
  let readyState = 0;
  const socket: TransportSocket = {
    get readyState() {
      return readyState;
    },
    onopen: null,
    onmessage: null,
    onclose: null,
    send(data) {
      if (readyState === OPEN) stream?.send(data);
    },
    close() {
      readyState = CLOSED;
      stream?.close();
    },
  };
  const ended = (code: number): void => {
    if (readyState === CLOSED) return;
    readyState = CLOSED;
    socket.onclose?.({ code });
  };
  openStream().then(
    (opened) => {
      // Given up while it was being opened.
      if (readyState === CLOSED) return opened.close();
      stream = opened;
      readyState = OPEN;
      opened.onmessage = (data) => {
        if (readyState === OPEN) socket.onmessage?.({ data });
      };
      opened.onclose = ended;
      socket.onopen?.();
    },
    () => ended(ABNORMAL_CLOSE),
  );
  return socket;
}

interface Pending {
  expect: string;
  timer: unknown;
  resolve: (frame: BridgeFrame) => void;
  reject: (error: MinimalBridgeError) => void;
}

interface StreamEntry {
  /** The control connection is gone, and the stream with it. */
  abort(): void;
  /** `stream.closed` came. */
  ended(code: number | undefined): void;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function parseFrame(data: unknown): BridgeFrame | null {
  if (typeof data !== 'string') return null;
  try {
    const value: unknown = JSON.parse(data);
    return isObject(value) && typeof value.type === 'string' ? (value as unknown as BridgeFrame) : null;
  } catch {
    return null;
  }
}

/** One listener that throws must not keep the others, or the connection, from hearing. */
function tell<T>(listeners: ReadonlySet<(value: T) => void>, value: T): void {
  for (const listener of [...listeners]) {
    try {
      listener(value);
    } catch (error) {
      console.warn('[vr-lobby] a minimal bridge listener failed', error);
    }
  }
}

function timeoutFor(frame: { type: string; timeout_ms?: number }, fallback: number): number {
  if (frame.timeout_ms !== undefined) return frame.timeout_ms + TIMEOUT_MARGIN_MS;
  return frame.type === 'exec.run' ? Math.max(fallback, RUN_TIMEOUT_MS) : fallback;
}

export function createMinimalTransport(opts: MinimalTransportOptions = {}): MinimalTransport {
  const Socket = opts.WebSocket ?? (globalThis.WebSocket as unknown as new (url: string, protocols?: string[]) => TransportSocket);
  const createSocket = opts.createSocket ?? ((target: SocketTarget) => new Socket(target.url, target.protocols));
  const after = opts.setTimeout ?? ((run: () => void, ms: number): unknown => setTimeout(run, ms));
  const cancel = opts.clearTimeout ?? ((timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  const requestTimeout = opts.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;

  let ws: TransportSocket | null = null;
  let target = '';
  let token = '';
  let wanted = false;
  let disposed = false;
  let state: AgentLinkState = 'off';
  let manifest: Manifest | null = null;
  let version = 0;
  let retryMs = RETRY_MIN_MS;
  let retryTimer: unknown = null;
  let welcomeTimer: unknown = null;
  let serial = 0;
  const pending = new Map<number, Pending>();
  const streams = new Map<string, StreamEntry>();
  const frameListeners = new Set<(frame: BridgeFrame) => void>();
  const stateListeners = new Set<(state: AgentLinkState) => void>();

  const protocols = (): string[] => (token ? ['token', token] : []);

  const setState = (next: AgentLinkState): void => {
    if (next === state) return;
    state = next;
    tell(stateListeners, next);
  };

  const send = (frame: PageFrame): boolean => {
    if (ws?.readyState !== OPEN) return false;
    ws.send(JSON.stringify(frame));
    return true;
  };

  const stopWelcomeTimer = (): void => {
    if (welcomeTimer !== null) cancel(welcomeTimer);
    welcomeTimer = null;
  };

  /** What belonged to the connection that is gone: its requests and its streams. */
  const forget = (): void => {
    stopWelcomeTimer();
    manifest = null;
    version = 0;
    const requests = [...pending.values()];
    pending.clear();
    for (const request of requests) {
      cancel(request.timer);
      request.reject(new MinimalBridgeError('disconnected', 'The bridge disconnected.'));
    }
    for (const stream of [...streams.values()]) stream.abort();
    streams.clear();
  };

  /** Ends the current socket and any retry. */
  const drop = (): void => {
    if (retryTimer !== null) cancel(retryTimer);
    retryTimer = null;
    const old = ws;
    ws = null;
    if (old) {
      old.onopen = null;
      old.onmessage = null;
      old.onclose = null;
      try {
        old.close();
      } catch {
        // already closed
      }
    }
    forget();
  };

  const stop = (final: AgentLinkState): void => {
    wanted = false;
    drop();
    setState(final);
  };

  const retry = (): void => {
    setState(state === 'connected' ? 'connecting' : 'unreachable');
    // A listener may have turned the transport off or connected it elsewhere.
    if (!wanted || ws !== null || retryTimer !== null) return;
    retryTimer = after(() => {
      retryTimer = null;
      open();
    }, retryMs);
    retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
  };

  const welcome = (frame: BridgeFrameOf<'welcome'>): boolean => {
    // A newer bridge comes down to this version. One version older is spoken to as it is: what came after
    // it (single keys, `version`) is not sent to it.
    if (frame.protocol !== MINIMAL_PROTOCOL_NAME || !(frame.version >= MINIMAL_PROTOCOL_VERSION - 1)) {
      console.warn('[vr-lobby] this bridge speaks another protocol; update it');
      stop('unreachable');
      return false;
    }
    stopWelcomeTimer();
    retryMs = RETRY_MIN_MS;
    manifest = frame.manifest;
    version = Math.min(frame.version, MINIMAL_PROTOCOL_VERSION);
    setState('connected');
    return true;
  };

  const settle = (frame: BridgeFrame): void => {
    const id = 'req_id' in frame ? frame.req_id : undefined;
    if (id === undefined) return;
    const request = pending.get(id);
    if (!request) {
      // Nobody waits any more: what was opened for it is let go.
      if (frame.type === 'stream.opened') send({ type: 'stream.close', stream_id: frame.stream_id });
      else if (frame.type === 'exec.spawned') send({ type: 'exec.close', handle_id: frame.handle_id });
      return;
    }
    if (frame.type !== 'error' && frame.type !== request.expect) return;
    pending.delete(id);
    cancel(request.timer);
    if (frame.type === 'error') request.reject(new MinimalBridgeError(frame.code, frame.message));
    else request.resolve(frame);
  };

  const receive = (data: unknown): void => {
    const frame = parseFrame(data);
    if (!frame) return;
    if (frame.type === 'welcome') {
      if (!welcome(frame)) return;
    } else if (state !== 'connected') {
      return;
    } else if (frame.type === 'stream.closed') {
      streams.get(frame.stream_id)?.ended(frame.code);
    } else {
      settle(frame);
    }
    tell(frameListeners, frame);
  };

  const closed = (code: number): void => {
    ws = null;
    forget();
    if (code === MINIMAL_CLOSE_BAD_TOKEN) return stop('unauthorized');
    // Another lobby page has the bridge now: taking it back would go on for ever.
    if (code === MINIMAL_CLOSE_REPLACED) return stop('off');
    if (code === MINIMAL_CLOSE_PROTOCOL) return stop('unreachable');
    if (wanted) retry();
  };

  const open = (): void => {
    let socket: TransportSocket;
    try {
      socket = createSocket({ url: target, protocols: protocols() });
    } catch {
      stop('unreachable'); // not an address a socket can be opened to; retrying would not help
      return;
    }
    ws = socket;
    socket.onopen = () => {
      if (ws !== socket) return;
      send({
        type: 'hello',
        protocol: MINIMAL_PROTOCOL_NAME,
        version: MINIMAL_PROTOCOL_VERSION,
        ...(opts.clientVersion !== undefined ? { client_version: opts.clientVersion } : {}),
      });
    };
    socket.onmessage = (ev) => {
      if (ws === socket) receive(ev.data);
    };
    socket.onclose = (ev) => {
      if (ws === socket) closed(ev.code);
    };
    welcomeTimer = after(() => {
      welcomeTimer = null;
      if (ws !== socket) return;
      drop();
      retry();
    }, WELCOME_TIMEOUT_MS);
  };

  const request = <T extends RequestType>(body: RequestBody<T>): Promise<BridgeFrameOf<MinimalReplies[T]>> => {
    const frame = body as unknown as { type: T; timeout_ms?: number };
    return new Promise<BridgeFrameOf<MinimalReplies[T]>>((resolve, reject) => {
      if (state !== 'connected' || ws?.readyState !== OPEN) {
        reject(new MinimalBridgeError('disconnected', 'The bridge is not connected.'));
        return;
      }
      const id = ++serial;
      const timer = after(() => {
        pending.delete(id);
        reject(new MinimalBridgeError('timeout', `The bridge did not answer ${frame.type} in time.`));
      }, timeoutFor(frame, requestTimeout));
      const expect = REPLIES[frame.type];
      pending.set(id, { expect, timer, resolve: resolve as (value: BridgeFrame) => void, reject });
      try {
        send({ ...frame, req_id: id } as unknown as PageFrame);
      } catch (error) {
        pending.delete(id);
        cancel(timer);
        reject(new MinimalBridgeError('failed', String(error)));
      }
    });
  };

  /** The socket of a stream the bridge has said yes to. */
  const openStreamSocket = (streamId: string): Promise<MinimalStream> =>
    new Promise<MinimalStream>((resolve, reject) => {
      const url = new URL(target);
      url.pathname = MINIMAL_STREAM_PATH_PREFIX + encodeURIComponent(streamId);
      let socket: TransportSocket;
      try {
        socket = createSocket({ url: url.toString(), protocols: protocols(), streamId });
      } catch (error) {
        send({ type: 'stream.close', stream_id: streamId });
        reject(new MinimalBridgeError('failed', String(error)));
        return;
      }
      socket.binaryType = 'arraybuffer';
      let opened = false;
      let done = false;
      let farCode: number | undefined;
      let ownCode: number | null = null;
      let timer: unknown = null;

      const stopTimer = (): void => {
        if (timer !== null) cancel(timer);
        timer = null;
      };
      const stream: MinimalStream = {
        id: streamId,
        onmessage: null,
        onclose: null,
        send(data) {
          if (!done && socket.readyState === OPEN) socket.send(data);
        },
        close() {
          finish(NORMAL_CLOSE);
        },
      };
      const finish = (code: number): void => {
        if (done) return;
        done = true;
        stopTimer();
        streams.delete(streamId);
        socket.onopen = null;
        socket.onmessage = null;
        socket.onclose = null;
        try {
          socket.close();
        } catch {
          // already closed
        }
        if (opened) stream.onclose?.(code);
        else reject(new MinimalBridgeError('failed', `The stream was not opened (${code}).`));
      };

      streams.set(streamId, {
        abort: () => finish(ABNORMAL_CLOSE),
        ended(code) {
          farCode = code;
          if (ownCode !== null) finish(code ?? ownCode);
        },
      });
      socket.onopen = () => {
        opened = true;
        stopTimer();
        resolve(stream);
      };
      socket.onmessage = (ev) => {
        if (typeof ev.data === 'string' || ev.data instanceof ArrayBuffer) stream.onmessage?.(ev.data);
      };
      socket.onclose = (ev) => {
        if (!opened || ev.code >= APP_CLOSE_CODES || farCode !== undefined) return finish(farCode ?? ev.code);
        // The control connection may still be bringing the far end's code.
        ownCode = ev.code;
        timer = after(() => finish(ev.code), STREAM_CLOSE_GRACE_MS);
      };
      timer = after(() => {
        timer = null;
        send({ type: 'stream.close', stream_id: streamId });
        finish(ABNORMAL_CLOSE);
      }, STREAM_OPEN_TIMEOUT_MS);
    });

  return {
    get state() {
      return state;
    },
    get manifest() {
      return manifest;
    },
    get version() {
      return version;
    },
    connect(url, pairingToken) {
      if (disposed) return;
      drop();
      wanted = true;
      retryMs = RETRY_MIN_MS;
      // Sent as a subprotocol of the handshake, never in the address.
      token = pairingToken.trim();
      try {
        const parsed = new URL(url.trim());
        parsed.search = '';
        parsed.hash = '';
        if (parsed.pathname === '/') parsed.pathname = MINIMAL_WS_PATH;
        target = parsed.toString();
      } catch {
        stop('unreachable');
        return;
      }
      setState('connecting');
      if (wanted && ws === null && retryTimer === null) open();
    },
    disconnect: () => stop('off'),
    send: (frame) => state === 'connected' && send(frame),
    request,
    async openStream(wantedStream) {
      const reply = await request<'stream.open'>({ ...wantedStream, type: 'stream.open' });
      // The connection may have gone between the answer and here.
      if (state !== 'connected') throw new MinimalBridgeError('disconnected', 'The bridge disconnected.');
      return openStreamSocket(reply.stream_id);
    },
    onFrame(listener) {
      frameListeners.add(listener);
      return () => void frameListeners.delete(listener);
    },
    onState(listener) {
      stateListeners.add(listener);
      return () => void stateListeners.delete(listener);
    },
    dispose() {
      disposed = true;
      stop('off');
      frameListeners.clear();
      stateListeners.clear();
    },
  };
}

/** `MinimalReplies` as a value. */
const REPLIES: { [T in RequestType]: MinimalReplies[T] } = {
  'exec.spawn': 'exec.spawned',
  'exec.attach': 'exec.attached',
  'exec.list': 'exec.listed',
  'exec.run': 'exec.result',
  'http.request': 'http.response',
  'stream.open': 'stream.opened',
  'web.fetch': 'web.fetched',
  'url.open': 'url.opened',
  'fs.read': 'fs.read_result',
  'fs.list': 'fs.listed',
};
