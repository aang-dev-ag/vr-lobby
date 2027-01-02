/**
 * The ACP v1 client of the page: JSON-RPC, one message per line, over whatever carries it. The bridge
 * only forwards, so a line is all it sees. What an agent sends is read by hand and leniently: a variant
 * or a field this page does not know never ends a session.
 */
import { debugEvent } from '../../../diag/debugLog.ts';
import { launchOf } from './launch.ts';
import type { MinimalStream, MinimalTransport } from '../../../minimalBridge/contracts.ts';
import type { BridgeFrame } from '../../../minimalBridge/wire.ts';

export const ACP_PROTOCOL_VERSION = 1;
/** JSON-RPC: ACP's "authentication required". */
export const AUTH_REQUIRED = -32000;
export const REQUEST_CANCELLED = -32800;
/** Of output of a process nobody has asked for yet, so much is kept until somebody does. */
const MAX_UNCLAIMED = 2000;
const HTTP_TIMEOUT_MS = 600_000;

export type Json = Record<string, unknown>;

export const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** What carries the lines of one agent. */
export interface LineChannel {
  /** Of the process, to `exec.attach` to it after a reload; null for an endpoint. */
  readonly handleId: string | null;
  /** The working directory, where the bridge said one. */
  readonly cwd: string | null;
  /** The number of the last line that was handed on; -1 before the first. */
  readonly seq: number;
  /** False when it could not be sent. */
  write(line: string): boolean;
  /** Ends the process or the connection. */
  close(): void;
  /** Stops listening and leaves the process running, for the next page. */
  detach(): void;
  listen(to: ChannelListener): void;
}

export interface ChannelListener {
  line(line: string): void;
  stderr(text: string): void;
  exited(why: string): void;
}

// --- Processes.

type ExecFrame = Extract<BridgeFrame, { type: 'exec.stdout' | 'exec.stderr' | 'exec.exited' }>;

/** Hands the frames of each process to whoever speaks with it, also those that came before they did. */
export class ExecRouter {
  private readonly takers = new Map<string, (frame: ExecFrame) => void>();
  private unclaimed: ExecFrame[] = [];
  private readonly off: () => void;

  constructor(readonly transport: MinimalTransport) {
    this.off = transport.onFrame((frame) => {
      if (frame.type !== 'exec.stdout' && frame.type !== 'exec.stderr' && frame.type !== 'exec.exited') return;
      const take = this.takers.get(frame.handle_id);
      if (take) take(frame);
      else this.unclaimed = [...this.unclaimed.slice(1 - MAX_UNCLAIMED), frame];
    });
  }

  claim(handleId: string, take: (frame: ExecFrame) => void): void {
    this.takers.set(handleId, take);
    const early = this.unclaimed.filter((f) => f.handle_id === handleId);
    this.unclaimed = this.unclaimed.filter((f) => f.handle_id !== handleId);
    for (const frame of early) take(frame);
  }

  release(handleId: string): void {
    this.takers.delete(handleId);
  }

  dispose(): void {
    this.off();
    this.takers.clear();
    this.unclaimed = [];
  }
}

export class ExecChannel implements LineChannel {
  private listener: ChannelListener | null = null;
  private held: ExecFrame[] = [];
  private gone = false;
  cwd: string | null;
  seq: number;

  private constructor(
    private readonly router: ExecRouter,
    readonly handleId: string,
    cwd: string | null,
    seq: number,
  ) {
    this.cwd = cwd;
    this.seq = seq;
  }

  static async spawn(router: ExecRouter, id: string): Promise<ExecChannel> {
    const spawned = await router.transport.request<'exec.spawn'>({ type: 'exec.spawn', id, ...launchOf(id, router.transport.manifest) });
    const channel = new ExecChannel(router, spawned.handle_id, spawned.cwd, -1);
    router.claim(spawned.handle_id, (frame) => channel.take(frame));
    debugEvent('process.start', { agent: id, handle: spawned.handle_id });
    return channel;
  }

  /**
   * Takes up a process that runs already. Lines up to `seen` were handled before and are dropped.
   * `listen` has to be called before [`attach`].
   */
  static of(router: ExecRouter, handleId: string, seen: number): ExecChannel {
    const channel = new ExecChannel(router, handleId, null, seen);
    router.claim(handleId, (frame) => channel.take(frame));
    return channel;
  }

