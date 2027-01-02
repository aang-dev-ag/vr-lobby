/**
 * The MCP server agents connect to. The bridge only forwards what reaches its `/mcp`, so the protocol
 * (JSON-RPC 2.0, the MCP methods) is spoken here, one session per `(bridge, session_id)`. The tools
 * themselves come from `McpToolProvider`s.
 */
import type {
  McpBridgeFrame,
  McpIngressHost,
  McpSession,
  McpToolDefinition,
  McpToolProvider,
  PageFrameOf,
} from '../../../minimalBridge/contracts.ts';
import { currentCall } from './oldNames.ts';
import { isObject } from '../../../shared/json.ts';

/** Those with sessions, newest first. */
export const MCP_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;
/** How often a call that asks for progress is told that it still runs, so that it is not timed out. */
export const PROGRESS_MS = 10_000;

const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

export type McpOutFrame = PageFrameOf<'mcp.response' | 'mcp.notify_client'>;

/** What becomes of the sessions, for who keeps track of the agents. */
export interface McpLifecycle {
  /** It said what it is. */
  initialized(session: McpSession, client: string | undefined): void;
  /** A request of it began (`1`) or ended (`-1`). */
  activity(session: McpSession, delta: 1 | -1): void;
  closed(session: McpSession): void;
  /**
   * Its bridge is not reached any more. The session may go on there: it is the same one when the bridge names it
   * again, and nobody in the room until then.
   */
  away?(session: McpSession): void;
}

export interface McpIngressOptions {
  /** To the bridge of that id. */
  send(bridge: string, frame: McpOutFrame): void;
  lifecycle?: McpLifecycle;
  instructions?: (session: McpSession) => string;
  /** Whether a session may see and call a tool, such as a persona with its own list. Absent: all. */
  allows?: (session: McpSession, tool: string) => boolean;
  /** Asked before every call: why it is not carried out, or null. */
  refuses?: (session: McpSession, tool: string) => Promise<string | null>;
  serverVersion?: string;
}

type RpcId = string | number;

interface RunningCall {
  controller: AbortController;
  session: string;
  rpcId: RpcId;
}

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

const keyOf = (bridge: string, id: string | number): string => `${bridge}\u0000${id}`;
const isRpcId = (id: unknown): id is RpcId => typeof id === 'string' || typeof id === 'number';

