#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { startBridge } from '../src/bridge.js';
import { DEFAULT_PORT, MCP_PATH, pairingFragment } from '../src/protocol.js';
import { DEFAULT_PAGES, defaultConfigDir, loadToken, parsePage } from '../src/security.js';

const HELP = `Lets an AI agent on this computer build things in your VR lobby.

  node bin/lobby-bridge.js [options]

  --port <n>          Port on 127.0.0.1 (default ${DEFAULT_PORT})
  --origin <address>  Lobby page that may connect; repeat for several. Replaces the defaults,
                      which are the local dev and preview servers.
  --stdio             Speak MCP on stdin/stdout, for agents that start the bridge themselves
  --pair              Print the pairing link and exit
  --new-token         Make a new pairing token; pages paired before have to be paired again
  --config-dir <dir>  Where the token is kept (default ${defaultConfigDir()})
  --help
`;

// Standard output belongs to MCP in --stdio mode, so everything for people goes to stderr.
/** @param {string} line */
const log = (line) => void process.stderr.write(`${line}\n`);

async function main() {
  const { values } = parseArgs({
    options: {
      port: { type: 'string' },
      origin: { type: 'string', multiple: true },
      stdio: { type: 'boolean', default: false },
      pair: { type: 'boolean', default: false },
      'new-token': { type: 'boolean', default: false },
      'config-dir': { type: 'string' },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help) return log(HELP);

  const port = values.port === undefined ? DEFAULT_PORT : Number(values.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`--port needs a number from 1 to 65535, got "${values.port}"`);
  const pages = (values.origin ?? DEFAULT_PAGES).map(parsePage);
  const token = loadToken(values['config-dir'] ?? defaultConfigDir(), values['new-token']);

  const pairing = () => {
    log(`Pairing token: ${token}`);
    log('Open the lobby with this link to pair it (it contains the token, so do not share it):');
    for (const { page } of values.origin ? pages : pages.slice(0, 1)) log(`  ${page}${pairingFragment(port, token)}`);
  };
  if (values.pair) return pairing();

  const bridge = await startBridge({ port, origins: pages.map((p) => p.origin), token, log }).catch((err) => {
    if (err.code !== 'EADDRINUSE') throw err;
    throw new Error(
      `Port ${port} is taken, probably by a bridge that is already running. Agents can share that one at ` +
        `http://127.0.0.1:${port}${MCP_PATH}, or choose another with --port.`,
    );
  });
  log(`Lobby bridge for agents: http://127.0.0.1:${port}${MCP_PATH}`);
  pairing();

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void bridge.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  if (values.stdio) {
    // The agent that started us is gone when its end of the pipe closes.
    process.stdin.on('end', stop);
    process.stdin.on('close', stop);
    await bridge.connectAgent(new StdioServerTransport());
  }
}

main().catch((err) => {
  log(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
