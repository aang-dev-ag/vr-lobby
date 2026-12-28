#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadCatalog } from '../src/acp/catalog.js';
import { normalizeRelayAgent, startAcpRelay } from '../src/acp/relay.js';
import { defaultConfigDir } from '../src/security.js';

const HELP = `Exposes local stdio ACP agents over a single authenticated WebSocket for lobby-bridge.

  LOBBY_ACP_KEY=<secret> node bin/acp-relay.js --config <acp-relay.json>

  --config <file>     JSON config: { host, port, token?, workspaceDir?, agents: [...] }
  --host <address>    Bind address (default 127.0.0.1; non-loopback requires a token)
  --port <n>          Listen port (default 47820)
  --workspace <dir>   Default workspace root for agents (default: <config-dir>/relay-agent)
  --agent <id=cmd>    Add an agent profile (repeatable), e.g. --agent opencode="opencode acp"
  --help

Config file example:
  {
    "host": "127.0.0.1",
    "port": 47820,
    "token": "<32+ random chars>",
    "workspaceDir": "/path/to/relay-workspace",
    "agents": [
      { "id": "opencode", "label": "OpenCode", "command": "opencode acp" },
      { "id": "pi", "label": "Pi", "command": "npx -y pi-acp" }
    ]
  }
`;

/** @param {string} line */
const log = (line) => void process.stderr.write(`${new Date().toISOString()} ${line}\n`);

async function main() {
  const { values } = parseArgs({
    options: {
      config: { type: 'string' },
      host: { type: 'string' },
      port: { type: 'string' },
      workspace: { type: 'string' },
      agent: { type: 'string', multiple: true },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help) {
    process.stderr.write(HELP);
    return;
  }

  /** @type {Record<string, any>} */
  let fileCfg = {};
  if (values.config) {
    fileCfg = JSON.parse(readFileSync(resolve(values.config), 'utf8'));
    if (!fileCfg || typeof fileCfg !== 'object' || Array.isArray(fileCfg)) {
      throw new Error('Relay config must be a JSON object.');
    }
  }

  const host = values.host ?? (typeof fileCfg.host === 'string' ? fileCfg.host : '127.0.0.1');
  const port = values.port !== undefined ? Number(values.port) : (typeof fileCfg.port === 'number' ? fileCfg.port : 47820);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid --port: ${port}`);

  const workspaceDir = resolve(
    values.workspace
      ?? (typeof fileCfg.workspaceDir === 'string' ? fileCfg.workspaceDir : join(defaultConfigDir(), 'relay-agent')),
  );
  const key = process.env.LOBBY_ACP_KEY || (typeof fileCfg.token === 'string' && fileCfg.token ? fileCfg.token : undefined);

  const catalog = loadCatalog();
  /** @type {import('../src/acp/relay.js').RelayAgentProfile[]} */
  const agents = [];
  if (Array.isArray(fileCfg.agents)) {
    fileCfg.agents.forEach((raw, i) => agents.push(normalizeRelayAgent(raw, i, catalog)));
  }
  if (values.agent) {
    values.agent.forEach((spec, i) => {
      const eq = spec.indexOf('=');
      if (eq === -1) agents.push(normalizeRelayAgent({ id: spec.trim() }, agents.length + i, catalog));
      else agents.push(normalizeRelayAgent({ id: spec.slice(0, eq).trim(), command: spec.slice(eq + 1).trim() }, agents.length + i, catalog));
    });
  }
  if (!agents.length) {
    throw new Error('No agents configured. Pass --config <file> with "agents" or repeat --agent <id=command>.');
  }

  const relay = await startAcpRelay({
    host, port, key, workspaceDir, isolationRoot: join(defaultConfigDir(), 'opencode-isolated'), agents, log,
  });
  log(`ACP relay listening on ws://${host}:${relay.port}/acp (agents: ${agents.map((a) => a.id).join(', ')})`);

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void relay.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((err) => {
  log(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
