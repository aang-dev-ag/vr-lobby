import { spawn } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { Readable, Writable } from 'node:stream';
import { ndJsonStream } from '@agentclientprotocol/sdk';
import { createHttpStream } from '@agentclientprotocol/sdk/experimental/http-client';
import { createWebSocketStream } from '@agentclientprotocol/sdk/experimental/ws-client';
import WebSocket from 'ws';
import { splitCommandLine } from './argv.js';
import { defaultIsolationRoot, isolatedEnv } from './isolation.js';
import { LaunchError, endTreeOnWindows, planLaunch } from './launch.js';
import { rewriteAgentToClient, rewriteClientToAgent } from './pathMap.js';
import { applySyncTree, diffSyncTree, readSyncEntries, scanSyncTree } from './syncTree.js';
import { cleanLine, clip } from './text.js';

/**
 * Pluggable ACP transports for `createAcpHost`:
 *   - `stdio`: local child process (existing behavior)
 *   - `ws`:    ACP over WebSocket (`@agentclientprotocol/sdk/experimental/ws-client`)
 *   - `http`:  ACP over Streamable HTTP (`@agentclientprotocol/sdk/experimental/http-client`)
 *   - `relay`: single authenticated WebSocket to `acp-relay` (multiplexes ACP, MCP tunnel, and UI sync)
 *
 * @typedef {import('@agentclientprotocol/sdk').AnyMessage} AnyMessage
 * @typedef {import('@agentclientprotocol/sdk').AgentCapabilities} AgentCapabilities
 * @typedef {import('@agentclientprotocol/sdk').McpServer} McpServer
 *
 * @typedef {object} AcpTransport
 * @property {WritableStream<AnyMessage>} writable
 * @property {ReadableStream<AnyMessage>} readable
 * @property {Promise<void>} closed  Resolves once the underlying process or socket is gone.
 * @property {() => string} lastError  Bounded stderr or disconnect detail.
 * @property {() => number | undefined} [pid]
 * @property {() => Promise<void>} [syncFlush]  Pulls latest remote `ui/` edits into local workspace.
 * @property {() => Promise<void>} [syncPush]   Pushes local `ui/` edits (e.g. Undo / fs write) to remote.
 * @property {() => Promise<void>} close
 */

/** Error thrown while opening a transport; carries a `HostError.code`. */
export class TransportError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const STDERR_BYTES = 8 * 1024;
const RELAY_PING_MS = 15_000;
const RELAY_SYNC_TIMEOUT_MS = 10_000;

/** @param {unknown} err @returns {string} */
const errorCode = (err) => (err && typeof err === 'object' && 'code' in err && typeof err.code === 'string' ? err.code : '');

/**
 * Wraps a `Stream` to translate workspace paths between `localCwd` and `remoteCwd`.
 * @param {{ writable: WritableStream<AnyMessage>, readable: ReadableStream<AnyMessage> }} stream
 * @param {string} localCwd @param {string | undefined} remoteCwd
 */
function withPathMapping(stream, localCwd, remoteCwd) {
  if (!remoteCwd || remoteCwd === localCwd) return stream;
  const outbound = new TransformStream({
    /** @param {AnyMessage} msg */
    transform(msg, controller) {
      rewriteClientToAgent(msg, localCwd, remoteCwd);
      controller.enqueue(msg);
    },
  });
  void outbound.readable.pipeTo(stream.writable).catch(() => {});
  const inbound = new TransformStream({
    /** @param {AnyMessage} msg */
    transform(msg, controller) {
      rewriteAgentToClient(msg, remoteCwd, localCwd);
      controller.enqueue(msg);
    },
  });
  return { writable: outbound.writable, readable: stream.readable.pipeThrough(inbound) };
}

