import { createServer } from 'node:http';
import { mkdirSync, rmSync, watch } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { isLoopbackHost, tokenMatches } from '../security.js';
import { splitCommandLine } from './argv.js';
import { loadCatalog } from './catalog.js';
import { detectIsolation } from './isolation.js';
import { MCP_SERVER_NAME, QUERY_ENV } from './mcpStdio.js';
import { rewriteAgentToClient, rewriteClientToAgent } from './pathMap.js';
import { applySyncTree, diffSyncTree, scanSyncTree } from './syncTree.js';
import { cleanLine } from './text.js';
import { createStdioTransport } from './transport.js';

/**
 * Repo-native `acp-relay` server: exposes one or more local stdio ACP agents over a single
 * authenticated WebSocket (`/acp`) plus discovery (`GET /info`), with zero SSH required.
 *
 * In `mode=bridge` (used by `lobby-bridge`'s `relay` transport), each WebSocket multiplexes:
 *   - `acp`:       ACP JSON-RPC frames (with workspace path rewriting)
 *   - `mcp_*`:     HTTP + SSE proxy from an ephemeral loopback port on this machine back over the WS
 *                  to `lobby-bridge`'s `/mcp` (works for BOTH HTTP-MCP agents like OpenCode/Antigravity
 *                  and stdio-MCP-only agents like Pi via `bin/lobby-bridge-mcp-stdio.js`!)
 *   - `sync_*`:    workspace sync (`AGENTS.md`, `recipes/**`, `ui/**`) with on-demand `sync_flush`
 *
 * In `mode=raw`, the WebSocket carries bare NDJSON-as-text ACP messages for generic ACP WS clients.
 *
 * @typedef {object} RelayAgentProfile
 * @property {string} id
 * @property {string} label
 * @property {string} command
 * @property {Record<string, string>} [env]
 * @property {string} [askMode]
 * @property {string[]} [autoModes]
 * @property {string} [workspace]
 * @property {string} [installHint]
 * @property {import('./isolation.js').IsolationKind} [isolate]
 */

const LOCAL_SHIM = fileURLToPath(new URL('../../bin/lobby-bridge-mcp-stdio.js', import.meta.url));
const MAX_WS_BYTES = 16 * 1024 * 1024;
const MAX_MCP_REQ_BYTES = 8 * 1024 * 1024;
const PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const PING_MS = 15_000;

/** @param {unknown} raw @param {number} index @param {import('./catalog.js').CatalogAgent[]} catalog @returns {RelayAgentProfile} */
export function normalizeRelayAgent(raw, index = 0, catalog = loadCatalog()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`agents[${index}] must be an object.`);
  const a = /** @type {Record<string, unknown>} */ (raw);
  if (typeof a.id !== 'string' || !PROFILE_ID_RE.test(a.id)) throw new Error(`agents[${index}].id must match ${PROFILE_ID_RE}.`);
  const id = a.id;
  const catalogKey = (typeof a.catalog === 'string' ? a.catalog : id).toLowerCase();
  const catalogEntry = catalog.find((c) => c.name === catalogKey);
  const command = typeof a.command === 'string' && a.command.trim() ? a.command.trim() : catalogEntry?.launchCommand;
  if (!command) throw new Error(`agents.${a.id} requires "command" (or a known catalog id).`);
  const commandArgv = splitCommandLine(command);
  const isolate = catalogEntry?.isolate ?? detectIsolation(commandArgv);
  /** @type {Record<string, string>} */
  const env = { ...(a.allowAutoMode === true ? {} : catalogEntry?.askEnv) };
  if (a.env && typeof a.env === 'object' && !Array.isArray(a.env)) {
    for (const [k, v] of Object.entries(a.env)) {
      if (typeof v !== 'string') throw new Error(`agents.${a.id}.env.${k} must be a string.`);
      env[k] = v;
    }
  }
  const askMode = typeof a.askMode === 'string' && a.askMode.trim() ? a.askMode.trim() : catalogEntry?.askMode;
  const autoModes = Array.isArray(a.autoModes)
    ? a.autoModes.filter((m) => typeof m === 'string' && m.trim()).map((m) => m.trim())
    : catalogEntry?.autoModes;
  const label = cleanLine(a.label, 40) || catalogEntry?.label || a.id;
  const workspace = typeof a.workspace === 'string' && a.workspace.trim() ? resolve(a.workspace.trim()) : undefined;
  return {
    id: a.id,
    label,
    command,
    ...(Object.keys(env).length ? { env } : {}),
    ...(askMode ? { askMode } : {}),
    ...(autoModes?.length ? { autoModes } : {}),
    ...(workspace ? { workspace } : {}),
    ...(catalogEntry?.installHint ? { installHint: catalogEntry.installHint } : {}),
    ...(isolate ? { isolate } : {}),
  };
}

