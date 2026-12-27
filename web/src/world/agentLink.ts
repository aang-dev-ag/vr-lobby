import type { QuatTuple, Vec3Tuple } from '../protocol/packets';
import {
  WorldError,
  type EntityPatch,
  type EntitySpec,
  type PhysicsConfig,
  type WorldChange,
  type WorldEntity,
  type WorldEvent,
  type WorldStore,
} from './types';
import type { RuleSetInfo, RulesHost, RulesLoadArgs } from './rules/types';

/**
 * The page's end of the lobby bridge (tools/lobby-bridge), the local program through which the
 * player's own AI agent acts in the room. It carries out the agent's ops on the `WorldStore` and
 * passes on what the player says and what happens in the world.
 *
 * Nothing contacts localhost until `connect` is called: from an HTTPS page that makes Chrome ask
 * for local network access, which only a player who turned the agent on should see.
 */

// --- Protocol. The source of truth is tools/lobby-bridge/src/protocol.js; change both together.

export const DEFAULT_BRIDGE_URL = 'ws://127.0.0.1:47810/page';
/** Close codes: the bridge says why, where a refused handshake would tell the page nothing. */
export const CLOSE_BAD_TOKEN = 4401;
export const CLOSE_REPLACED = 4409;
export const MAX_REQUEST_CHARS = 4000;
export const MAX_SAY_CHARS = 500;

export interface PageOps {
  spawn: { args: { spec: unknown }; result: { entity: WorldEntity } };
  update: { args: { id: string; patch: unknown }; result: { entity: WorldEntity } };
  remove: { args: { id: string }; result: { removed: string } };
  /** `removed`: how many entities there were. */
  clear: { args: Record<string, never>; result: { removed: number } };
  get: { args: Record<string, never>; result: RoomView };
  set_physics: { args: { physics: unknown }; result: { physics: PhysicsConfig } };
  say: { args: { text: string }; result: Record<string, never> };
  // Rule sets (world/rules/).
  /** Answers once a script runs, or has failed to. */
  rules_load: { args: { name: string; rules?: unknown; script?: string; vars?: unknown }; result: RuleSetInfo };
  rules_unload: { args: { name: string }; result: { unloaded: string } };
  rules_list: { args: Record<string, never>; result: { sets: RuleSetInfo[]; friend: string[] } };
}

export interface RoomView {
  local_peer_id: number;
  entities: WorldEntity[];
  physics: PhysicsConfig;
  engines: string[];
  players: unknown;
}

/** Bridge → page. `agents` is always the first frame after connecting. */
export type BridgeMessage =
  | { id: number; op: keyof PageOps; args: Record<string, unknown> }
  | { event: 'agents'; count: number };

/** `code`: a `WorldError` code, `unknown_op` or `internal`. */
export interface OpError {
  code: string;
  message: string;
}

export interface PlayerRequest {
  text: string;
  peer_id: number;
  /** `Date.now()`. */
  at_ms: number;
  /** Id of the entity the player was pointing at. */
  pointing_at?: string;
  head?: { pos: Vec3Tuple; rot: QuatTuple };
}

/** `source`: an agent's tool call, this player (or their simulation), or the friend's side. */
export type WorldNotice = { source: 'agent' | 'local' | 'friend' } & (
  | { kind: 'spawn'; entity: WorldEntity }
  | { kind: 'remove'; id: string }
  | { kind: 'reset' }
  | { kind: 'physics'; physics: PhysicsConfig }
  | { kind: 'event'; event: WorldEvent }
);

/** Page → bridge. */
export type PageMessage =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: OpError }
  | { event: 'request'; request: PlayerRequest }
  | { event: 'world'; change: WorldNotice };

// --- Client.

/**
 * `connecting`: first attempt, or the connection just dropped. `unreachable`: no answer, still
 * retrying (the bridge is not running, does not allow this page's origin, or the browser blocked
 * it; a page cannot tell these apart). `unauthorized`: wrong token, not retrying.
 */
export type AgentLinkState = 'off' | 'connecting' | 'connected' | 'unauthorized' | 'unreachable';

/** The part of `WebSocket` the link uses. */
export interface AgentSocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  onmessage: ((ev: MessageEvent) => void) | null;
  onclose: ((ev: CloseEvent) => void) | null;
  send(data: string): void;
  close(): void;
}