  /** Has the bridge send what it has kept. Also after the connection to the bridge was lost. */
  async attach(): Promise<{ truncated: boolean }> {
    const attached = await this.router.transport.request<'exec.attach'>({ type: 'exec.attach', handle_id: this.handleId });
    debugEvent('process.attach', { handle: this.handleId });
    this.cwd = attached.cwd;
    return { truncated: attached.truncated };
  }

  listen(to: ChannelListener): void {
    this.listener = to;
    const held = this.held;
    this.held = [];
    for (const frame of held) this.take(frame);
  }

  private take(frame: ExecFrame): void {
    if (this.gone) return;
    if (!this.listener) {
      this.held.push(frame);
      return;
    }
    if (frame.type === 'exec.stdout') {
      // A replayed line that was handled before.
      if (frame.seq <= this.seq) return;
      this.seq = frame.seq;
      this.listener.line(frame.line);
    } else if (frame.type === 'exec.stderr') {
      this.listener.stderr(frame.text);
    } else {
      this.gone = true;
      this.router.release(this.handleId);
      const why = frame.signal !== undefined ? `signal ${frame.signal}` : `exit code ${frame.code ?? 'unknown'}`;
      debugEvent('process.exit', { handle: this.handleId, why });
      this.listener.exited(why);
    }
  }

  write(line: string): boolean {
    return !this.gone && this.router.transport.send({ type: 'exec.write', handle_id: this.handleId, line });
  }

  close(): void {
    if (this.gone) return;
    this.router.transport.send({ type: 'exec.close', handle_id: this.handleId });
    debugEvent('process.stop', { handle: this.handleId, why: 'the page closed it' });
    this.detach();
  }

  detach(): void {
    this.gone = true;
    this.router.release(this.handleId);
  }
}

// --- Endpoints.

/** The messages in a body or a socket message: lines, or the `data:` lines of an event stream. */
const linesOf = (text: string): string[] =>
  text
    .split('\n')
    .map((l) => (l.startsWith('data:') ? l.slice(5) : l).trim())
    .filter((l) => l.startsWith('{') || l.startsWith('['));

export const toBase64 = (text: string): string => {
  let binary = '';
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
};

export const fromBase64 = (data: string): string => new TextDecoder().decode(Uint8Array.from(atob(data), (c) => c.charCodeAt(0)));

/** A `ws` endpoint: one message of the socket holds one or more lines. */
export async function openSocketChannel(transport: MinimalTransport, id: string): Promise<LineChannel> {
  const stream: MinimalStream = await transport.openStream({ id });
  let seq = -1;
  return {
    handleId: null,
    cwd: null,
    get seq() {
      return seq;
    },
    write(line) {
      stream.send(line);
      return true;
    },
    close: () => stream.close(),
    detach: () => stream.close(),
    listen(to) {
      stream.onmessage = (data) => {
        const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
        for (const line of linesOf(text)) {
          seq += 1;
          to.line(line);
        }
      };
      stream.onclose = (code) => to.exited(`the connection closed (${code})`);
    },
  };
}

/**
 * An `http` endpoint: each message is posted by itself, and whatever messages the answer holds (one
 * object, lines, or an event stream that has ended) are taken as received.
 */
export function openHttpChannel(transport: MinimalTransport, id: string): LineChannel {
  let listener: ChannelListener | null = null;
  let closed = false;
  let seq = -1;
  const post = async (line: string): Promise<void> => {
    const answer = await transport.request<'http.request'>({
      type: 'http.request',
      id,
      method: 'POST',
      headers: [
        { name: 'content-type', value: 'application/json' },
        { name: 'accept', value: 'application/json, application/x-ndjson, text/event-stream' },
      ],
      body_b64: toBase64(line),
      timeout_ms: HTTP_TIMEOUT_MS,
    });
    if (closed) return;
    if (!answer.ok || (answer.status ?? 0) >= 400) {
      listener?.exited(answer.error ?? `HTTP ${answer.status}`);
      return;
    }
    for (const received of answer.body_b64 ? linesOf(fromBase64(answer.body_b64)) : []) {
      seq += 1;
      listener?.line(received);
    }
  };
  return {
    handleId: null,
    cwd: null,
    get seq() {
      return seq;
    },
    write(line) {
      if (closed) return false;
      post(line).catch((e: unknown) => {
        if (!closed) listener?.exited(e instanceof Error ? e.message : String(e));
      });
      return true;
    },
    close() {
      closed = true;
    },
    detach() {
      closed = true;
    },
    listen(to) {
      listener = to;
    },
  };
}

// --- JSON-RPC.

export type RpcId = string | number;

