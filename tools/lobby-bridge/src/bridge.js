import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { WebSocketServer } from 'ws';
import {
  API_OPS, API_PATH, CLOSE_BAD_TOKEN, HOSTED_AGENT_ID, MAX_CHAT_MESSAGES, MAX_SAY_CHARS, MCP_PATH, PAGE_PATH, isObject, readAddressee, readWake,
  readPlayerRequest,
} from './protocol.js';
import { readHostCommand } from './hostCommands.js';
import { createHosted } from './hosted.js';
import { MAX_ASSET_BYTES, putAsset, readAssetBody } from './assets.js';
import { NO_PAGE_MESSAGE, PageError, PageLink } from './pageLink.js';
import { EventRing, RequestQueue } from './queues.js';
import { isLoopbackHost, tokenMatches } from './security.js';
import { createBehaviors } from './behaviors.js';
import { createSpeaker } from './speak.js';
import { createMcpServer } from './tools.js';
import { SpeechError, createTranscriber } from './transcribe.js';

/** An agent that was killed never says goodbye: it stops counting after this long without a sign of life. */
const AGENT_QUIET_MS = 5 * 60_000;
/** Shorter than that, an agent with no call open is marked as silent: it may be thinking, or gone. */
const AGENT_SILENT_MS = 60_000;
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
 * @typedef {import('./protocol.js').PlayerRequest} PlayerRequest
 * @typedef {import('./protocol.js').ChatMessage} ChatMessage
 *
 * @typedef {object} Agent  One agent session. `id` is '' until the session is set up.
 * @property {string} id
 * @property {string} name
 * @property {string} [client]
 *
 * @typedef {object} Session
 * @property {StreamableHTTPServerTransport} transport
 * @property {Agent} agent
 * @property {string} [slot]  Of the hosted agent: which of its processes this is the connection of.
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
 * @param {import('./speak.js').Speaker} [opts.speaker]  The agents' voice. Without it, what they say is only written.
 * @param {string} [opts.behaviorsDir]  Where agents' behaviors are kept (behaviors.js). Without it only those that come with the bridge exist.
 * @param {import('./hosted.js').AcpOptions} [opts.acp]  An agent to host over ACP, with a panel of its own. A failure to
 *   start it is its status, not the bridge's.
 */
