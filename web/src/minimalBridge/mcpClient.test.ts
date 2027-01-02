import { describe, expect, it } from 'vitest';
import { createHttpMcpClient } from './mcpClient.ts';
import { toBase64 } from '../shared/bytes.ts';

const enc = (obj: unknown): string => toBase64(new TextEncoder().encode(JSON.stringify(obj)));

describe('createHttpMcpClient', () => {
  it('lists tools over JSON and SSE responses while preserving mcp-session-id', async () => {
    const seenHeaders: Array<Array<{ name: string; value: string }>> = [];
    const client = createHttpMcpClient({
      async request(frame) {
        const req = frame as { headers?: Array<{ name: string; value: string }>; body_b64?: string };
        seenHeaders.push(req.headers ?? []);
        const body = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(req.body_b64 ?? ''), (c) => c.charCodeAt(0)))) as { method: string; id?: number };
        if (body.method === 'initialize') {
          return {
            type: 'http.response',
            req_id: 1,
            ok: true,
            status: 200,
            headers: [{ name: 'mcp-session-id', value: 'sess-1' }, { name: 'content-type', value: 'application/json' }],
            body_b64: enc({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }),
          } as never;
        }
        if (body.method === 'notifications/initialized') {
          return { type: 'http.response', req_id: 2, ok: true, status: 202, headers: [], body_b64: '' } as never;
        }
        if (body.method === 'tools/list') {
          const sse = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'turn_on', description: 'Turn on', inputSchema: { type: 'object' } }] } })}\n\n`;
          return {
            type: 'http.response',
            req_id: 3,
            ok: true,
            status: 200,
            headers: [{ name: 'content-type', value: 'text/event-stream' }],
            body_b64: toBase64(new TextEncoder().encode(sse)),
          } as never;
        }
        return {
          type: 'http.response',
          req_id: 4,
          ok: true,
          status: 200,
          headers: [{ name: 'content-type', value: 'application/json' }],
          body_b64: enc({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'done' }] } }),
        } as never;
      },
    });

    const tools = await client.listTools('home');
    expect(tools).toEqual([{ name: 'turn_on', description: 'Turn on', input_schema: { type: 'object' } }]);
    expect(seenHeaders[2]?.some((h) => h.name === 'mcp-session-id' && h.value === 'sess-1')).toBe(true);
    expect(await client.callTool('home', 'turn_on', { entity: 'lamp' })).toBe('done');
  });
});