/** Why a request of ours got no result. */
export class RpcFailure extends Error {
  constructor(
    readonly kind: 'agent' | 'closed' | 'timeout',
    message: string,
    readonly code = 0,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'RpcFailure';
  }
}

/** What the agent sends without being asked, in the order in which it sent it. */
export interface Incoming {
  notification(method: string, params: Json): void;
  request(id: RpcId, method: string, params: Json): void;
  stderr(text: string): void;
  closed(why: string): void;
  /** Sees every message, `to` the agent or from it. */
  tap?: (to: boolean, line: string) => void;
}

export interface RequestOptions {
  timeoutMs?: number;
  /** Run with the result before anything that the agent sent after it is read. */
  onResult?: (result: Json) => void;
}

interface Pending {
  resolve: (result: Json) => void;
  reject: (why: RpcFailure) => void;
  onResult: ((result: Json) => void) | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
}

const closedFailure = (): RpcFailure => new RpcFailure('closed', 'the connection closed');

export class AcpConnection {
  private readonly pending = new Map<RpcId, Pending>();
  private over = false;

  constructor(
    private readonly channel: LineChannel,
    private readonly incoming: Incoming,
    /** The number of the next request; kept over a reload, so that no answer is taken for another. */
    public nextId = 1,
  ) {
    channel.listen({
      line: (line) => {
        incoming.tap?.(false, line);
        this.read(line);
      },
      stderr: (text) => incoming.stderr(text),
      exited: (why) => {
        this.fail();
        incoming.closed(why);
      },
    });
  }

  request(method: string, params: Json, options: RequestOptions = {}): { id: number; result: Promise<Json> } {
    const id = this.nextId++;
    const result = this.expect(id, options);
    if (!this.send({ jsonrpc: '2.0', id, method, params })) this.settle(id, closedFailure());
    return { id, result };
  }

  /** The answer to a request, also to one that an earlier page sent. */
  expect(id: RpcId, options: RequestOptions = {}): Promise<Json> {
    return new Promise<Json>((resolve, reject) => {
      if (this.over) {
        reject(closedFailure());
        return;
      }
      const timer =
        options.timeoutMs === undefined
          ? undefined
          : setTimeout(() => this.settle(id, new RpcFailure('timeout', 'no answer in time')), options.timeoutMs);
      this.pending.set(id, { resolve, reject, onResult: options.onResult, timer });
    });
  }

  notify(method: string, params: Json): boolean {
    return this.send({ jsonrpc: '2.0', method, params });
  }

  respond(id: RpcId, result: Json): boolean {
    return this.send({ jsonrpc: '2.0', id, result });
  }

  refuse(id: RpcId, code: number, message: string): boolean {
    return this.send({ jsonrpc: '2.0', id, error: { code, message } });
  }

  /** Ends the agent. */
  close(): void {
    this.channel.close();
    this.fail();
  }

  /** Leaves the agent running. What waits for an answer is dropped without a word. */
  detach(): void {
    this.over = true;
    for (const p of this.pending.values()) clearTimeout(p.timer);
    this.pending.clear();
    this.channel.detach();
  }

  private send(message: Json): boolean {
    if (this.over) return false;
    const line = JSON.stringify(message);
    this.incoming.tap?.(true, line);
    return this.channel.write(line);
  }

  private fail(): void {
    for (const id of [...this.pending.keys()]) this.settle(id, closedFailure());
    this.over = true;
  }

  private settle(id: RpcId, outcome: Json | RpcFailure): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    clearTimeout(p.timer);
    if (outcome instanceof RpcFailure) {
      p.reject(outcome);
    } else {
      p.onResult?.(outcome);
      p.resolve(outcome);
    }
  }

  private read(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      // Not of the protocol: programs print things.
      return;
    }
    for (const one of Array.isArray(message) ? message : [message]) this.take(one);
  }

  private take(message: unknown): void {
    if (this.over || !isObject(message)) return;
    const { id, method } = message;
    const hasId = typeof id === 'string' || typeof id === 'number';
    const params = isObject(message.params) ? message.params : {};
    if (typeof method === 'string') {
      if (hasId) this.incoming.request(id, method, params);
      else this.incoming.notification(method, params);
      return;
    }
    if (!hasId) return;
    const error = message.error;
    if (isObject(error)) {
      const code = typeof error.code === 'number' ? error.code : 0;
      const said = typeof error.message === 'string' ? error.message : '';
      this.settle(id, new RpcFailure('agent', said, code, error.data));
    } else {
      this.settle(id, isObject(message.result) ? message.result : {});
    }
  }
}
