import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

/**
 * How a hosted agent reaches the bridge's own tools.
 *
 * Every ACP agent can start an MCP server as a program that speaks on stdin and stdout; only some
 * can connect to one over HTTP. For the others the bridge is started a second time as a go-between:
 * it passes every message on, in both directions, between its stdin/stdout and the running
 * bridge's `/mcp`. It holds no tools and no state of its own.
 *
 * @typedef {import('@modelcontextprotocol/sdk/types.js').JSONRPCMessage} JSONRPCMessage
 */

export const MCP_SERVER_NAME = 'vr-lobby';
/** The variable with the query of the bridge's address. It holds what tells the hosted agent from any other, and a
 * command line can be read by every user of the computer. */
export const QUERY_ENV = 'LOBBY_MCP_QUERY';

/**
 * Runs until either side closes. Nothing is written to stdout but MCP.
 * @param {object} opts
 * @param {string} opts.url  The bridge's Streamable HTTP endpoint: `http://127.0.0.1:<port>/mcp`.
 * @param {Record<string, string>} [opts.headers]
 * @param {import('node:stream').Readable} [opts.stdin]
 * @param {import('node:stream').Writable} [opts.stdout]
 * @param {(line: string) => void} [opts.log]  Goes to stderr by default.
 * @returns {Promise<void>}
 */
export async function runMcpStdioProxy({ url, headers, stdin = process.stdin, stdout = process.stdout, log = (line) => void process.stderr.write(`${line}\n`) }) {
  const address = new URL(url);
  /** For messages: without the query, which is nobody's business. */
  const place = `${address.origin}${address.pathname}`;
  const upstream = new StreamableHTTPClientTransport(address, headers ? { requestInit: { headers } } : undefined);
  const local = new StdioServerTransport(stdin, stdout);
  /** The id of the `initialize` request on its way, to learn the protocol version from its answer. @type {unknown} */
  let initializeId;
  let finished = false;
  /** @type {() => void} */
  let done = () => {};
  const whenDone = new Promise((resolve) => {
    done = () => resolve(undefined);
  });

  const finish = async () => {
    if (finished) return;
    finished = true;
    stdin.off('end', finish);
    stdin.off('close', finish);
    // Tells the bridge that this agent has left, rather than letting it find out after minutes.
    if (upstream.sessionId) await upstream.terminateSession().catch(() => {});
    await upstream.close().catch(() => {});
    await local.close().catch(() => {});
    done();
  };

  /** @param {JSONRPCMessage} message */
  local.onmessage = (message) => {
    if ('method' in message && message.method === 'initialize' && 'id' in message) initializeId = message.id;
    upstream.send(message).catch((err) => {
      const why = err instanceof Error ? err.message : String(err);
      log(`lobby-bridge: the bridge at ${place} could not be reached: ${why}`);
      // A request must not be left hanging: its caller is told.
      if ('method' in message && 'id' in message && !finished) {
        void local.send({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: `The lobby bridge could not be reached: ${why.slice(0, 200)}` } });
      }
    });
  };
  /** @param {JSONRPCMessage} message */
  upstream.onmessage = (message) => {
    if (initializeId !== undefined && 'id' in message && message.id === initializeId && 'result' in message) {
      initializeId = undefined;
      const version = /** @type {{ protocolVersion?: unknown }} */ (message.result).protocolVersion;
      // The HTTP transport names the version in a header from here on, as a client of its own would.
      if (typeof version === 'string') upstream.setProtocolVersion(version);
    }
    if (!finished) void local.send(message);
  };
  upstream.onerror = (err) => log(`lobby-bridge: ${err.message}`);
  local.onerror = (err) => log(`lobby-bridge: ${err.message}`);
  upstream.onclose = () => void finish();
  local.onclose = () => void finish();
  stdin.once('end', finish);
  stdin.once('close', finish);
  stdout.on('error', () => void finish()); // The agent is gone.

  await upstream.start();
  await local.start();
  await whenDone;
}

/**
 * What to give `createAcpHost` as `mcpServers`: the bridge's tools, over HTTP for an agent that can,
 * through the go-between for one that cannot. When `publicUrl` is set (for generic remote ACP servers),
 * HTTP is used with an optional `Authorization: Bearer <bearer>` header.
 * @param {object} opts
 * @param {number} opts.port  The running bridge's.
 * @param {string} opts.bridgeBin  Absolute path of the script that understands `--mcp-stdio --url <address>`.
 * @param {string} [opts.query]  Appended to the address after `?`, without the `?`. The go-between gets it in its environment.
 * @param {string} [opts.publicUrl]  Externally reachable MCP URL for generic remote `ws`/`http` agents.
 * @param {string} [opts.bearer]  Optional Bearer token for `publicUrl`.
 * @returns {(capabilities: import('@agentclientprotocol/sdk').AgentCapabilities) => import('@agentclientprotocol/sdk').McpServer[]}
 */
export function mcpServersFor({ port, bridgeBin, query, publicUrl, bearer }) {
  const url = publicUrl || `http://127.0.0.1:${port}/mcp`;
  const httpHeaders = bearer ? [{ name: 'Authorization', value: `Bearer ${bearer}` }] : [];
  return (capabilities) =>
    publicUrl || capabilities?.mcpCapabilities?.http
      ? [{ type: 'http', name: MCP_SERVER_NAME, url: query ? `${url}${url.includes('?') ? '&' : '?'}${query}` : url, headers: httpHeaders }]
      : [{ name: MCP_SERVER_NAME, command: process.execPath, args: [bridgeBin, '--mcp-stdio', '--url', url], env: query ? [{ name: QUERY_ENV, value: query }] : [] }];
}