/**
 * Extracts the `?acp=...` query from an MCP server entry sent by `lobby-bridge` (whether HTTP or stdio).
 * @param {any} server
 * @returns {string}
 */
function extractMcpQuery(server) {
  if (!server || typeof server !== 'object') return '';
  if (typeof server.url === 'string') {
    try {
      return new URL(server.url).search.replace(/^\?/, '');
    } catch {
      return '';
    }
  }
  if (Array.isArray(server.env)) {
    const found = server.env.find((/** @type {any} */ e) => e && e.name === QUERY_ENV && typeof e.value === 'string');
    if (found) return found.value;
  }
  return '';
}

/**
 * Starts the `acp-relay` server.
 * @param {object} opts
 * @param {string} opts.host
 * @param {number} opts.port  0 picks a free port.
 * @param {string} [opts.key]  Bearer token; required unless `host` is loopback.
 * @param {string} opts.workspaceDir  Default workspace directory shared by profiles without their own.
 * @param {string} [opts.isolationRoot]  Bridge-owned directory for isolated agent HOME/config/XDG data.
 * @param {RelayAgentProfile[]} opts.agents
 * @param {(line: string) => void} [opts.log]
 */
export async function startAcpRelay({ host, port, key, workspaceDir, isolationRoot, agents, log = () => {} }) {
  if (!key && !isLoopbackHost(host)) {
    throw new Error(`Listening on ${host} lets other machines start agents. Set LOBBY_ACP_KEY or "token" in the relay config.`);
  }
  if (!agents.length) throw new Error('acp-relay needs at least one agent profile.');
  const profiles = new Map(agents.map((a) => [a.id, a]));
  const baseWorkspace = resolve(workspaceDir);
  const agentIsolationRoot = resolve(isolationRoot ?? join(dirname(baseWorkspace), '.vr-lobby-opencode-isolated'));
  mkdirSync(join(baseWorkspace, 'ui', 'widgets'), { recursive: true });

  /** @type {Set<() => Promise<void>>} */
  const activeCleanups = new Set();

  /** @param {string | undefined} authHeader */
  const authorized = (authHeader) => {
    if (!key) return true;
    const token = /^Bearer (.+)$/.exec(authHeader ?? '')?.[1];
    return tokenMatches(token ?? null, key);
  };

  /** @param {import('node:http').ServerResponse} res @param {number} status @param {object} body */
  const json = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(body));
  };

  const server = createServer((req, res) => {
    const [pathname] = (req.url ?? '').split('?', 2);
    if (pathname === '/info' && req.method === 'GET') {
      if (!authorized(req.headers.authorization)) return json(res, 401, { ok: false, error: 'Unauthorized' });
      return json(res, 200, {
        ok: true,
        protocol: 1,
        agents: agents.map((a) => ({
          id: a.id,
          label: a.label,
          ...(a.askMode ? { askMode: a.askMode } : {}),
          ...(a.autoModes ? { autoModes: a.autoModes } : {}),
        })),
      });
    }
    json(res, 404, { ok: false, error: 'Not found' });
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_BYTES, perMessageDeflate: false });

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    /** @param {string} status */
    const reject = (status) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    const [pathname, query] = (req.url ?? '').split('?', 2);
    if (pathname !== '/acp') return reject('404 Not Found');
    if (!authorized(req.headers.authorization)) return reject('401 Unauthorized');
    const params = new URLSearchParams(query);
    const wanted = params.get('agent') || agents[0].id;
    const profile = profiles.get(wanted);
    if (!profile) return reject('404 Not Found');
    const rawMode = params.get('mode') === 'raw';

    wss.handleUpgrade(req, socket, head, (ws) => {
      void handleConnection(ws, profile, rawMode);
    });
  });

  /**
   * @param {import('ws').WebSocket} ws
   * @param {RelayAgentProfile} profile
   * @param {boolean} rawMode
   */
  async function handleConnection(ws, profile, rawMode) {
    const relayCwd = profile.workspace ?? baseWorkspace;
    mkdirSync(join(relayCwd, 'ui', 'widgets'), { recursive: true });
    let bridgeCwd = '';
    let closed = false;
    let alive = true;
    let supportsHttpMcp = false;
    /** @type {Set<string>} */
    const initIds = new Set();
    /** @type {import('./transport.js').AcpTransport | null} */
    let agentTransport = null;
    /** @type {WritableStreamDefaultWriter<any> | null} */
    let agentWriter = null;
    /** @type {Map<string, string>} */
    const knownUi = new Map();
    /** @type {NodeJS.Timeout | undefined} */
    let syncDebounce;
    /** @type {import('node:fs').FSWatcher[]} */
    const watchers = [];

    // Per-connection loopback HTTP server proxying agent `/mcp` calls back across the WS.
    let mcpSeq = 0;
    /** @type {Map<number, import('node:http').ServerResponse>} */
    const mcpResponses = new Map();
    const mcpProxy = createServer((req, res) => {
      const id = ++mcpSeq;
      /** @type {Buffer[]} */
      const chunks = [];
      let total = 0;
      req.on('data', (/** @type {Buffer} */ chunk) => {
        total += chunk.length;
        if (total > MAX_MCP_REQ_BYTES) {
          res.writeHead(413, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'body too large' }));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('error', () => {
        mcpResponses.delete(id);
        sendFrame({ ch: 'mcp_abort', id });
      });
      req.on('end', () => {
        if (closed || res.writableEnded) return;
        mcpResponses.set(id, res);
        res.on('close', () => {
          if (mcpResponses.delete(id)) sendFrame({ ch: 'mcp_abort', id });
        });
        /** @type {Record<string, string>} */
        const headers = {};
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === 'string') headers[k] = v;
        }
        sendFrame({
          ch: 'mcp_req',
          id,
          method: req.method ?? 'POST',
          path: req.url ?? '/mcp',
          headers,
          body: chunks.length ? Buffer.concat(chunks).toString('base64') : undefined,
        });
      });
    });

    await new Promise((r) => mcpProxy.listen(0, '127.0.0.1', () => r(undefined)));
    const mcpPort = /** @type {import('node:net').AddressInfo} */ (mcpProxy.address()).port;

    /** @param {Record<string, unknown>} frame */
    const sendFrame = (frame) => {
      if (ws.readyState === 1) ws.send(JSON.stringify(frame));
    };

    const pingTimer = setInterval(() => {
      if (!alive) {
        ws.terminate();
        return;
      }
      alive = false;
      try {
        ws.ping();
      } catch {
        ws.terminate();
      }
    }, PING_MS);
    pingTimer.unref();
    ws.on('pong', () => {
      alive = true;
    });

    const sendUiDiff = (/** @type {number | undefined} */ replyId) => {
      if (rawMode || closed) return;
      const { files, deleted, current } = diffSyncTree(relayCwd, knownUi, { uiOnly: true });
      knownUi.clear();
      for (const [rel, info] of current) knownUi.set(rel, info.hash);
      if (replyId !== undefined || files.length > 0 || deleted.length > 0) {
        sendFrame({ ch: 'sync_files', ...(replyId !== undefined ? { id: replyId } : {}), files, deleted });
      }
    };

    const watchUi = () => {
      if (rawMode || closed) return;
      for (const w of watchers.splice(0)) w.close();
      for (const dir of [join(relayCwd, 'ui'), join(relayCwd, 'ui', 'widgets')]) {
        try {
          const w = watch(dir, { persistent: false }, () => {
            clearTimeout(syncDebounce);
            syncDebounce = setTimeout(() => sendUiDiff(undefined), 150);
            syncDebounce.unref();
          });
          w.on('error', () => {});
          watchers.push(w);
        } catch {
          // Directory may not exist yet.
        }
      }
    };

    /** @type {Promise<void> | null} */
    let cleaning = null;
    const cleanup = () => (cleaning ??= (async () => {
      if (closed) return;
      closed = true;
      clearInterval(pingTimer);
      clearTimeout(syncDebounce);
      for (const w of watchers.splice(0)) w.close();
      for (const res of mcpResponses.values()) {
        try {
          if (!res.headersSent) res.writeHead(502);
          res.end();
        } catch {
          // Already ended.
        }
      }
      mcpResponses.clear();
      await new Promise((r) => mcpProxy.close(() => r(undefined)));
      mcpProxy.closeAllConnections?.();
      try {
        await agentWriter?.close();
      } catch {
        // Already closed.
      }
      if (agentTransport) await agentTransport.close();
      try {
        if (ws.readyState === 1 || ws.readyState === 0) ws.close();
      } catch {
        // Gone.
      }
      activeCleanups.delete(cleanup);
      log(`acp-relay: closed ${profile.id}`);
    })());
    activeCleanups.add(cleanup);

    /** @param {any} msg */
    const rewriteMcpServers = (msg) => {
      if (rawMode || !msg || typeof msg !== 'object') return;
      if (msg.method !== 'session/new' && msg.method !== 'session/load') return;
      const list = msg.params?.mcpServers;
      if (!Array.isArray(list)) return;
      msg.params.mcpServers = list.map((s) => {
        if (!s || typeof s !== 'object' || s.name !== MCP_SERVER_NAME) return s;
        const query = extractMcpQuery(s);
        const base = `http://127.0.0.1:${mcpPort}/mcp`;
        if (supportsHttpMcp) {
          return { type: 'http', name: MCP_SERVER_NAME, url: query ? `${base}?${query}` : base, headers: [] };
        }
        return {
          name: MCP_SERVER_NAME,
          command: process.execPath,
          args: [LOCAL_SHIM, '--mcp-stdio', '--url', base],
          env: query ? [{ name: QUERY_ENV, value: query }] : [],
        };
      });
    };

    const startAgent = async () => {
      log(`acp-relay: starting ${profile.id} (${rawMode ? 'raw' : 'bridge'})`);
      try {
        agentTransport = await createStdioTransport({
          command: profile.command,
          cwd: relayCwd,
          env: profile.env,
          ...(profile.isolate ? { isolate: profile.isolate, isolationRoot: agentIsolationRoot } : {}),
          installHint: profile.installHint,
          name: profile.label,
          log,
          onUnexpectedExit: () => {
            if (!closed) {
              if (!rawMode) sendFrame({ ch: 'error', code: 'exited', message: `${profile.label} exited: ${agentTransport?.lastError() ?? ''}` });
              void cleanup();
            }
          },
        });
      } catch (err) {
        const msg = cleanLine(err instanceof Error ? err.message : String(err), 300);
        if (!rawMode) sendFrame({ ch: 'error', code: 'spawn_failed', message: msg });
        ws.close(1011, msg.slice(0, 120));
        await cleanup();
        return;
      }

      agentWriter = agentTransport.writable.getWriter();
      if (!rawMode) sendFrame({ ch: 'ready', relayCwd, agent: { id: profile.id, label: profile.label } });

      // Pump agent stdout → WebSocket.
      const reader = agentTransport.readable.getReader();
      void (async () => {
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done || closed) break;
            if (value && typeof value === 'object') {
              const m = /** @type {Record<string, any>} */ (value);
              if (m.id !== undefined && initIds.delete(String(m.id)) && m.result && typeof m.result === 'object') {
                supportsHttpMcp = m.result.agentCapabilities?.mcpCapabilities?.http === true;
              }
              if (rawMode) {
                if (ws.readyState === 1) ws.send(JSON.stringify(m));
              } else {
                if (bridgeCwd) rewriteAgentToClient(m, relayCwd, bridgeCwd);
                sendFrame({ ch: 'acp', msg: m });
              }
            }
          }
        } catch (err) {
          if (!closed) log(`acp-relay: reader error for ${profile.id}: ${err instanceof Error ? err.message : String(err)}`);
        } finally {
          if (!closed) await cleanup();
        }
      })();
    };

    /** @type {Promise<void>} */
    let writeChain = Promise.resolve();
    /** @param {any} acpMsg */
    const forwardToAgent = (acpMsg) => {
      writeChain = writeChain.then(async () => {
        if (closed || !agentWriter || !acpMsg || typeof acpMsg !== 'object') return;
        if (acpMsg.method === 'initialize' && acpMsg.id !== undefined) initIds.add(String(acpMsg.id));
        if (!rawMode && bridgeCwd) rewriteClientToAgent(acpMsg, bridgeCwd, relayCwd);
        rewriteMcpServers(acpMsg);
        await agentWriter.write(acpMsg);
      }).catch((err) => {
        if (!closed) log(`acp-relay: write error for ${profile.id}: ${err instanceof Error ? err.message : String(err)}`);
      });
    };

    ws.on('message', (data) => {
      if (closed) return;
      let frame;
      try {
        frame = JSON.parse(typeof data === 'string' ? data : data.toString('utf8'));
      } catch {
        return;
      }
      if (!frame || typeof frame !== 'object') return;
      if (rawMode) {
        forwardToAgent(frame);
        return;
      }
      switch (frame.ch) {
        case 'hello': {
          if (typeof frame.bridgeCwd === 'string') bridgeCwd = frame.bridgeCwd;
          if (!agentTransport) void startAgent();
          break;
        }
        case 'acp':
          forwardToAgent(frame.msg);
          break;
        case 'sync_push': {
          if (frame.resetUi === true) {
            try {
              rmSync(join(relayCwd, 'ui'), { recursive: true, force: true });
              mkdirSync(join(relayCwd, 'ui', 'widgets'), { recursive: true });
            } catch {
              // Ignore.
            }
            knownUi.clear();
          }
          applySyncTree(relayCwd, { files: frame.files, deleted: frame.deleted, readOnlySeeds: true, knownHashes: knownUi });
          // Refresh knownUi hashes for `ui/` only so seed files are never echoed back.
          const current = scanSyncTree(relayCwd, { uiOnly: true });
          knownUi.clear();
          for (const [rel, info] of current) knownUi.set(rel, info.hash);
          watchUi();
          break;
        }
        case 'sync_flush': {
          clearTimeout(syncDebounce);
          sendUiDiff(typeof frame.id === 'number' ? frame.id : 0);
          break;
        }
        case 'mcp_head': {
          const res = mcpResponses.get(frame.id);
          if (!res || res.headersSent) return;
          const headers = /** @type {Record<string, string | string[]>} */ ({});
          if (frame.headers && typeof frame.headers === 'object') {
            for (const [k, v] of Object.entries(frame.headers)) {
              if (typeof v === 'string' || Array.isArray(v)) headers[k] = v;
            }
          }
          res.writeHead(typeof frame.status === 'number' ? frame.status : 502, headers);
          res.flushHeaders?.();
          break;
        }
        case 'mcp_chunk': {
          const res = mcpResponses.get(frame.id);
          if (!res || res.writableEnded || typeof frame.data !== 'string') return;
          res.write(Buffer.from(frame.data, 'base64'));
          break;
        }
        case 'mcp_end': {
          const res = mcpResponses.get(frame.id);
          if (!res) return;
          mcpResponses.delete(frame.id);
          if (!res.headersSent) res.writeHead(502);
          if (!res.writableEnded) res.end();
          break;
        }
        default:
          break;
      }
    });

    ws.once('close', () => void cleanup());
    ws.once('error', () => void cleanup());

    if (rawMode) await startAgent();
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve(undefined);
    });
  });
  const listeningPort = /** @type {import('node:net').AddressInfo} */ (server.address()).port;

  return {
    port: listeningPort,
    async close() {
      for (const cleanup of [...activeCleanups]) await cleanup();
      for (const client of wss.clients) client.terminate();
      server.closeAllConnections?.();
      await new Promise((r) => server.close(() => r(undefined)));
    },
  };
}