export interface AgentLinkOptions {
  store: WorldStore;
  /** Head and hand poses of both players, for the agent's `world_get`. */
  getPlayers: () => unknown;
  /** Names of the physics engines this page can run. */
  listEngines: () => string[];
  /** The agent has something to tell the player (≤ MAX_SAY_CHARS). Show it as text, never as HTML. */
  onSay: (text: string) => void;
  onStatus: (state: AgentLinkState, agents: number) => void;
  /** Rule sets; without it the page does not know their ops. */
  rules?: Pick<RulesHost, 'load' | 'unload' | 'list' | 'friendSets'>;
  /** For tests. */
  WebSocket?: new (url: string) => AgentSocket;
}

export interface RequestContext {
  pointing_at?: string;
  head?: { pos: Vec3Tuple; rot: QuatTuple };
}

export interface AgentLink {
  readonly state: AgentLinkState;
  /** Agent sessions connected to the bridge; 0 unless `connected`. */
  readonly agents: number;
  connect(url: string, token: string): void;
  disconnect(): void;
  /**
   * Sends what the player typed or said. While the connection is being made it waits here. False
   * when there is nothing to send, or the link is off or refused.
   */
  sendRequest(text: string, context?: RequestContext): boolean;
  dispose(): void;
}

const OPEN = 1;
const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 30_000;
const MAX_WAITING_REQUESTS = 10;
/** World notices are dropped while this much is unsent; replies and requests never are. */
const MAX_BUFFERED_BYTES = 1024 * 1024;