export function createMcpIngressHost(options: McpIngressOptions): McpIngressHost {
  const sessions = new Map<string, McpSession>();
  const providers: McpToolProvider[] = [];
  const running = new Map<string, RunningCall>();
  /**
   * The sessions that know this page's tools: they said `initialize` here, or were told to list the tools again.
   * An agent's session outlives the page, and it read the list once, from the page that was there then.
   */
  const current = new WeakSet<McpSession>();
  let disposed = false;

  const sessionOf = (bridge: string, id: string, tag?: string): McpSession => {
    const key = keyOf(bridge, id);
    let session = sessions.get(key);
    if (!session) {
      session = { id, bridge, ...(tag !== undefined ? { tag } : {}) };
      sessions.set(key, session);
    }
    return session;
  };

  const abortWhere = (which: (call: RunningCall, key: string) => boolean): void => {
    for (const [key, call] of running) {
      if (!which(call, key)) continue;
      running.delete(key);
      call.controller.abort();
    }
  };

  const close = (key: string): void => {
    const session = sessions.get(key);
    if (!session) return;
    sessions.delete(key);
    abortWhere((call) => call.session === key);
    options.lifecycle?.closed(session);
  };

  /** Every tool the session is offered, and who carries it out. The first of a name stands. */
  const toolsOf = (session: McpSession): Map<string, { tool: McpToolDefinition; provider: McpToolProvider }> => {
    const out = new Map<string, { tool: McpToolDefinition; provider: McpToolProvider }>();
    for (const provider of providers) {
      for (const tool of provider.tools(session)) {
        if (out.has(tool.name) || options.allows?.(session, tool.name) === false) continue;
        out.set(tool.name, { tool, provider });
      }
    }
    return out;
  };

  const initialize = (session: McpSession, params: Record<string, unknown>): unknown => {
    current.add(session);
    const client = isObject(params.clientInfo) && typeof params.clientInfo.name === 'string' ? params.clientInfo.name : undefined;
    options.lifecycle?.initialized(session, client);
    const asked = params.protocolVersion;
    const instructions = options.instructions?.(session);
    return {
      protocolVersion: MCP_PROTOCOL_VERSIONS.find((v) => v === asked) ?? MCP_PROTOCOL_VERSIONS[0],
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name: 'vr-lobby', version: options.serverVersion ?? '1' },
      ...(instructions ? { instructions } : {}),
    };
  };

  const callTool = async (session: McpSession, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown> => {
    const { name: called, arguments: given = {} } = params;
    if (typeof called !== 'string') throw new RpcError(INVALID_PARAMS, 'params.name must be the name of a tool');
    if (!isObject(given)) throw new RpcError(INVALID_PARAMS, 'params.arguments must be an object');
    const { name, args } = currentCall(called, given);
    const found = toolsOf(session).get(name);
    if (!found) throw new RpcError(INVALID_PARAMS, `unknown tool "${called}"`);
    const refused = await options.refuses?.(session, name);
    if (refused) return { content: [{ type: 'text', text: refused }], isError: true };
    // Given up while it was asked: the answer goes nowhere (`request`).
    if (signal.aborted) return {};
    const token = isObject(params._meta) ? params._meta.progressToken : undefined;
    let tick = 0;
    const progress = isRpcId(token)
      ? setInterval(() => {
          const payload = {
            jsonrpc: '2.0',
            method: 'notifications/progress',
            params: { progressToken: token, progress: ++tick, message: 'still waiting' },
          };
          options.send(session.bridge, { type: 'mcp.notify_client', session_id: session.id, payload });
        }, PROGRESS_MS)
      : undefined;
    signal.addEventListener('abort', () => clearInterval(progress), { once: true });
    try {
      return await found.provider.call(session, name, args, signal);
    } finally {
      clearInterval(progress);
    }
  };

  const handle = (session: McpSession, method: string, params: Record<string, unknown>, signal: AbortSignal): unknown => {
    switch (method) {
      case 'initialize':
        return initialize(session, params);
      case 'ping':
        return {};
      case 'tools/list':
        return { tools: [...toolsOf(session).values()].map((t) => t.tool) };
      case 'tools/call':
        return callTool(session, params, signal);
      default:
        throw new RpcError(METHOD_NOT_FOUND, `unknown method "${method}"`);
    }
  };

  const notified = (session: McpSession, payload: unknown): void => {
    if (!isObject(payload) || payload.method !== 'notifications/cancelled' || !isObject(payload.params)) return;
    const { requestId } = payload.params;
    const key = keyOf(session.bridge, session.id);
    abortWhere((call) => call.session === key && call.rpcId === requestId);
  };

  const request = async (session: McpSession, callId: number, payload: unknown): Promise<void> => {
    const { bridge } = session;
    const answer = (body: Record<string, unknown>): void =>
      options.send(bridge, { type: 'mcp.response', call_id: callId, payload: { jsonrpc: '2.0', ...body } });
    if (!isObject(payload) || payload.jsonrpc !== '2.0' || typeof payload.method !== 'string' || !isRpcId(payload.id)) {
      answer({ id: null, error: { code: INVALID_REQUEST, message: 'not a JSON-RPC 2.0 request' } });
      return;
    }
    const { id, method } = payload;
    // A session from a page before this one, whose build may have had other tools: it is told once to list them
    // again. That goes over the stream the client keeps open, if it keeps one; who keeps none hears nothing.
    if (method !== 'initialize' && !current.has(session)) {
      current.add(session);
      options.send(bridge, { type: 'mcp.notify_client', session_id: session.id, payload: { jsonrpc: '2.0', method: 'notifications/tools/list_changed' } });
    }
    const params = isObject(payload.params) ? payload.params : {};
    const key = keyOf(bridge, callId);
    running.get(key)?.controller.abort();
    const controller = new AbortController();
    const call: RunningCall = { controller, session: keyOf(bridge, session.id), rpcId: id };
    running.set(key, call);
    options.lifecycle?.activity(session, 1);
    let body: Record<string, unknown>;
    try {
      body = { id, result: await handle(session, method, params, controller.signal) };
    } catch (error) {
      const code = error instanceof RpcError ? error.code : INTERNAL_ERROR;
      body = { id, error: { code, message: error instanceof Error ? error.message : String(error) } };
    }
    if (running.get(key) === call) running.delete(key);
    // Who cancelled a call, or has gone, waits for no answer.
    if (sessions.get(call.session) === session) options.lifecycle?.activity(session, -1);
    if (!controller.signal.aborted) answer(body);
  };

  return {
    get sessions() {
      return [...sessions.values()];
    },
    frame(bridge: string, frame: McpBridgeFrame) {
      if (disposed) return;
      switch (frame.type) {
        // The bridge names a session before its first frame to this page, and again after the connection to it was
        // lost: one that is known goes on as who it was. Its ids are random, so it is never another's.
        case 'mcp.session_open': {
          const key = keyOf(bridge, frame.session_id);
          abortWhere((call) => call.session === key);
          const session = sessionOf(bridge, frame.session_id, frame.tag);
          if (frame.tag !== undefined) session.tag = frame.tag;
          return;
        }
        // A session this page has not seen opened is from a bridge of before that; it is taken up.
        case 'mcp.request':
          void request(sessionOf(bridge, frame.session_id), frame.call_id, frame.payload);
          return;
        case 'mcp.notify':
          notified(sessionOf(bridge, frame.session_id), frame.payload);
          return;
        case 'mcp.session_close':
          close(keyOf(bridge, frame.session_id));
          return;
        case 'mcp.cancel':
          abortWhere((_, key) => key === keyOf(bridge, frame.call_id));
          return;
      }
    },
    addTools(provider) {
      providers.push(provider);
      return () => {
        const at = providers.indexOf(provider);
        if (at >= 0) providers.splice(at, 1);
      };
    },
    drop(bridge) {
      for (const [key, session] of sessions) {
        if (session.bridge !== bridge) continue;
        sessions.delete(key);
        abortWhere((call) => call.session === key);
        // With no way to say so, it has ended for whoever keeps track.
        if (options.lifecycle?.away) options.lifecycle.away(session);
        else options.lifecycle?.closed(session);
      }
    },
    // The page is left; the sessions go on in the bridge, for the page that is loaded next. Nothing has ended.
    dispose() {
      abortWhere(() => true);
      sessions.clear();
      disposed = true;
    },
  };
}