export async function startBridge({ port, origins, token, log = () => {}, requestTimeoutMs, transcriber = createTranscriber(), speaker = createSpeaker(), acp, behaviorsDir }) {
  const behaviors = createBehaviors({ dir: behaviorsDir });
  const allowed = new Set(origins);

  // --- The conversation: what the player asked, whom, who took it, and what the agents said.
  // Isolated per hosted provider id (bucket `''` when no provider is configured).

  /** @type {Map<string, ChatMessage[]>} */
  const chatBuckets = new Map();
  let activeChatKey = '';
  /** @returns {ChatMessage[]} */
  const bucketOf = (/** @type {string} */ key) => {
    let list = chatBuckets.get(key);
    if (!list) {
      list = [];
      chatBuckets.set(key, list);
    }
    return list;
  };
  const currentChat = () => bucketOf(activeChatKey);
  let chatSerial = 0;
  /** The chat line of a request that no agent has taken yet. @type {WeakMap<PlayerRequest, { message: ChatMessage, key: string }>} */
  const asked = new WeakMap();
  /** @param {Agent} agent */
  const ref = (agent) => ({ id: agent.id, name: agent.name });
  /** @param {Omit<ChatMessage, 'id' | 'at_ms'>} line */
  const record = (line) => {
    const key = activeChatKey;
    const chat = bucketOf(key);
    const message = { id: ++chatSerial, at_ms: Date.now(), ...line };
    chat.push(message);
    if (chat.length > MAX_CHAT_MESSAGES) chat.shift();
    page.notify({ event: 'chat', message });
    return { message, key };
  };
  /** @param {PlayerRequest} request @param {Partial<ChatMessage>} change */
  const amend = (request, change) => {
    const entry = asked.get(request);
    if (!entry) return;
    asked.delete(request);
    Object.assign(entry.message, change);
    if (entry.key === activeChatKey) page.notify({ event: 'chat', message: entry.message });
  };

  // --- Agents: every session has an id the player can address, and a name they can tell it by.

  /** Every agent a request can be addressed to. @type {Map<string, Agent>} */
  const known = new Map();
  let agentSerial = 0;
  /** Gives a session its id and default name. @param {Agent} agent */
  const admit = (agent) => {
    const n = ++agentSerial;
    agent.id = `a${n}`;
    agent.name = `Agent ${n}`;
    known.set(agent.id, agent);
  };
  /** @param {Agent} agent */
  const dismiss = (agent) => {
    if (!known.delete(agent.id)) return;
    for (const request of requests.forget(agent.id)) amend(request, { undelivered: true });
  };
  /** Whoever uses the HTTP API: one agent, as its callers cannot be told apart. */
  /** @type {Agent} */
  const apiAgent = { id: 'api', name: 'Script' };
  let apiSeenAt = -Infinity;
  known.set(apiAgent.id, apiAgent);

  const requests = new RequestQueue(50, {
    onTaken: (request, id) => {
      const agent = id === undefined ? undefined : known.get(id);
      if (agent) amend(request, { taken_by: ref(agent) });
    },
    onLost: (request) => amend(request, { undelivered: true }),
    onWaiting: () => announceAgents(),
  });
  /** @type {EventRing<unknown>} */
  const events = new EventRing();

  /**
   * What the player typed or said, or what a rule set woke an agent with: into the conversation, and on to the agent it is for.
   * @param {PlayerRequest} request @param {string} [to] @param {string} [forConvo]  The hosted agent's open conversation a wake is for.
   */
  const ask = (request, to, forConvo) => {
    if (hosted && (to === undefined || to === HOSTED_AGENT_ID)) {
      // A turn of the hosted agent: at once, or when it is done with what it is doing.
      const convo = forConvo ?? hosted.frontKey;
      const outcome = hosted.ask(request, forConvo);
      // The agent is busy, or has to be started again first: the line waits, and changes when that is over.
      const later = outcome instanceof Promise;
      const now = /** @type {Partial<ChatMessage>} */ (later ? {} : outcome);
      const entry = record({
        from: 'player',
        text: request.text,
        ...(request.spoken ? { spoken: /** @type {const} */ (true) } : {}),
        ...(request.rules ? { rules: request.rules } : {}),
        // Refused: the page has to know by whom, to say why.
        ...(to === undefined && !now.undelivered ? {} : { agent: ref(hosted.agent) }),
        convo,
        ...now,
      });
      if (later) {
        asked.set(request, entry);
        void outcome.then((done) => amend(request, { ...(done.undelivered ? { agent: ref(hosted.agent) } : {}), ...done }));
      }
      return;
    }
    const target = to === undefined ? undefined : known.get(to);
    const entry = record({
      from: 'player',
      text: request.text,
      ...(request.spoken ? { spoken: /** @type {const} */ (true) } : {}),
      ...(request.rules ? { rules: request.rules } : {}),
      ...(to === undefined ? {} : { agent: target ? ref(target) : { id: to, name: 'an agent that has left' } }),
      // Better lost in plain sight than done by an agent the player did not choose.
      ...(to !== undefined && !target ? { undelivered: /** @type {const} */ (true) } : {}),
    });
    if (entry.message.undelivered) return;
    asked.set(request, entry);
    if (!requests.push(request, to)) log('No agent is taking requests: dropped the oldest one.');
  };

  /** The voice of a puppet that has one of its own, by the puppet's id. Kept here, not by the page. @type {Map<string, string>} */
  const puppetVoices = new Map();
  /** @type {import('./tools.js').PuppetVoices} */
  const voices = {
    get perPuppet() {
      return speaker.perPuppet;
    },
    names: speaker.voices,
    usual: speaker.voice,
    refuses: (name) => speaker.refuses(name),
    of: (id) => puppetVoices.get(id) ?? null,
    set(id, name) {
      if (name === null) puppetVoices.delete(id);
      else puppetVoices.set(id, name);
    },
    keep(ids) {
      for (const id of [...puppetVoices.keys()]) if (!ids.includes(id)) puppetVoices.delete(id);
    },
  };

  /**
   * Says it aloud as well, if there is a voice: the page plays the sound from where that agent's body is.
   * Not waited for: the words are on the page already.
   * @param {unknown} text @param {{ id: string, name: string }} who @param {unknown} [convo]
   */
  const voice = (text, who, convo) => {
    if (!speaker.available) return;
    // The speaker's body may have a voice of its own. Which puppet that is, only the page knows.
    const own =
      puppetVoices.size === 0 || !page.connected
        ? Promise.resolve(null)
        : page.request('puppet_list', typeof convo === 'string' ? { convo } : {}).then(
            (list) => {
              const { puppets, yours } = /** @type {{ puppets?: Array<{ id: string }>, yours?: string | null }} */ (list);
              if (Array.isArray(puppets)) voices.keep(puppets.map((p) => p.id));
              return (typeof yours === 'string' && puppetVoices.get(yours)) || null;
            },
            () => null,
          );
    void own.then((as) => speaker.speak(text, as)).then((sound) => {
      if (!sound || !page.connected) return;
      page
        .request('speak', /** @type {any} */ ({ audio_b64: sound.audio.toString('base64'), mime: sound.mime, agent: who, ...(typeof convo === 'string' ? { convo } : {}) }))
        .catch((err) => log(`The page could not play what was said: ${err.message}`));
    });
  };

  /** What an agent tells the player: shown by the page, then kept in the conversation. @param {Agent} agent @param {Record<string, unknown>} args */
  const say = async (agent, args) => {
    const result = await page.request('say', /** @type {any} */ ({ ...args, agent: ref(agent) }));
    voice(args.text, ref(agent), args.convo);
    record({ from: 'agent', text: String(args.text).trim().slice(0, MAX_SAY_CHARS), agent: ref(agent), ...(typeof args.convo === 'string' ? { convo: args.convo } : {}) });
    return result;
  };

  const page = new PageLink((msg) => {
    if (msg.event === 'request') {
      const request = readPlayerRequest(msg.request);
      if (request) ask(request, readAddressee(msg.request));
    } else if (msg.event === 'wake') {
      // A rule set in the room asks an agent to take a turn: like a request, and marked as not the player's.
      const wake = readWake(msg.wake);
      if (wake) ask(wake.request, readAddressee(msg.wake), wake.convo);
    } else if (msg.event === 'world') {
      events.push(msg.change);
    } else if (msg.event === 'speech') {
      void hearSpeech(msg);
    } else {
      hosted?.receive(msg);
    }
  }, requestTimeoutMs);

  /** The agent the bridge hosts itself, if any. */
  const hosted = acp ? createHosted({
    options: acp,
    log,
    page,
    record,
    say,
    voice,
    changed: () => announceAgents(),
    disconnect: (slot) => dropHostedSessions(slot),
    onProviderSwitch(nextId) {
      activeChatKey = nextId ?? '';
      page.notify({ event: 'chat_history', messages: currentChat() });
    },
  }) : null;
  if (hosted?.activeProviderId) activeChatKey = hosted.activeProviderId;

  /** Speech becomes a request like a typed one; the page is told what was understood. @param {Record<string, unknown>} msg */
  const hearSpeech = async (msg) => {
    try {
      const text = await transcriber.transcribe(msg.audio_b64);
      const request = readPlayerRequest({ ...msg, text });
      if (!request) return;
      const command = hosted ? readHostCommand(request.text) : null;
      // For the lobby, not for an agent, whichever one was chosen.
      if (hosted && command) record({ from: 'player', text: request.text, spoken: true, host: hosted.command(command) });
      else ask({ ...request, spoken: true }, readAddressee(msg));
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
  /** Ends the MCP sessions of the hosted agent: its process is gone, and the next one gets an address of its own. */
  /** @param {string} slot  Which of its processes (`hosted.owner`). */
  const dropHostedSessions = (slot) => {
    for (const s of [...sessions.values()]) if (s.agent === hosted?.agent && s.slot === slot) void s.transport.close().catch(() => {});
  };
  /** @type {Map<import('@modelcontextprotocol/sdk/server/mcp.js').McpServer, Agent>} */
  const directAgents = new Map();
  /** Per HTTP request: aborted when the caller hangs up, so that no player request is handed to it. */
  /** @type {AsyncLocalStorage<AbortSignal>} */
  const caller = new AsyncLocalStorage();
  /** @param {Agent} agent @param {string | null} [slot]  The hosted agent's process it is for. */
  const newServer = (agent, slot) => {
    const isHosted = agent === hosted?.agent;
    const server = createMcpServer({
      page, requests, events, agent, renamed: () => announceAgents(), hosted: isHosted, behaviors, voices: speaker.perPuppet ? voices : undefined,
      // The panel is the player's own, and `/mcp` is open to every program on this computer.
      panel: isHosted ? hosted?.panelOf(slot) : undefined,
      async say(args) {
        // Of the hosted agent, the conversation it is said in goes with it.
        const result = await say(agent, isHosted && slot ? { ...args, convo: slot } : args);
        if (isHosted) hosted?.spoke(slot);
        return result;
      },
      callerGone: () => caller.getStore(),
      // Which puppet is the caller's own body: each open conversation of the hosted agent can have one; every other agent shares that of the page's lone window.
      who: () => (isHosted && slot ? { convo: slot } : {}),
    });
    server.server.oninitialized = () => {
      const client = server.server.getClientVersion()?.name;
      if (typeof client === 'string' && client) agent.client = client.slice(0, 40);
      announceAgents();
    };
    return server;
  };

  /** The agents the player can talk to now, in the order they came. */
  const listAgents = () => {
    const now = Date.now();
    /** @type {Array<[Agent, boolean]>} */
    const list = [];
    for (const s of sessions.values()) {
      if (s.agent === hosted?.agent) continue;
      if (s.open > 0 || now - s.seenAt < AGENT_QUIET_MS) list.push([s.agent, s.open === 0 && now - s.seenAt >= AGENT_SILENT_MS]);
    }
    for (const a of directAgents.values()) list.push([a, false]);
    if (now - apiSeenAt < AGENT_QUIET_MS) list.push([apiAgent, now - apiSeenAt >= AGENT_SILENT_MS]);
    const others = list.map(([a, silent]) => ({
      id: a.id,
      name: a.name,
      ...(a.client ? { client: a.client } : {}),
      listening: requests.isWaiting(a.id),
      ...(silent && !requests.isWaiting(a.id) ? { silent: /** @type {const} */ (true) } : {}),
    }));
    // Always there, also when it has stopped: its status says so.
    return hosted ? [{ ...hosted.agent, listening: hosted.listening }, ...others] : others;
  };
  let announced = '[]';
  /** Tells the page who is there, if that changed or `always`. */
  const announceAgents = (always = false) => {
    const agents = listAgents();
    const text = JSON.stringify(agents);
    if (text === announced && !always) return;
    announced = text;
    page.notify({ event: 'agents', count: agents.length, agents });
  };
  const countAgents = () => announceAgents();
  const recount = setInterval(countAgents, 30_000);
  recount.unref();

  /** @param {string} [query]  Of the address the agent connects to. @returns {Promise<Session>} */
  const newSession = async (query) => {
    // The hosted agent's own connection to the tools is not a second agent.
    const slot = hosted?.owner(query) ?? null;
    const own = hosted && slot !== null ? hosted.agent : undefined;
    /** @type {Session} */
    const session = {
      agent: own ?? { id: '', name: '' },
      ...(slot !== null ? { slot } : {}),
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
          if (!own) admit(session.agent);
          sessions.set(sid, session);
          countAgents();
        },
      }),
    };
    // Before connect(): the server keeps a handler that is already there and calls it too.
    session.transport.onclose = () => {
      const sid = session.transport.sessionId;
      if (sid !== undefined) sessions.delete(sid);
      dismiss(session.agent);
      countAgents();
    };
    await newServer(session.agent, slot).connect(/** @type {any} */ (session.transport));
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
        apiSeenAt = Date.now();
        announceAgents();
        const request = await requests.next(seconds * 1000, gone.signal, apiAgent.id);
        apiSeenAt = Date.now();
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
      if (name === 'say') {
        apiSeenAt = Date.now();
        const result = await say(apiAgent, isObject(args) ? args : {});
        announceAgents();
        return send(200, { ok: true, result });
      }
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
      const session = sid === undefined ? await newSession(query) : sessions.get(String(sid));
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
      ws.on('close', () => {
        log('Lobby page disconnected.');
        hosted?.pageGone();
      });
      log('Lobby page connected.');
      announceAgents(true);
      page.notify({ event: 'chat_history', messages: currentChat() });
      hosted?.greet();
    });
  });

  await new Promise((resolve, reject) => {
    http.once('error', reject);
    http.listen(port, '127.0.0.1', () => {
      http.off('error', reject);
      resolve(undefined);
    });
  });

  const listeningOn = /** @type {import('node:net').AddressInfo} */ (http.address()).port;
  /**
   * Optional separate authenticated `/mcp` listener for generic remote `ws`/`http` ACP servers
   * when `acp.mcp.bind` is set. Requires the active hosted agent's per-process random bearer token.
   * @type {import('node:http').Server | null}
   */
  let remoteMcpServer = null;
  const mcpCfg = acp?.mcp;
  if (mcpCfg?.bind && !isLoopbackHost(mcpCfg.bind)) {
    const remotePort = mcpCfg.port ?? 0;
    if (remotePort === listeningOn && remotePort !== 0) {
      throw new Error('config.mcp.port must differ from config.port when binding /mcp on a non-loopback address.');
    }
    remoteMcpServer = createServer(async (req, res) => {
      try {
        const [path, query] = (req.url ?? '').split('?', 2);
        if (path !== MCP_PATH) return refuse(res, 404, 'Not found');
        if (req.headers.origin !== undefined) return refuse(res, 403, 'Not for web pages');
        const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
        if (!hosted?.ownsBearer(bearer)) return refuse(res, 401, 'Unauthorized');
        const sid = req.headers['mcp-session-id'];
        const session = sid === undefined ? await newSession(query) : sessions.get(String(sid));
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
        log(`Remote MCP request failed: ${err instanceof Error ? err.message : String(err)}`);
        if (!res.headersSent) refuse(res, 500, 'Internal error');
        else res.destroy();
      }
    });
    await new Promise((resolve, reject) => {
      remoteMcpServer?.once('error', reject);
      remoteMcpServer?.listen(remotePort, mcpCfg.bind, () => {
        remoteMcpServer?.off('error', reject);
        resolve(undefined);
      });
    });
    const bound = /** @type {import('node:net').AddressInfo} */ (remoteMcpServer.address()).port;
    log(`Authenticated remote MCP listening on http://${mcpCfg.bind}:${bound}${MCP_PATH}`);
  }

  // Only now: the agent is given this address, and a second bridge that finds the port taken must not touch the workspace.
  hosted?.start(listeningOn);

  return {
    port: listeningOn,

    /** Serves an agent on another transport (stdio). @param {import('@modelcontextprotocol/sdk/shared/transport.js').Transport} transport */
    async connectAgent(transport) {
      const agent = { id: '', name: '' };
      admit(agent);
      const server = newServer(agent);
      server.server.onclose = () => {
        directAgents.delete(server);
        dismiss(agent);
        countAgents();
      };
      directAgents.set(server, agent);
      await server.connect(transport);
      countAgents();
    },

    async close() {
      clearInterval(recount);
      await hosted?.close();
      await transcriber.close();
      await speaker.close();
      for (const server of [...directAgents.keys()]) await server.close();
      for (const s of [...sessions.values()]) await s.transport.close();
      for (const ws of wss.clients) ws.terminate();
      if (remoteMcpServer) {
        await new Promise((resolve) => {
          remoteMcpServer?.close(resolve);
          remoteMcpServer?.closeAllConnections();
        });
      }
      await new Promise((resolve) => {
        http.close(resolve);
        http.closeAllConnections();
      });
    },
  };
}
