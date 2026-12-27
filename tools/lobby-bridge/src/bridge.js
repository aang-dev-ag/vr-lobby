import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { WebSocketServer } from 'ws';
import { API_OPS, API_PATH, CLOSE_BAD_TOKEN, MCP_PATH, PAGE_PATH, readPlayerRequest } from './protocol.js';
import { MAX_ASSET_BYTES, putAsset, readAssetBody } from './assets.js';
import { NO_PAGE_MESSAGE, PageError, PageLink } from './pageLink.js';
import { EventRing, RequestQueue } from './queues.js';
import { isLoopbackHost, tokenMatches } from './security.js';
import { createMcpServer } from './tools.js';
import { SpeechError, createTranscriber } from './transcribe.js';

/** An agent that was killed never says goodbye: it stops counting after this long without a sign of life. */
const AGENT_QUIET_MS = 5 * 60_000;
const MAX_SESSIONS = 32;
/** 256 entities at the world protocol's 16 KiB each, with room to spare. */
const MAX_PAGE_FRAME_BYTES = 8 * 1024 * 1024;
/** A rule script of 64 KiB, with every character escaped in the JSON around it. */
const MAX_API_BODY_BYTES = 256 * 1024;
/** An asset as base64 in a tool call, with room for the JSON around it. */
const MAX_MCP_BODY_BYTES = 2 * MAX_ASSET_BYTES;
const API_STATUS = /** @type {Record<string, number>} */ ({
  invalid: 400,
  limit: 400,
  not_found: 404,
  unknown_op: 404,
  exists: 409,
  no_page: 503,
  unavailable: 503,
  page_gone: 503,
  timeout: 504,
});

/** @param {import('node:http').IncomingMessage} req @returns {Promise<unknown>} */
async function readJsonBody(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_API_BODY_BYTES) throw new PageError('invalid', 'Request body is too large.');
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new PageError('invalid', 'Request body is not JSON.');
  }
}

/**
 * @typedef {object} Session
 * @property {StreamableHTTPServerTransport} transport
 * @property {number} open  HTTP requests and event streams it has open now.
 * @property {number} seenAt
 */

/**
 * Starts the bridge on loopback. Resolves once it is listening.
 * @param {object} opts
 * @param {number} opts.port  0 picks a free one.
 * @param {string[]} opts.origins  Page origins that may connect.
 * @param {string} opts.token
 * @param {(line: string) => void} [opts.log]
 * @param {number} [opts.requestTimeoutMs]
 * @param {import('./transcribe.js').Transcriber} [opts.transcriber]  Without it, speech is refused with how to set it up.
 */
