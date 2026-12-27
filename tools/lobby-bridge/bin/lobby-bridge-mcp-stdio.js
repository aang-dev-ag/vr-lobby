#!/usr/bin/env node
// The go-between of src/acp/mcpStdio.js as a program of its own:
//   node bin/lobby-bridge-mcp-stdio.js [--mcp-stdio] --url http://127.0.0.1:<port>/mcp
// with the query of that address, if any, in the environment variable LOBBY_MCP_QUERY.
// A hosted agent starts it as its MCP server. Standard output belongs to MCP; words for people go to stderr.
import { parseArgs } from 'node:util';
import { QUERY_ENV, runMcpStdioProxy } from '../src/acp/mcpStdio.js';

async function main() {
  const { values } = parseArgs({ options: { 'mcp-stdio': { type: 'boolean', default: false }, url: { type: 'string' } } });
  if (!values.url) throw new Error('Usage: lobby-bridge-mcp-stdio --url http://127.0.0.1:<port>/mcp');
  const url = new URL(values.url);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('--url has to be the address of a bridge on this computer, like http://127.0.0.1:47810/mcp');
  }
  if (process.env[QUERY_ENV]) url.search = process.env[QUERY_ENV];
  await runMcpStdioProxy({ url: url.href });
}

main().then(
  () => process.exit(0),
  (err) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  },
);