/** @param {string | undefined} token @param {Record<string, string> | undefined} headers */
function authHeaders(token, headers) {
  /** @type {Record<string, string>} */
  const out = { ...(headers ?? {}) };
  if (token && !Object.keys(out).some((k) => k.toLowerCase() === 'authorization')) {
    out.Authorization = `Bearer ${token}`;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Local child-process ACP transport over stdin/stdout NDJSON.
 * @param {object} opts
 * @param {string} opts.command
 * @param {string} opts.cwd
 * @param {Record<string, string>} [opts.env]
 * @param {string[]} [opts.stripEnv]
 * @param {import('./isolation.js').IsolationKind} [opts.isolate]  Run with a bridge-owned, user-independent environment.
 * @param {string} [opts.isolationRoot]
 * @param {string} [opts.installHint]
 * @param {number} [opts.killGraceMs]
 * @param {string} [opts.name]
 * @param {(line: string) => void} [opts.log]
 * @param {() => void} [opts.onUnexpectedExit]
 * @returns {Promise<AcpTransport>}
 */
export async function createStdioTransport({
  command, cwd, env: extraEnv, stripEnv = [], isolate, isolationRoot, installHint, killGraceMs = 2000, name = 'Agent', log = () => {}, onUnexpectedExit,
}) {
  const windows = process.platform === 'win32';
  /** @type {string[]} */
  let argv;
  try {
    argv = splitCommandLine(command);
  } catch (err) {
    throw new TransportError('spawn_failed', `The launch command cannot be used: ${err instanceof Error ? err.message : String(err)}`);
  }

  /** @type {Record<string, string | undefined>} */
  let env;
  if (isolate) {
    env = isolatedEnv({
      kind: isolate,
      root: isolationRoot ?? defaultIsolationRoot(cwd),
      baseEnv: process.env,
      extraEnv,
      platform: process.platform,
    });
  } else {
    env = { ...process.env };
    for (const key of Object.keys(env)) if (/^LOBBY_/i.test(key)) delete env[key];
    for (const key of stripEnv) delete env[key];
    Object.assign(env, extraEnv);
  }

  const program = cleanLine(argv[0], 80);
  const missing = () => new TransportError('spawn_failed', `"${program}" was not found on this computer.${installHint ? ` ${installHint}` : ''}`);
  /** @type {import('./launch.js').Launch} */
  let launch;
  try {
    launch = planLaunch(argv, { platform: process.platform, env, cwd });
  } catch (err) {
    if (!(err instanceof LaunchError)) throw err;
    throw err.code === 'not_found' ? missing() : new TransportError('spawn_failed', err.message);
  }

  const proc = spawn(launch.file, launch.args, {
    cwd,
    env,
    shell: false,
    windowsVerbatimArguments: launch.windowsVerbatimArguments ?? false,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    // Its own process group so ending the group ends wrappers like `npx` and their children.
    detached: !windows,
  });

  let hasExited = false;
  let closing = false;
  /** @type {string | undefined} */
  let exitNote;
  let stderrTail = Buffer.alloc(0);
  let groupGone = false;

  const stderrLine = () => {
    const lines = stderrTail.toString('utf8').split('\n').map((l) => cleanLine(l, 200)).filter(Boolean);
    return clip(lines.slice(-3).join(' | '), 240);
  };

  /** @type {Promise<void>} */
  const exited = new Promise((resolve) => {
    const gone = () => {
      if (hasExited) return;
      hasExited = true;
      resolve();
    };
    proc.once('exit', (code, signal) => {
      exitNote = signal ? `signal ${signal}` : `exit code ${code}`;
      gone();
      if (!closing) onUnexpectedExit?.();
    });
    proc.once('error', gone);
  });

  const groupLives = () => {
    if (!hasExited) return true;
    if (groupGone || windows || proc.pid === undefined) return false;
    try {
      process.kill(-proc.pid, 0);
      return true;
    } catch (err) {
      groupGone = errorCode(err) !== 'EPERM';
      return !groupGone;
    }
  };

  /** @param {NodeJS.Signals} signal @param {boolean} [now] */
  const signalChild = (signal, now = false) => {
    if (proc.pid === undefined || !groupLives()) return;
    if (windows) return endTreeOnWindows(proc.pid, () => void (hasExited || proc.kill()), now);
    try {
      process.kill(-proc.pid, signal);
    } catch {
      try {
        if (!hasExited) proc.kill(signal);
      } catch {
        // Already gone.
      }
    }
  };
  const lastResort = () => signalChild('SIGKILL', true);
  process.once('exit', lastResort);
  proc.stdin.on('error', () => {});
  proc.stderr.on('data', (/** @type {Buffer} */ chunk) => {
    stderrTail = Buffer.concat([stderrTail, chunk]);
    if (stderrTail.length > STDERR_BYTES) stderrTail = stderrTail.subarray(stderrTail.length - STDERR_BYTES);
  });

  await new Promise((resolve, reject) => {
    proc.once('spawn', resolve);
    proc.once('error', (err) => {
      process.off('exit', lastResort);
      reject(errorCode(err) === 'ENOENT' ? missing() : new TransportError('spawn_failed', `"${program}" could not be started (${errorCode(err) || 'error'}).`));
    });
  });
  proc.on('error', (err) => log(`ACP host: ${name}: ${err.message}`));

  const wire = ndJsonStream(
    /** @type {WritableStream<Uint8Array>} */ (Writable.toWeb(proc.stdin)),
    /** @type {ReadableStream<Uint8Array>} */ (/** @type {unknown} */ (Readable.toWeb(proc.stdout))),
  );

  /** @param {number} ms */
  const untilGroupGone = async (ms) => {
    const deadline = Date.now() + ms;
    while (groupLives() && Date.now() < deadline) {
      await Promise.race([hasExited ? undefined : exited, new Promise((resolve) => setTimeout(resolve, 20))].filter(Boolean));
    }
  };

  /** @type {Promise<void> | null} */
  let ending = null;
  return {
    writable: wire.writable,
    readable: wire.readable,
    closed: exited,
    pid: () => (!hasExited ? proc.pid : undefined),
    lastError: () => {
      const last = stderrLine();
      return `(${exitNote ?? 'connection closed'}).${last ? ` Its last words: ${last}` : ''}`;
    },
    close() {
      closing = true;
      if (windows && !ending) signalChild('SIGTERM');
      ending ??= (async () => {
        proc.stdin.destroy();
        if (!windows) signalChild('SIGTERM');
        await untilGroupGone(killGraceMs);
        signalChild('SIGKILL');
        await exited;
        await untilGroupGone(500);
        groupGone = true;
        process.off('exit', lastResort);
      })();
      return ending;
    },
  };
}

/**
 * Standard ACP-over-WebSocket transport via `@agentclientprotocol/sdk/experimental/ws-client`.
 * @param {object} opts
 * @param {string} opts.url
 * @param {string} [opts.token]
 * @param {Record<string, string>} [opts.headers]
 * @param {string} opts.cwd
 * @param {string} [opts.remoteCwd]
 * @returns {Promise<AcpTransport>}
 */
export async function createWsTransport({ url, token, headers, cwd, remoteCwd }) {
  const hdrs = authHeaders(token, headers);
  let lastErr = 'WebSocket closed';
  /** @type {WebSocket | null} */
  let socket = null;
  /** @type {() => void} */
  let resolveClosed = () => {};
  const closed = new Promise((r) => {
    resolveClosed = () => r(undefined);
  });

  /** @type {import('@agentclientprotocol/sdk/experimental/ws-client').WebSocketConstructor} */
  const TrackedWs = /** @type {any} */ (class extends WebSocket {
    /** @param {string} target @param {string | string[] | undefined} protos @param {{ headers?: Record<string, string> } | undefined} opts */
    constructor(target, protos, opts) {
      super(target, protos, opts);
      socket = this;
      this.once('error', (err) => {
        lastErr = cleanLine(err.message, 200) || 'WebSocket error';
      });
      this.once('close', (code, reason) => {
        if (reason?.length) lastErr = cleanLine(reason.toString('utf8'), 200);
        else if (code && code !== 1000) lastErr = `WebSocket closed (${code})`;
        resolveClosed();
      });
    }
  });

  const raw = createWebSocketStream(url, { WebSocket: TrackedWs, ...(hdrs ? { headers: hdrs } : {}) });
  const mapped = withPathMapping(raw, cwd, remoteCwd);

  return {
    writable: mapped.writable,
    readable: mapped.readable,
    closed,
    lastError: () => lastErr,
    async close() {
      try {
        socket?.close();
      } catch {
        // Already closed.
      }
      await Promise.race([closed, new Promise((r) => setTimeout(r, 1500))]);
      try {
        socket?.terminate();
      } catch {
        // Gone.
      }
    },
  };
}

/**
 * Standard ACP-over-Streamable-HTTP transport via `@agentclientprotocol/sdk/experimental/http-client`.
 * @param {object} opts
 * @param {string} opts.url
 * @param {string} [opts.token]
 * @param {Record<string, string>} [opts.headers]
 * @param {string} opts.cwd
 * @param {string} [opts.remoteCwd]
 * @returns {Promise<AcpTransport>}
 */
export async function createHttpTransport({ url, token, headers, cwd, remoteCwd }) {
  const hdrs = authHeaders(token, headers);
  const raw = createHttpStream(url, hdrs ? { headers: hdrs } : undefined);
  const mapped = withPathMapping(raw, cwd, remoteCwd);
  let closedDone = false;
  /** @type {() => void} */
  let resolveClosed = () => {};
  const closed = new Promise((r) => {
    resolveClosed = () => {
      if (closedDone) return;
      closedDone = true;
      r(undefined);
    };
  });
  return {
    writable: mapped.writable,
    readable: mapped.readable,
    closed,
    lastError: () => 'HTTP ACP stream closed',
    async close() {
      try {
        await mapped.writable.abort();
      } catch {
        // Already aborted/closed.
      }
      try {
        await mapped.readable.cancel();
      } catch {
        // Already cancelled.
      }
      resolveClosed();
    },
  };
}

/**
 * Multiplexed `vr-lobby-acp-v1` WebSocket transport connecting to `acp-relay`.
 * Carries ACP JSON-RPC, local loopback `/mcp` tunneling (HTTP + SSE), and instant `ui/` sync
 * over a single outbound WebSocket from the bridge to the remote agent host.
 *
 * @param {object} opts
 * @param {string} opts.url
 * @param {string} [opts.token]
 * @param {string} [opts.agent]
 * @param {string} opts.cwd
 * @param {number} opts.bridgePort
 * @param {() => void} [opts.onRemoteUiChanged]
 * @param {(line: string) => void} [opts.log]
 * @returns {Promise<AcpTransport>}
 */
export async function createRelayTransport({ url, token, agent, cwd, bridgePort, onRemoteUiChanged, log = () => {} }) {
  const target = new URL(url);
  target.searchParams.set('mode', 'bridge');
  if (agent) target.searchParams.set('agent', agent);
  const hdrs = authHeaders(token, undefined);

  const ws = new WebSocket(target.toString(), hdrs ? { headers: hdrs } : undefined);
  let closing = false;
  let lastErr = 'relay connection closed';
  let alive = true;
  /** @type {string | undefined} */
  let remoteCwd;
  /** @type {Map<string, string>} */
  const knownUi = new Map();
  let syncSeq = 0;
  /** @type {Map<number, { resolve: (v: any) => void, reject: (e: Error) => void, timer: NodeJS.Timeout }>} */
  const pendingSync = new Map();
  /** @type {Map<number, import('node:http').ClientRequest>} */
  const mcpReqs = new Map();

  /** @param {Record<string, unknown>} frame */
  const sendFrame = (frame) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame));
  };

  /** @type {() => void} */
  let resolveClosed = () => {};
  const closed = new Promise((r) => {
    resolveClosed = () => r(undefined);
  });

  /** @type {ReadableStreamDefaultController<AnyMessage> | null} */
  let readCtrl = null;
  const readable = new ReadableStream({
    start(ctrl) {
      readCtrl = ctrl;
    },
    cancel() {
      readCtrl = null;
    },
  });

  const writable = new WritableStream({
    write(msg) {
      if (ws.readyState !== WebSocket.OPEN) throw new Error('relay connection is closed');
      const copy = structuredClone(msg);
      if (remoteCwd) rewriteClientToAgent(copy, cwd, remoteCwd);
      sendFrame({ ch: 'acp', msg: copy });
    },
    close() {
      if (!closing) ws.close();
    },
    abort() {
      if (!closing) ws.terminate();
    },
  });

  const pingTimer = setInterval(() => {
    if (!alive) {
      lastErr = 'relay did not answer keepalive ping';
      ws.terminate();
      return;
    }
    alive = false;
    try {
      ws.ping();
    } catch {
      ws.terminate();
    }
  }, RELAY_PING_MS);
  pingTimer.unref();
  ws.on('pong', () => {
    alive = true;
  });

  /** Forward one tunneled HTTP `/mcp` request from relay → local `127.0.0.1:${bridgePort}`. @param {any} frame */
  const handleMcpReq = (frame) => {
    const id = frame.id;
    const method = typeof frame.method === 'string' ? frame.method : 'POST';
    const reqPath = typeof frame.path === 'string' && frame.path.startsWith('/mcp') ? frame.path : '/mcp';
    const reqHeaders = /** @type {Record<string, string>} */ ({});
    if (frame.headers && typeof frame.headers === 'object') {
      for (const [k, v] of Object.entries(frame.headers)) {
        const lower = k.toLowerCase();
        if (lower === 'host' || lower === 'origin' || lower === 'content-length' || lower === 'connection') continue;
        if (typeof v === 'string') reqHeaders[lower] = v;
      }
    }
    reqHeaders.host = `127.0.0.1:${bridgePort}`;
    const body = typeof frame.body === 'string' ? Buffer.from(frame.body, 'base64') : undefined;
    if (body && body.length > 0) reqHeaders['content-length'] = String(body.length);

    const req = httpRequest({ hostname: '127.0.0.1', port: bridgePort, path: reqPath, method, headers: reqHeaders }, (res) => {
      /** @type {Record<string, string | string[]>} */
      const outHeaders = {};
      for (const [k, v] of Object.entries(res.headers)) {
        if (v === undefined) continue;
        const lower = k.toLowerCase();
        if (lower === 'transfer-encoding' || lower === 'connection' || lower === 'keep-alive') continue;
        outHeaders[lower] = v;
      }
      sendFrame({ ch: 'mcp_head', id, status: res.statusCode ?? 502, headers: outHeaders });
      res.on('data', (/** @type {Buffer} */ chunk) => {
        sendFrame({ ch: 'mcp_chunk', id, data: chunk.toString('base64') });
      });
      res.on('end', () => {
        mcpReqs.delete(id);
        sendFrame({ ch: 'mcp_end', id });
      });
      res.on('error', (err) => {
        mcpReqs.delete(id);
        sendFrame({ ch: 'mcp_end', id, error: cleanLine(err.message, 200) });
      });
    });
    req.on('error', (err) => {
      mcpReqs.delete(id);
      sendFrame({ ch: 'mcp_head', id, status: 502, headers: { 'content-type': 'application/json' } });
      sendFrame({ ch: 'mcp_chunk', id, data: Buffer.from(JSON.stringify({ error: cleanLine(err.message, 200) })).toString('base64') });
      sendFrame({ ch: 'mcp_end', id });
    });
    mcpReqs.set(id, req);
    if (body && body.length > 0) req.write(body);
    req.end();
  };

  /** @param {boolean} initial */
  const pushWorkspace = (initial) => {
    const entries = initial ? readSyncEntries(cwd, undefined, { uiOnly: false }) : undefined;
    if (initial) {
      const scan = scanSyncTree(cwd, { uiOnly: true });
      knownUi.clear();
      for (const [rel, info] of scan) knownUi.set(rel, info.hash);
      sendFrame({ ch: 'sync_push', files: entries, resetUi: true });
      return;
    }
    const { files, deleted, current } = diffSyncTree(cwd, knownUi, { uiOnly: true });
    if (files.length === 0 && deleted.length === 0) return;
    knownUi.clear();
    for (const [rel, info] of current) knownUi.set(rel, info.hash);
    sendFrame({ ch: 'sync_push', files, deleted });
  };

  /** @returns {Promise<void>} */
  const syncFlush = () =>
    new Promise((resolve, reject) => {
      if (ws.readyState !== WebSocket.OPEN) return resolve(undefined);
      const id = ++syncSeq;
      const timer = setTimeout(() => {
        pendingSync.delete(id);
        reject(new Error('relay workspace sync timed out'));
      }, RELAY_SYNC_TIMEOUT_MS);
      pendingSync.set(id, { resolve, reject, timer });
      sendFrame({ ch: 'sync_flush', id });
    });

  /** Wait for WS open + `ready` handshake (with `relayCwd`). */
  await new Promise((resolve, reject) => {
    let settled = false;
    const fail = (/** @type {Error} */ err) => {
      if (settled) return;
      settled = true;
      clearInterval(pingTimer);
      try {
        ws.terminate();
      } catch {
        // Gone.
      }
      reject(err);
    };
    const timer = setTimeout(() => fail(new TransportError('timeout', 'The ACP relay did not answer in time.')), 15_000);
    ws.once('unexpected-response', (_req, res) => {
      clearTimeout(timer);
      const status = res.statusCode ?? 0;
      const msg = status === 401 ? 'The ACP relay rejected the token (401).'
        : status === 404 ? `The ACP relay does not have agent "${agent ?? ''}" (404).`
        : `The ACP relay refused the connection (HTTP ${status}).`;
      fail(new TransportError(status === 401 ? 'auth_required' : 'spawn_failed', msg));
    });
    ws.once('error', (err) => {
      clearTimeout(timer);
      lastErr = cleanLine(err.message, 200) || 'cannot connect to ACP relay';
      fail(new TransportError('spawn_failed', `Cannot reach ACP relay at ${target.origin}${target.pathname}: ${lastErr}`));
    });
    ws.once('open', () => {
      sendFrame({ ch: 'hello', protocol: 1, bridgeCwd: cwd });
    });
    ws.on('message', (data) => {
      let frame;
      try {
        frame = JSON.parse(typeof data === 'string' ? data : data.toString('utf8'));
      } catch {
        return;
      }
      if (!frame || typeof frame !== 'object') return;
      switch (frame.ch) {
        case 'ready': {
          clearTimeout(timer);
          if (typeof frame.relayCwd === 'string' && frame.relayCwd) remoteCwd = frame.relayCwd;
          pushWorkspace(true);
          if (!settled) {
            settled = true;
            resolve(undefined);
          }
          break;
        }
        case 'error': {
          clearTimeout(timer);
          const msg = cleanLine(frame.message, 300) || 'relay error';
          lastErr = msg;
          if (!settled) fail(new TransportError(typeof frame.code === 'string' ? frame.code : 'spawn_failed', msg));
          else log(`ACP relay error: ${msg}`);
          break;
        }
        case 'acp': {
          if (frame.msg && typeof frame.msg === 'object' && readCtrl) {
            if (remoteCwd) rewriteAgentToClient(frame.msg, remoteCwd, cwd);
            try {
              readCtrl.enqueue(frame.msg);
            } catch {
              // Stream already closed.
            }
          }
          break;
        }
        case 'mcp_req':
          handleMcpReq(frame);
          break;
        case 'mcp_abort': {
          const req = mcpReqs.get(frame.id);
          if (req) {
            mcpReqs.delete(frame.id);
            req.destroy();
          }
          break;
        }
        case 'sync_files': {
          const changed = applySyncTree(cwd, {
            files: frame.files,
            deleted: frame.deleted,
            uiOnly: true,
            knownHashes: knownUi,
          });
          if (changed) onRemoteUiChanged?.();
          if (typeof frame.id === 'number') {
            const waiter = pendingSync.get(frame.id);
            if (waiter) {
              clearTimeout(waiter.timer);
              pendingSync.delete(frame.id);
              waiter.resolve(undefined);
            }
          }
          break;
        }
        default:
          break;
      }
    });
    ws.once('close', (code, reason) => {
      clearTimeout(timer);
      clearInterval(pingTimer);
      for (const req of mcpReqs.values()) req.destroy();
      mcpReqs.clear();
      for (const waiter of pendingSync.values()) {
        clearTimeout(waiter.timer);
        waiter.resolve(undefined);
      }
      pendingSync.clear();
      if (reason?.length) lastErr = cleanLine(reason.toString('utf8'), 200);
      else if (code && code !== 1000 && !lastErr) lastErr = `relay closed (${code})`;
      try {
        readCtrl?.close();
      } catch {
        // Already closed.
      }
      readCtrl = null;
      resolveClosed();
      if (!settled) fail(new TransportError('spawn_failed', `ACP relay closed before ready: ${lastErr}`));
    });
  });

  return {
    writable,
    readable,
    closed,
    lastError: () => lastErr,
    syncFlush: () => syncFlush().catch((err) => log(`ACP relay sync flush failed: ${err instanceof Error ? err.message : String(err)}`)),
    syncPush: async () => pushWorkspace(false),
    async close() {
      closing = true;
      clearInterval(pingTimer);
      for (const req of mcpReqs.values()) req.destroy();
      mcpReqs.clear();
      try {
        ws.close();
      } catch {
        // Already closed.
      }
      await Promise.race([closed, new Promise((r) => setTimeout(r, 1500))]);
      try {
        ws.terminate();
      } catch {
        // Gone.
      }
    },
  };
}