export async function startBridge({ port, origins, token, log = () => {}, requestTimeoutMs, transcriber = createTranscriber() }) {
  const allowed = new Set(origins);
  const requests = new RequestQueue();
  /** @type {EventRing<unknown>} */
  const events = new EventRing();
  const page = new PageLink((msg) => {
    if (msg.event === 'request') {
      const request = readPlayerRequest(msg.request);
      if (request && !requests.push(request)) log('No agent is taking requests: dropped the oldest one.');
    } else if (msg.event === 'world') {
      events.push(msg.change);
    } else if (msg.event === 'speech') {
      void hearSpeech(msg);
    }
  }, requestTimeoutMs);

  /** Speech becomes a request like a typed one; the page is told what was understood. @param {Record<string, unknown>} msg */
  const hearSpeech = async (msg) => {
    try {
      const text = await transcriber.transcribe(msg.audio_b64);
      const request = readPlayerRequest({ ...msg, text });
      if (!request) return;
      if (!requests.push({ ...request, spoken: true })) log('No agent is taking requests: dropped the oldest one.');
      page.notify({ event: 'transcript', text: request.text });
    } catch (err) {
      const known = err instanceof SpeechError;
      if (!known) log(`Speech failed: ${err instanceof Error ? err.message : String(err)}`);
      const error = { code: known ? err.code : 'stt_failed', message: known ? err.message : 'What you said could not be written down.' };
      page.notify({ event: 'transcript', error });
    }
  };

  /** @type {Map<string, Session>} */
  const sessions = new Map();
  /** @type {Set<import('@modelcontextprotocol/sdk/server/mcp.js').McpServer>} */
  const directAgents = new Set();
  /** Per HTTP request: aborted when the caller hangs up, so that no player request is handed to it. */
  /** @type {AsyncLocalStorage<AbortSignal>} */
  const caller = new AsyncLocalStorage();
  const newServer = () => createMcpServer({ page, requests, events, callerGone: () => caller.getStore() });

  let agents = 0;
  const countAgents = () => {
    const now = Date.now();
    let count = directAgents.size;
    for (const s of sessions.values()) if (s.open > 0 || now - s.seenAt < AGENT_QUIET_MS) count++;
    if (count === agents) return;
    agents = count;
    page.notify({ event: 'agents', count });
  };
  const recount = setInterval(countAgents, 30_000);
  recount.unref();

  /** @returns {Promise<Session>} */
  const newSession = async () => {
    /** @type {Session} */
    const session = {
      open: 0,
      seenAt: Date.now(),
      transport: new StreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID,
        maxRequestBodySize: MAX_MCP_BODY_BYTES,
        onsessioninitialized: (sid) => {
          if (sessions.size >= MAX_SESSIONS) {
            const idle = [...sessions.values()].filter((s) => s.open === 0).sort((a, b) => a.seenAt - b.seenAt)[0];
            void idle?.transport.close();
          }
          sessions.set(sid, session);
          countAgents();
        },
      }),
    };
    // Before connect(): the server keeps a handler that is already there and calls it too.
    session.transport.onclose = () => {
      const sid = session.transport.sessionId;
      if (sid !== undefined) sessions.delete(sid);
      countAgents();
    };
    await newServer().connect(/** @type {any} */ (session.transport));
    return session;
  };

  /** @param {import('node:http').ServerResponse} res @param {number} status @param {string} message */
  const refuse = (res, status, message) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: status === 404 ? -32001 : -32000, message }, id: null }));
  };

  /**
   * The plain HTTP form of the page protocol, for scripts and tools that do not speak MCP:
   * `POST /api/<op>` with the op's args as a JSON body answers with the same
   * `{ ok, result | error }` the page gives. Needs the pairing token as a bearer token.
   * @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res
   * @param {string} name @param {URLSearchParams} query
   */
  const serveApi = async (req, res, name, query) => {
    /** @param {number} status @param {object} body */
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    const fail = (/** @type {string} */ code, /** @type {string} */ message, status = API_STATUS[code] ?? 500) =>
      send(status, { ok: false, error: { code, message } });
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    if (!tokenMatches(bearer ?? null, token)) return fail('unauthorized', 'Send the pairing token as "Authorization: Bearer <token>".', 401);
    try {
      if (req.method === 'GET' && name === 'events') {
        const max = Math.min(500, Math.max(1, Number(query.get('max')) || 100));
        return send(200, { ok: true, result: events.drain(max) });
      }
      if (req.method === 'GET' && name === 'next_request') {
        const seconds = Math.min(300, Math.max(0, Number(query.get('timeout_s') ?? 60) || 0));
        if (requests.size === 0 && !page.connected) return fail('no_page', NO_PAGE_MESSAGE);
        const gone = new AbortController();
        res.on('close', () => gone.abort());
        const request = await requests.next(seconds * 1000, gone.signal);
        return send(200, { ok: true, result: { request } });
      }
      if (req.method === 'POST' && name === 'asset') {
        // The file as it is: base64 in JSON is no way to upload with curl.
        const { mime, bytes } = await readAssetBody(req);
        if (!page.connected) return fail('no_page', NO_PAGE_MESSAGE);
        return send(200, { ok: true, result: await putAsset(page, mime, bytes) });
      }
      if (req.method === 'GET' && name === 'assets') {
        return send(200, { ok: true, result: await page.request('asset_list', {}) });
      }
      if (req.method !== 'POST' || !API_OPS.includes(name)) return fail('unknown_op', `No such operation: ${name}`, 404);
      const args = await readJsonBody(req);
      if (!page.connected) return fail('no_page', NO_PAGE_MESSAGE);
      return send(200, { ok: true, result: await page.request(/** @type {any} */ (name), /** @type {any} */ (args)) });
    } catch (err) {
      if (err instanceof PageError) return fail(err.code, err.message);
      throw err;
    }
  };

  const http = createServer(async (req, res) => {
    try {
      if (!isLoopbackHost(req.headers.host)) return refuse(res, 403, 'Host not allowed');
      const [path, query] = (req.url ?? '').split('?', 2);
      if (path.startsWith(API_PATH)) {
        if (req.headers.origin !== undefined) return refuse(res, 403, 'Not for web pages');
        return await serveApi(req, res, path.slice(API_PATH.length), new URLSearchParams(query));
      }
      if (path !== MCP_PATH) return refuse(res, 404, 'Not found');
      // Agents are programs and send no Origin. A browser always does on a POST, and no web page
      // has business here, the lobby's included.
      if (req.headers.origin !== undefined) return refuse(res, 403, 'Not for web pages');
      const sid = req.headers['mcp-session-id'];
      const session = sid === undefined ? await newSession() : sessions.get(String(sid));
      if (!session) return refuse(res, 404, 'Session not found');
      const gone = new AbortController();
      session.open++;
      session.seenAt = Date.now();
      res.on('close', () => {
        session.open--;
        session.seenAt = Date.now();
        gone.abort();
      });
      countAgents();
      await caller.run(gone.signal, () => session.transport.handleRequest(req, res));
    } catch (err) {
      log(`Request failed: ${err instanceof Error ? err.message : String(err)}`);
      if (!res.headersSent) refuse(res, 500, 'Internal error');
      else res.destroy();
    }
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAGE_FRAME_BYTES, perMessageDeflate: false });
  http.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    /** @param {string} status */
    const reject = (status) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    if (!isLoopbackHost(req.headers.host)) return reject('403 Forbidden');
    const [path, query] = (req.url ?? '').split('?', 2);
    if (path !== PAGE_PATH) return reject('404 Not Found');
    const origin = req.headers.origin;
    if (origin === undefined || !allowed.has(origin)) {
      // JSON.stringify: the header is whatever the caller sent, and this goes to a terminal.
      log(`Refused a page from ${JSON.stringify(origin ?? 'no origin')}. If that is your lobby, start with --origin and its address.`);
      return reject('403 Forbidden');
    }
    const authorised = tokenMatches(new URLSearchParams(query).get('token'), token);
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('error', () => ws.terminate());
      if (!authorised) {
        // Finished only to say why: a page is told nothing about a refused handshake.
        log('Refused a page with a wrong pairing token.');
        ws.close(CLOSE_BAD_TOKEN, 'wrong pairing token');
        return;
      }
      page.attach(ws);
      ws.on('close', () => log('Lobby page disconnected.'));
      log('Lobby page connected.');
      countAgents();
      page.notify({ event: 'agents', count: agents });
    });
  });

  await new Promise((resolve, reject) => {
    http.once('error', reject);
    http.listen(port, '127.0.0.1', () => {
      http.off('error', reject);
      resolve(undefined);
    });
  });

  return {
    port: /** @type {import('node:net').AddressInfo} */ (http.address()).port,

    /** Serves an agent on another transport (stdio). @param {import('@modelcontextprotocol/sdk/shared/transport.js').Transport} transport */
    async connectAgent(transport) {
      const server = newServer();
      server.server.onclose = () => {
        directAgents.delete(server);
        countAgents();
      };
      await server.connect(transport);
      directAgents.add(server);
      countAgents();
    },

    async close() {
      clearInterval(recount);
      await transcriber.close();
      for (const server of [...directAgents]) await server.close();
      for (const s of [...sessions.values()]) await s.transport.close();
      for (const ws of wss.clients) ws.terminate();
      await new Promise((resolve) => {
        http.close(resolve);
        http.closeAllConnections();
      });
    },
  };
}
