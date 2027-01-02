/** An in-memory `MinimalStorage`, and a server put together on it with a page that records its ops. */
import type { McpBridgeFrame, McpToolResult, MinimalStorage, MinimalStores } from '../../../minimalBridge/contracts.ts';
import { createRoomMcp, type RoomMcpOptions } from './roomMcp.ts';
import type { McpOutFrame } from './server.ts';

export function memoryStorage(): MinimalStorage {
  const stores = new Map<keyof MinimalStores, Map<string, unknown>>();
  const of = (name: keyof MinimalStores): Map<string, unknown> => {
    let store = stores.get(name);
    if (!store) stores.set(name, (store = new Map()));
    return store;
  };
  return {
    get: async <K extends keyof MinimalStores>(store: K, key: string) => of(store).get(key) as MinimalStores[K] | undefined,
    put: async (store, key, value) => void of(store).set(key, value),
    delete: async (store, key) => void of(store).delete(key),
    list: async <K extends keyof MinimalStores>(store: K) =>
      [...of(store)].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, value]) => value as MinimalStores[K]),
    close: () => undefined,
  };
}

interface Payload {
  id?: unknown;
  result?: any;
  error?: { code: number; message: string };
}

export async function setup(options: Partial<RoomMcpOptions> = {}) {
  const sent: Array<{ bridge: string; frame: McpOutFrame }> = [];
  const ops: Array<{ op: string; args: Record<string, unknown> }> = [];
  const replies: Record<string, unknown> = {};
  /** The calls of `agent_body`, which goes before every other op: kept apart from what the tools did. */
  const gated: Array<Record<string, unknown>> = [];
  const storage = options.storage ?? memoryStorage();
  const room = await createRoomMcp({
    storage,
    send: (bridge, frame) => sent.push({ bridge, frame }),
    page: {
      run: async (op, args) => {
        if (op === 'agent_body') gated.push(args);
        else ops.push({ op, args });
        const reply = replies[op];
        if (reply instanceof Error) throw reply;
        return reply ?? {};
      },
    },
    ...options,
  });
  let calls = 0;
  const frame = (f: McpBridgeFrame, bridge = ''): void => room.host.frame(bridge, f);
  /** Sends a request and gives its `call_id`. */
  const send = (method: string, params: unknown = {}, session = 's1', bridge = ''): number => {
    const call_id = ++calls;
    frame({ type: 'mcp.request', session_id: session, call_id, payload: { jsonrpc: '2.0', id: call_id, method, params } }, bridge);
    return call_id;
  };
  const answered = (callId: number): Payload | undefined => {
    for (const { frame: out } of sent) {
      if (out.type === 'mcp.response' && out.call_id === callId) return out.payload as Payload;
    }
    return undefined;
  };
  const settle = async (callId: number): Promise<Payload> => {
    for (let i = 0; i < 200; i++) {
      const found = answered(callId);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    throw new Error(`call ${callId} was not answered`);
  };
  const rpc = (method: string, params?: unknown, session?: string, bridge?: string): Promise<Payload> =>
    settle(send(method, params, session, bridge));
  const call = async (name: string, args: Record<string, unknown> = {}, session = 's1'): Promise<McpToolResult> => {
    const payload = await rpc('tools/call', { name, arguments: args }, session);
    if (!payload.result) throw new Error(payload.error?.message);
    return payload.result as McpToolResult;
  };
  /** Lets everything that can run, run. */
  const tick = async (): Promise<void> => {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return { ...room, storage, sent, ops, gated, replies, frame, send, answered, settle, rpc, call, tick };
}

/** The first text block of a result. */
export const textOf = (result: McpToolResult): string => {
  const block = result.content.find((c) => c.type === 'text');
  return block?.type === 'text' ? block.text : '';
};
export const jsonOf = (result: McpToolResult): any => JSON.parse(textOf(result));
