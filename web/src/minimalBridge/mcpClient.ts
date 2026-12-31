/**
 * Lightweight Streamable HTTP MCP client over `http.request` (works identically through primary and
 * federated Minimal Bridges). Used by `offerCatalog.ts` to list and invoke opted-in HTTP MCP offers.
 */
import { line } from '../persona/types.ts';
import type { ToolOffer } from '../world/linkFrames.ts';
import type { MinimalTransport } from './contracts.ts';
import { fromBase64, toBase64 } from './speech/bytes.ts';

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_TOOLS = 64;
const MAX_RESULT_CHARS = 64 * 1024;
const TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function parseJsonRpc(bodyText: string, contentType: string): Record<string, unknown> | null {
  const trimmed = bodyText.trim();
  if (!trimmed) return null;
  if (contentType.includes('text/event-stream') || trimmed.startsWith('event:') || trimmed.startsWith('data:')) {
    const messages = trimmed.split(/\r?\n\r?\n/);
    for (const chunk of messages) {
      const dataLines = chunk
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trimStart());
      if (dataLines.length === 0) continue;
      try {
        const parsed: unknown = JSON.parse(dataLines.join('\n'));
        if (isObject(parsed) && ('result' in parsed || 'error' in parsed)) return parsed;
      } catch {
        // Ignore non-JSON SSE keepalive/comment frames.
      }
    }
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export interface HttpMcpClient {
  listTools(endpointId: string): Promise<ToolOffer[]>;
  callTool(endpointId: string, tool: string, args: Record<string, unknown>): Promise<string>;
  /** One session for several calls. */
  connect(endpointId: string): Promise<(tool: string, args: Record<string, unknown>) => Promise<string>>;
}

export function createHttpMcpClient(transport: Pick<MinimalTransport, 'request'>, timeoutMs = REQUEST_TIMEOUT_MS): HttpMcpClient {
  let serial = 0;

  const post = async (
    endpointId: string,
    payload: Record<string, unknown>,
    sessionId?: string,
  ): Promise<{ json: Record<string, unknown> | null; sessionId?: string }> => {
    const headers = [
      { name: 'content-type', value: 'application/json' },
      { name: 'accept', value: 'application/json, text/event-stream' },
      ...(sessionId ? [{ name: 'mcp-session-id', value: sessionId }] : []),
    ];
    const response = await transport.request<'http.request'>({
      type: 'http.request',
      id: endpointId,
      method: 'POST',
      headers,
      body_b64: toBase64(encoder.encode(JSON.stringify(payload))),
      timeout_ms: timeoutMs,
    });
    if (!response.ok) throw new Error(response.error ?? 'could not reach MCP endpoint');
    const status = response.status ?? 0;
    if (status < 200 || status >= 300) throw new Error(`MCP endpoint answered ${status}`);
    const respHeaders = response.headers ?? [];
    const nextSession = respHeaders.find((h) => h.name.toLowerCase() === 'mcp-session-id')?.value;
    const contentType = respHeaders.find((h) => h.name.toLowerCase() === 'content-type')?.value.toLowerCase() ?? '';
    const bodyText = response.body_b64 ? decoder.decode(fromBase64(response.body_b64)) : '';
    const json = parseJsonRpc(bodyText, contentType);
    return { json, ...(nextSession ? { sessionId: nextSession } : {}) };
  };

  const rpc = async (endpointId: string, method: string, params: Record<string, unknown>, sessionId?: string) => {
    const id = ++serial;
    const reply = await post(endpointId, { jsonrpc: '2.0', id, method, params }, sessionId);
    if (!reply.json) throw new Error(`MCP ${method} returned no JSON-RPC response`);
    if (isObject(reply.json['error'])) {
      const msg = typeof reply.json['error']['message'] === 'string' ? reply.json['error']['message'] : 'MCP error';
      throw new Error(line(msg, 200));
    }
    return { result: reply.json['result'], sessionId: reply.sessionId ?? sessionId };
  };

  const openSession = async (endpointId: string): Promise<string | undefined> => {
    const { sessionId } = await rpc(endpointId, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'vr-lobby-persona', version: '1' },
    });
    try {
      await post(endpointId, { jsonrpc: '2.0', method: 'notifications/initialized' }, sessionId);
    } catch {
      // Some stateless HTTP MCP servers ignore or return 404/405 for notifications.
    }
    return sessionId;
  };

  const connect: HttpMcpClient['connect'] = async (endpointId) => {
    const sessionId = await openSession(endpointId);
    return async (tool, args) => {
      if (!TOOL_NAME_RE.test(tool)) throw new Error('invalid tool name');
      const { result } = await rpc(endpointId, 'tools/call', { name: tool, arguments: args }, sessionId);
      if (!isObject(result)) return '';
      const content = Array.isArray(result['content']) ? result['content'] : [];
      const parts = content
        .filter((c): c is Record<string, unknown> => isObject(c) && c['type'] === 'text' && typeof c['text'] === 'string')
        .map((c) => String(c['text']));
      const text = parts.join('\n').slice(0, MAX_RESULT_CHARS);
      if (result['isError'] === true) throw new Error(line(text || 'tool call failed', 400));
      return text;
    };
  };

  return {
    connect,

    async listTools(endpointId) {
      const sessionId = await openSession(endpointId);
      const { result } = await rpc(endpointId, 'tools/list', {}, sessionId);
      const rawTools = isObject(result) && Array.isArray(result['tools']) ? result['tools'] : [];
      const tools: ToolOffer[] = [];
      for (const raw of rawTools) {
        if (tools.length >= MAX_TOOLS) break;
        if (!isObject(raw) || typeof raw['name'] !== 'string' || !TOOL_NAME_RE.test(raw['name'])) continue;
        tools.push({
          name: raw['name'],
          description: typeof raw['description'] === 'string' ? line(raw['description'], 1000) : '',
          input_schema: isObject(raw['inputSchema']) ? raw['inputSchema'] : isObject(raw['input_schema']) ? raw['input_schema'] : { type: 'object' },
        });
      }
      return tools;
    },

    async callTool(endpointId, tool, args) {
      if (!TOOL_NAME_RE.test(tool)) throw new Error('invalid tool name');
      const call = await connect(endpointId);
      return call(tool, args);
    },
  };
}