type OpResult = PageOps[keyof PageOps]['result'];

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export function createAgentLink(opts: AgentLinkOptions): AgentLink {
  const { store } = opts;
  const Socket = opts.WebSocket ?? (WebSocket as unknown as new (url: string) => AgentSocket);

  let ws: AgentSocket | null = null;
  let target = '';
  let wanted = false;
  let disposed = false;
  let state: AgentLinkState = 'off';
  let agents = 0;
  let retryMs = RETRY_MIN_MS;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** An op is being carried out: store changes made now are the agent's. */
  let inOp = false;
  let waiting: PlayerRequest[] = [];

  const setStatus = (next: AgentLinkState, count = 0): void => {
    if (next === state && count === agents) return;
    state = next;
    agents = count;
    opts.onStatus(state, agents);
  };

  const send = (msg: PageMessage): void => {
    if (ws?.readyState === OPEN) ws.send(JSON.stringify(msg));
  };

  /** The rule set ops; undefined for any other. */
  const runRulesOp = (op: unknown, args: Record<string, unknown>): OpResult | Promise<OpResult> | undefined => {
    const { rules } = opts;
    if (!rules) return undefined;
    if (op === 'rules_load') return rules.load(args as RulesLoadArgs);
    if (op === 'rules_list') return { sets: rules.list(), friend: rules.friendSets() };
    if (op !== 'rules_unload') return undefined;
    const name = String(args.name);
    if (!rules.unload(name)) throw new WorldError('not_found', `there is no rule set "${name}"; rules_list names them`);
    return { unloaded: name };
  };

  const runOp = (op: unknown, args: Record<string, unknown>): OpResult | Promise<OpResult> => {
    const ruled = runRulesOp(op, args);
    if (ruled) return ruled;
    switch (op) {
      case 'spawn':
        if (!isObject(args.spec)) throw new WorldError('invalid', 'spec must be an object');
        return { entity: store.spawn(args.spec as EntitySpec) };
      case 'update':
        if (!isObject(args.patch)) throw new WorldError('invalid', 'patch must be an object');
        return { entity: store.update(String(args.id), args.patch as EntityPatch) };
      case 'remove': {
        const id = String(args.id);
        if (!store.remove(id)) throw new WorldError('not_found', `there is no entity "${id}"`);
        return { removed: id };
      }
      case 'clear': {
        const removed = store.size;
        store.clear();
        return { removed };
      }
      case 'get':
        return {
          local_peer_id: store.localPeerId,
          entities: [...store.entities()],
          physics: store.physics,
          engines: opts.listEngines(),
          players: opts.getPlayers(),
        };
      case 'set_physics':
        if (!isObject(args.physics)) throw new WorldError('invalid', 'physics must be an object');
        store.setPhysics(args.physics as unknown as PhysicsConfig);
        return { physics: store.physics };
      case 'say': {
        const text = typeof args.text === 'string' ? args.text.trim() : '';
        if (!text || text.length > MAX_SAY_CHARS) {
          throw new WorldError('invalid', `text must be 1 to ${MAX_SAY_CHARS} characters`);
        }
        opts.onSay(text);
        return {};
      }
      default:
        throw Object.assign(new Error(`this lobby page does not know "${String(op)}"; it may need a reload`), {
          code: 'unknown_op',
        });
    }
  };

  const answer = (id: number, op: unknown, args: Record<string, unknown>): void => {
    const refuse = (err: unknown): PageMessage => {
      const known = err instanceof WorldError || (err as { code?: unknown } | null)?.code === 'unknown_op';
      return {
        id,
        ok: false,
        error: {
          code: known ? (err as unknown as OpError).code : 'internal',
          message: err instanceof Error ? err.message : String(err),
        },
      };
    };
    inOp = true;
    let reply: PageMessage;
    try {
      const result = runOp(op, args);
      if (result instanceof Promise) {
        // Changes made after this are not counted as the agent's own.
        result.then((late) => send({ id, ok: true, result: late }), (err) => send(refuse(err)));
        return;
      }
      reply = { id, ok: true, result };
    } catch (err) {
      reply = refuse(err);
    } finally {
      inOp = false;
    }
    send(reply);
  };

  const receive = (data: unknown): void => {
    if (typeof data !== 'string') return;
    let msg: unknown;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    if (!isObject(msg)) return;
    if (msg.event === 'agents' && typeof msg.count === 'number') {
      retryMs = RETRY_MIN_MS;
      setStatus('connected', msg.count);
      const requests = waiting;
      waiting = [];
      for (const request of requests) send({ event: 'request', request });
    } else if (typeof msg.id === 'number') {
      answer(msg.id, msg.op, isObject(msg.args) ? msg.args : {});
    }
  };

  /** Ends the current socket and any retry, without reporting. */
  const drop = (): void => {
    if (retryTimer !== null) clearTimeout(retryTimer);
    retryTimer = null;
    const old = ws;
    ws = null;
    if (!old) return;
    old.onmessage = null;
    old.onclose = null;
    try {
      old.close();
    } catch {
      // already closed
    }
  };

  const stop = (final: AgentLinkState): void => {
    wanted = false;
    waiting = [];
    drop();
    setStatus(final);
  };

  const open = (): void => {
    let socket: AgentSocket;
    try {
      socket = new Socket(target);
    } catch {
      stop('unreachable'); // not an address a socket can be opened to; retrying would not help
      return;
    }
    ws = socket;
    socket.onmessage = (ev) => {
      if (ws === socket) receive(ev.data);
    };
    socket.onclose = (ev) => {
      if (ws !== socket) return;
      ws = null;
      if (ev.code === CLOSE_BAD_TOKEN) return stop('unauthorized');
      // Another tab, or a newer build of this page, has the bridge now.
      if (ev.code === CLOSE_REPLACED) return stop('off');
      if (!wanted) return;
      setStatus(state === 'connected' ? 'connecting' : 'unreachable');
      // onStatus may have turned the link off or connected it elsewhere.
      if (!wanted || ws !== null || retryTimer !== null) return;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        open();
      }, retryMs);
      retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
    };
  };

  const notice = (change: WorldChange): WorldNotice | null => {
    const source = inOp ? 'agent' : 'remote' in change && change.remote ? 'friend' : 'local';
    switch (change.kind) {
      case 'spawn':
        return { kind: 'spawn', source, entity: change.entity };
      case 'remove':
        return { kind: 'remove', source, id: change.entity.id };
      case 'reset':
        return { kind: 'reset', source };
      case 'physics':
        return { kind: 'physics', source, physics: change.physics };
      case 'event':
        return { kind: 'event', source, event: change.event };
      default:
        return null; // updates and ownership are mostly motion: the agent asks with world_get
    }
  };

  const unsubscribe = store.subscribe((change) => {
    if (state !== 'connected' || !ws || ws.bufferedAmount > MAX_BUFFERED_BYTES) return;
    const msg = notice(change);
    if (msg) send({ event: 'world', change: msg });
  });

  return {
    get state() {
      return state;
    },
    get agents() {
      return agents;
    },

    connect(url, token) {
      if (disposed) return;
      drop();
      wanted = true;
      retryMs = RETRY_MIN_MS;
      try {
        const u = new URL(url.trim() || DEFAULT_BRIDGE_URL);
        u.searchParams.set('token', token.trim());
        target = u.toString();
      } catch {
        stop('unreachable');
        return;
      }
      setStatus('connecting');
      if (wanted && ws === null) open();
    },

    disconnect: () => stop('off'),

    sendRequest(text, context = {}) {
      const trimmed = text.trim().slice(0, MAX_REQUEST_CHARS);
      if (!trimmed || !wanted) return false;
      const request: PlayerRequest = { text: trimmed, peer_id: store.localPeerId, at_ms: Date.now() };
      if (context.pointing_at !== undefined) request.pointing_at = context.pointing_at;
      if (context.head) request.head = context.head;
      if (state === 'connected' && ws?.readyState === OPEN) {
        send({ event: 'request', request });
      } else {
        if (waiting.length >= MAX_WAITING_REQUESTS) return false;
        waiting.push(request);
      }
      return true;
    },

    dispose() {
      disposed = true;
      unsubscribe();
      stop('off');
    },
  };
}

// --- Pairing: the bridge's address and token, from the link it prints.

export interface AgentPairing {
  url: string;
  token: string;
}

export const AGENT_PAIRING_KEY = 'vr-lobby.agent';

type PairingStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/**
 * Splits `ws://127.0.0.1:47810/page?token=…`. Only an address on this computer is accepted: the text
 * can come from a link somebody else made, and whoever runs the bridge controls the room.
 */
function parseBridgeAddress(text: string): AgentPairing | null {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  const token = url.searchParams.get('token')?.trim();
  if (!token || url.protocol !== 'ws:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return null;
  return { url: `ws://${url.host}${url.pathname}`, token };
}

/**
 * Reads the pairing from `location.hash` (`#agent=…`), where the bridge's link puts it: a browser
 * never sends the fragment to the server. Remove it from the address bar afterwards with
 * `stripAgentFragment` and `history.replaceState`, so that it is not shared with a copied link.
 */
export function parseAgentFragment(hash: string): AgentPairing | null {
  const value = new URLSearchParams(hash.replace(/^#/, '')).get('agent');
  return value === null ? null : parseBridgeAddress(value.trim());
}

/** `hash` without its `agent` part, everything else (such as an invite) untouched; '' when nothing is left. */
export function stripAgentFragment(hash: string): string {
  const rest = hash
    .replace(/^#/, '')
    .split('&')
    .filter((part) => part !== '' && !/^agent(=|$)/.test(part))
    .join('&');
  return rest ? `#${rest}` : '';
}

/** What a player may paste into a settings field: the whole link, the bridge address, or just the token. */
export function parseAgentPairing(text: string): AgentPairing | null {
  const trimmed = text.trim();
  if (/^[A-Za-z0-9_-]{32,}$/.test(trimmed)) return { url: DEFAULT_BRIDGE_URL, token: trimmed };
  const hashAt = trimmed.indexOf('#');
  return hashAt >= 0 ? parseAgentFragment(trimmed.slice(hashAt)) : parseBridgeAddress(trimmed);
}

export function loadAgentPairing(storage: PairingStorage): AgentPairing | null {
  try {
    const saved: unknown = JSON.parse(storage.getItem(AGENT_PAIRING_KEY) ?? 'null');
    if (!isObject(saved) || typeof saved.url !== 'string' || typeof saved.token !== 'string' || !saved.token) return null;
    return { url: saved.url, token: saved.token };
  } catch {
    return null; // storage unavailable or not ours
  }
}

/** Keeps the pairing in this browser; null forgets it. */
export function saveAgentPairing(storage: PairingStorage, pairing: AgentPairing | null): void {
  try {
    if (pairing) storage.setItem(AGENT_PAIRING_KEY, JSON.stringify(pairing));
    else storage.removeItem(AGENT_PAIRING_KEY);
  } catch {
    // storage unavailable (private mode): the pairing lasts until the page closes
  }
}
