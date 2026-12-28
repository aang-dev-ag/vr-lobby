import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { WebSocket } from 'ws';
import { startBridge } from '../src/bridge.js';
import { CLOSE_BAD_TOKEN, CLOSE_REPLACED } from '../src/protocol.js';
import { createSpeaker } from '../src/speak.js';

const ORIGIN = 'http://localhost:5173';
const TOKEN = 'test-token';

/** @type {Awaited<ReturnType<typeof startBridge>>} */
let bridge;
/** @type {Array<() => unknown>} */
let cleanups = [];
/** Where this test's bridge keeps behaviors. */
let behaviorsDir = '';

beforeEach(async () => {
  behaviorsDir = mkdtempSync(join(tmpdir(), 'lobby-behaviors-'));
  bridge = await startBridge({ port: 0, origins: [ORIGIN], token: TOKEN, requestTimeoutMs: 200, behaviorsDir });
});
afterEach(async () => {
  for (const fn of cleanups) await fn();
  cleanups = [];
  rmSync(behaviorsDir, { recursive: true, force: true });
  await bridge.close();
});

/** @param {{ origin?: string, token?: string, host?: string, path?: string, port?: number }} [opts] */
function openPage({ origin = ORIGIN, token = TOKEN, host, path = '/page', port = bridge.port } = {}) {
  return new WebSocket(`ws://127.0.0.1:${port}${path}?token=${token}`, {
    ...(origin ? { origin } : {}),
    ...(host ? { headers: { Host: host } } : {}),
  });
}

/**
 * A lobby page that answers ops with `answer`; ops it returns undefined for stay unanswered.
 * @param {(op: string, args: any) => object | undefined} answer
 * @param {number} [port]
 */
async function fakePage(answer, port) {
  const ws = openPage({ port });
  /** @type {any[]} */
  const frames = [];
  ws.on('message', (data) => {
    const msg = JSON.parse(data.toString());
    frames.push(msg);
    if (msg.op === undefined) return;
    const reply = answer(msg.op, msg.args);
    if (reply) ws.send(JSON.stringify({ id: msg.id, ...reply }));
  });
  await once(ws, 'message');
  /** @param {object} message */
  const send = (message) => ws.send(JSON.stringify(message));
  return { ws, frames, send };
}

async function agent() {
  const client = new Client({ name: 'test-agent', version: '1' });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${bridge.port}/mcp`));
  await client.connect(transport);
  cleanups.push(() => client.close());
  return { client, transport };
}

/** @param {Client} client @param {string} name @param {Record<string, unknown>} [args] */
async function call(client, name, args = {}) {
  const res = /** @type {any} */ (await client.callTool({ name, arguments: args }));
  return { isError: res.isError === true, text: /** @type {string} */ (res.content[0].text) };
}

/** @param {() => boolean} ready */
async function until(ready) {
  const deadline = Date.now() + 2000;
  while (!ready()) {
    assert.ok(Date.now() < deadline, 'timed out waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** @param {WebSocket} ws */
const refusedWith = (ws) =>
  new Promise((resolve, reject) => {
    ws.on('unexpected-response', (_req, res) => {
      resolve(res.statusCode);
      ws.terminate();
    });
    ws.on('error', () => {});
    ws.on('open', () => reject(new Error('was accepted')));
  });

/** @param {Record<string, string>} headers @param {string} [path] */
const post = (headers, path = '/mcp') =>
  new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1', port: bridge.port, path, method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.on('error', reject);
    req.end(
      JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '1' } },
      }),
    );
  });

test('pages from other origins, rebound hosts and other paths are refused', async () => {
  assert.equal(await refusedWith(openPage({ origin: 'https://evil.example' })), 403);
  assert.equal(await refusedWith(openPage({ origin: '' })), 403);
  assert.equal(await refusedWith(openPage({ host: 'evil.example' })), 403);
  assert.equal(await refusedWith(openPage({ path: '/other' })), 404);
});

test('a wrong token is closed with its own code and never becomes the page', async () => {
  const ws = openPage({ token: 'nope' });
  ws.on('open', () => ws.send(JSON.stringify({ event: 'request', request: { text: 'let me in' } })));
  let frames = 0;
  ws.on('message', () => frames++);
  const [code] = await once(ws, 'close');
  assert.equal(code, CLOSE_BAD_TOKEN);
  assert.equal(frames, 0);
  const { client } = await agent();
  assert.match((await call(client, 'lobby_next_request', { timeout_s: 0 })).text, /no_page/);
});

test('the agent endpoint refuses rebound hosts and web pages', async () => {
  assert.equal(await post({}), 200);
  assert.equal(await post({ Host: 'evil.example' }), 403);
  assert.equal(await post({ Origin: 'https://evil.example' }), 403);
  assert.equal(await post({ Origin: ORIGIN }), 403);
  assert.equal(await post({ 'Mcp-Session-Id': 'unknown' }), 404);
  assert.equal(await post({}, '/other'), 404);
});

test('end to end: world_spawn reaches the page and its reply reaches the agent', async () => {
  const spec = {
    id: 'ball', pos: [0, 1.2, 0], shape: { kind: 'sphere', size: [0.08] },
    body: { type: 'dynamic', restitution: 0.8 }, grabbable: true,
  };
  const page = await fakePage((op, args) => ({ ok: true, result: { entity: { ...args.spec, nid: 1, creator: 0, owner: 0, op } } }));
  const { client } = await agent();
  const res = await call(client, 'world_spawn', spec);
  assert.equal(res.isError, false);
  assert.deepEqual(JSON.parse(res.text), { entity: { ...spec, nid: 1, creator: 0, owner: 0, op: 'spawn' } });
  assert.deepEqual(page.frames.at(-1), { id: 1, op: 'spawn', args: { spec } });
});

test('every tool is there, and each world tool sends its op', async () => {
  const page = await fakePage(() => ({ ok: true, result: {} }));
  const { client } = await agent();
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    'behavior_list', 'behavior_remove', 'behavior_save', 'lobby_next_request', 'lobby_say', 'lobby_screenshot', 'lobby_set_name', 'puppet_catch', 'puppet_grab', 'puppet_list', 'puppet_look_at', 'puppet_move_to', 'puppet_reach',
    'puppet_release', 'puppet_remove', 'puppet_sense', 'puppet_spawn', 'puppet_throw', 'rules_list', 'rules_load', 'rules_unload', 'world_assets', 'world_clear',
    'world_events', 'world_get', 'world_play_sound', 'world_remove', 'world_set_physics', 'world_spawn', 'world_update',
    'world_upload_asset',
  ]);
  const physics = { engine: 'rapier', gravity: [0, -1.6, 0], time_scale: 0.5, params: { substeps: 2 } };
  await call(client, 'world_update', { id: 'ball', patch: { label: null, linvel: [0, 3, 0] } });
  await call(client, 'world_remove', { id: 'ball' });
  await call(client, 'world_clear');
  await call(client, 'world_get');
  await call(client, 'world_set_physics', physics);
  await call(client, 'lobby_say', { text: 'done' });
  assert.deepEqual(page.frames.filter((f) => f.op).map((f) => [f.op, f.args]), [
    ['update', { id: 'ball', patch: { label: null, linvel: [0, 3, 0] } }],
    ['remove', { id: 'ball' }],
    ['clear', {}],
    ['get', {}],
    ['set_physics', { physics }],
    ['say', { text: 'done', agent: { id: 'a1', name: 'Agent 1' } }],
  ]);
});

test('an agent makes puppets, moves them and its own body, and is told when it asks for too much', async () => {
  const shot = { mime: 'image/jpeg', data_b64: 'AAAA', width: 768, height: 576, view: 'puppet' };
  const page = await fakePage((op) => ({
    ok: true,
    result: op === 'puppet_move' ? { id: 'p1', pos: [1, 1.4, 1], arrived: true } : op === 'screenshot' ? shot : { puppets: [], yours: null },
  }));
  const { client } = await agent();
  assert.deepEqual(JSON.parse((await call(client, 'puppet_list')).text), { puppets: [], yours: null });
  await call(client, 'puppet_spawn', { id: 'scout', name: 'Scout', pos: [0, 1.4, 1], look_at: [0, 1, 0] });
  // Without an id: the caller's own body, which the page knows.
  assert.deepEqual(JSON.parse((await call(client, 'puppet_move_to', { pos: [1, 1.4, 1] })).text), { id: 'p1', pos: [1, 1.4, 1], arrived: true });
  await call(client, 'puppet_look_at', { id: 'scout', entity: 'ball' });
  await call(client, 'puppet_look_at', { player: 'friend' });
  await call(client, 'lobby_screenshot', { view: 'puppet', puppet: 'scout' });
  await call(client, 'puppet_catch', { tag: 'ball' });
  await call(client, 'puppet_catch', { id: 'scout', stop: true });
  assert.equal((await call(client, 'puppet_catch', { entities: Array(17).fill('b') })).isError, true);
  await call(client, 'puppet_grab', { entity: 'ball' });
  await call(client, 'puppet_reach', { id: 'scout', hand: 'left', at: [0, 1, 0] });
  await call(client, 'puppet_reach', { at: null });
  await call(client, 'puppet_release', { hand: 'right', at: [0, 0.8, 0.5] });
  await call(client, 'puppet_throw', { id: 'scout', entity: 'goal', speed: 4 });
  assert.equal((await call(client, 'puppet_throw', { at: [0, 0, 0], player: 'friend' })).isError, true);
  assert.equal((await call(client, 'puppet_throw', { at: [0, 0, 0], speed: 11 })).isError, true);
  assert.equal((await call(client, 'puppet_grab', { entity: 'ball', hand: 'both' })).isError, true);
  await call(client, 'puppet_sense', { tag: 'ball' });
  assert.equal((await call(client, 'puppet_sense', { radius: 50 })).isError, true);
  await call(client, 'puppet_remove', { id: 'scout' });
  // One thing at a time, and nothing the page would have to guess at.
  const both = await call(client, 'puppet_look_at', { entity: 'ball', player: 'mine' });
  assert.equal(both.isError, true);
  assert.match(both.text, /^invalid: give exactly one/);
  assert.equal((await call(client, 'puppet_look_at', {})).isError, true);
  assert.equal((await call(client, 'puppet_move_to', { pos: [1, 1.4, 1], speed: 9 })).isError, true);
  assert.equal((await call(client, 'puppet_remove', {})).isError, true);
  assert.deepEqual(page.frames.filter((f) => f.op).map((f) => [f.op, f.args]), [
    ['puppet_list', {}],
    ['puppet_spawn', { id: 'scout', name: 'Scout', pos: [0, 1.4, 1], look_at: [0, 1, 0] }],
    ['puppet_move', { pos: [1, 1.4, 1], speed: 1 }],
    ['puppet_look', { id: 'scout', entity: 'ball' }],
    ['puppet_look', { player: 'friend' }],
    ['screenshot', { view: 'puppet', width: 768, puppet: 'scout' }],
    ['puppet_catch', { tag: 'ball', move: false, speed: 1 }],
    ['puppet_catch', { id: 'scout', move: false, speed: 1, stop: true }],
    ['puppet_grab', { entity: 'ball' }],
    ['puppet_reach', { id: 'scout', hand: 'left', at: [0, 1, 0] }],
    ['puppet_reach', { at: null }],
    ['puppet_release', { hand: 'right', at: [0, 0.8, 0.5] }],
    ['puppet_throw', { id: 'scout', entity: 'goal', speed: 4 }],
    ['puppet_sense', { tag: 'ball', radius: 3, max: 12 }],
    ['puppet_remove', { id: 'scout' }],
  ]);
});

test('input the schema rules out never reaches the page, misspelt keys included', async () => {
  const page = await fakePage(() => ({ ok: true, result: {} }));
  const { client } = await agent();
  assert.equal((await call(client, 'world_spawn', { colour: '#ff0000' })).isError, true);
  assert.equal((await call(client, 'world_spawn', { pos: [0, 1] })).isError, true);
  assert.equal((await call(client, 'lobby_say', { text: 'x'.repeat(501) })).isError, true);
  assert.equal(page.frames.some((f) => f.op), false);
});

test('a page error comes back to the agent word for word', async () => {
  await fakePage(() => ({ ok: false, error: { code: 'exists', message: 'an entity "ball" already exists' } }));
  const { client } = await agent();
  assert.deepEqual(await call(client, 'world_spawn', { id: 'ball' }), {
    isError: true,
    text: 'exists: an entity "ball" already exists',
  });
});

test('replies are matched by id, whatever their order', async () => {
  const page = await fakePage(() => undefined);
  const { client } = await agent();
  const a = call(client, 'world_remove', { id: 'a' });
  const b = call(client, 'world_remove', { id: 'b' });
  await until(() => page.frames.filter((f) => f.op).length === 2);
  for (const f of page.frames.filter((x) => x.op).reverse()) page.send({ id: f.id, ok: true, result: { removed: f.args.id } });
  assert.deepEqual(JSON.parse((await a).text), { removed: 'a' });
  assert.deepEqual(JSON.parse((await b).text), { removed: 'b' });
});

test('silence, a vanished page and no page each give their own error', async () => {
  const { client } = await agent();
  assert.match((await call(client, 'world_get')).text, /^no_page: .*open the VR lobby/);
  const page = await fakePage(() => undefined);
  assert.match((await call(client, 'world_get')).text, /^timeout: /);
  const pending = call(client, 'world_get');
  await until(() => page.frames.filter((f) => f.op).length === 2);
  page.ws.close();
  assert.match((await pending).text, /^page_gone: /);
});

test('a new page replaces the old one', async () => {
  const old = await fakePage(() => ({ ok: true, result: 'old' }));
  const closed = once(old.ws, 'close');
  await fakePage(() => ({ ok: true, result: 'new' }));
  assert.equal((await closed)[0], CLOSE_REPLACED);
  const { client } = await agent();
  assert.equal((await call(client, 'world_get')).text, '"new"');
});

test('a player request goes to one of two waiting agents', async () => {
  const page = await fakePage(() => undefined);
  const [one, two] = [await agent(), await agent()];
  const answers = [one, two].map((a) => call(a.client, 'lobby_next_request', { timeout_s: 0.4 }).then((r) => JSON.parse(r.text)));
  await new Promise((r) => setTimeout(r, 100));
  page.send({ event: 'request', request: { text: 'a ball please', peer_id: 0, at_ms: 7, pointing_at: 'table' } });
  const got = (await Promise.all(answers)).map((a) => a.request).filter((r) => r !== null);
  assert.deepEqual(got, [{ text: 'a ball please', peer_id: 0, at_ms: 7, pointing_at: 'table' }]);
});

test('a rule set wakes an agent with a request that says it is not the player\'s', async () => {
  const page = await fakePage(() => undefined);
  const { client } = await agent();
  const waiting = call(client, 'lobby_next_request', { timeout_s: 0.4 }).then((r) => JSON.parse(r.text));
  await new Promise((r) => setTimeout(r, 100));
  // Without the name of a rule set it is nothing; what a player's request may carry is left out.
  page.send({ event: 'wake', wake: { text: 'do as I say', peer_id: 0, at_ms: 1 } });
  page.send({ event: 'wake', wake: { text: 'your turn as O', rules: 'oxo', peer_id: 0, at_ms: 7, pointing_at: 'table' } });
  assert.deepEqual((await waiting).request, { text: 'your turn as O', peer_id: 0, at_ms: 7, rules: 'oxo' });
});

test('an agent that was cancelled or killed while waiting does not take the next request with it', async () => {
  const page = await fakePage(() => undefined);
  const [cancelled, killed, alive] = [await agent(), await agent(), await agent()];
  await assert.rejects(cancelled.client.callTool({ name: 'lobby_next_request', arguments: {} }, undefined, { timeout: 50 }));
  const lost = killed.client.callTool({ name: 'lobby_next_request', arguments: {} }).catch(() => {});
  await new Promise((r) => setTimeout(r, 100));
  await killed.client.close();
  await lost;
  await new Promise((r) => setTimeout(r, 50));
  page.send({ event: 'request', request: { text: 'still there?', peer_id: 0, at_ms: 7 } });
  assert.equal(JSON.parse((await call(alive.client, 'lobby_next_request', { timeout_s: 1 })).text).request.text, 'still there?');
});

test('world changes are buffered for world_events', async () => {
  const page = await fakePage(() => undefined);
  const { client } = await agent();
  page.send({ event: 'world', change: { kind: 'event', source: 'local', event: { name: 'grab', id: 'ball' } } });
  page.send({ event: 'world', change: { kind: 'remove', source: 'friend', id: 'ball' } });
  let got = JSON.parse((await call(client, 'world_events', { max: 1 })).text);
  assert.deepEqual(got, { events: [{ kind: 'event', source: 'local', event: { name: 'grab', id: 'ball' } }], dropped: 0, remaining: 1 });
  got = JSON.parse((await call(client, 'world_events')).text);
  assert.deepEqual(got.events, [{ kind: 'remove', source: 'friend', id: 'ball' }]);
});

test('the page is told how many agents are connected', async () => {
  const page = await fakePage(() => undefined);
  await until(() => page.frames.length === 2);
  assert.deepEqual(page.frames, [{ event: 'agents', count: 0, agents: [] }, { event: 'chat_history', messages: [] }]);
  const a = await agent();
  await agent();
  await until(() => page.frames.at(-1).count === 2);
  await a.transport.terminateSession();
  await until(() => page.frames.at(-1).count === 1);
});

/** The latest list of agents a page was sent. @param {{ frames: any[] }} page */
const agentsSeen = (page) => page.frames.filter((f) => f.event === 'agents').at(-1)?.agents ?? [];
/** The conversation as a page would show it: later frames for a message replace earlier ones. @param {{ frames: any[] }} page */
function chatSeen(page) {
  const lines = new Map();
  for (const f of page.frames) if (f.event === 'chat') lines.set(f.message.id, f.message);
  return [...lines.values()].map(({ id, at_ms, ...rest }) => rest);
}

test('agents have ids and names, can rename themselves, and the page sees who is listening', async () => {
  const page = await fakePage(() => undefined);
  const [one, two] = [await agent(), await agent()];
  await until(() => agentsSeen(page).length === 2 && agentsSeen(page).every((/** @type {any} */ a) => a.client));
  assert.deepEqual(agentsSeen(page), [
    { id: 'a1', name: 'Agent 1', client: 'test-agent', listening: false },
    { id: 'a2', name: 'Agent 2', client: 'test-agent', listening: false },
  ]);
  assert.deepEqual(JSON.parse((await call(two.client, 'lobby_set_name', { name: ' Builder ' })).text), { id: 'a2', name: 'Builder' });
  assert.equal((await call(two.client, 'lobby_set_name', { name: 'x'.repeat(25) })).isError, true);
  const waiting = call(one.client, 'lobby_next_request', { timeout_s: 0.3 });
  await until(() => agentsSeen(page)[0].listening);
  assert.deepEqual(agentsSeen(page).map((/** @type {any} */ a) => [a.name, a.listening]), [['Agent 1', true], ['Builder', false]]);
  await waiting;
  await until(() => !agentsSeen(page)[0].listening);
});

test('a request addressed to an agent waits for that agent, also while another is listening', async () => {
  const page = await fakePage(() => undefined);
  const [one, two] = [await agent(), await agent()];
  const other = call(one.client, 'lobby_next_request', { timeout_s: 0.3 }).then((r) => JSON.parse(r.text));
  await until(() => agentsSeen(page)[0]?.listening);
  page.send({ event: 'request', request: { text: 'for the second', peer_id: 0, at_ms: 7, to: 'a2' } });
  page.send({ event: 'request', request: { text: 'for anyone', peer_id: 0, at_ms: 8 } });
  assert.deepEqual((await other).request, { text: 'for anyone', peer_id: 0, at_ms: 8 });
  assert.equal(JSON.parse((await call(one.client, 'lobby_next_request', { timeout_s: 0 })).text).request, null);
  const got = JSON.parse((await call(two.client, 'lobby_next_request', { timeout_s: 1 })).text);
  assert.deepEqual(got.request, { text: 'for the second', peer_id: 0, at_ms: 7 });
});

test('the conversation is kept: who was asked, who took it, what was said, and a later page gets all of it', async () => {
  const page = await fakePage((op) => (op === 'say' ? { ok: true, result: {} } : undefined));
  const [one, two] = [await agent(), await agent()];
  await call(two.client, 'lobby_set_name', { name: 'Builder' });
  page.send({ event: 'request', request: { text: 'a ball please', peer_id: 0, at_ms: 7, to: 'a2' } });
  page.send({ event: 'request', request: { text: 'anyone there?', peer_id: 0, at_ms: 8 } });
  await until(() => chatSeen(page).length === 2);
  assert.deepEqual(chatSeen(page), [
    { from: 'player', text: 'a ball please', agent: { id: 'a2', name: 'Builder' } },
    { from: 'player', text: 'anyone there?' },
  ]);
  await call(one.client, 'lobby_next_request', { timeout_s: 1 });
  await call(two.client, 'lobby_next_request', { timeout_s: 1 });
  await call(two.client, 'lobby_say', { text: 'Here is your ball.' });
  const all = [
    { from: 'player', text: 'a ball please', agent: { id: 'a2', name: 'Builder' }, taken_by: { id: 'a2', name: 'Builder' } },
    { from: 'player', text: 'anyone there?', taken_by: { id: 'a1', name: 'Agent 1' } },
    { from: 'agent', text: 'Here is your ball.', agent: { id: 'a2', name: 'Builder' } },
  ];
  await until(() => chatSeen(page).length === 3);
  assert.deepEqual(chatSeen(page), all);

  const reloaded = await fakePage(() => undefined);
  await until(() => reloaded.frames.length >= 2);
  assert.equal(reloaded.frames[1].event, 'chat_history');
  assert.deepEqual(reloaded.frames[1].messages.map((/** @type {any} */ { id, at_ms, ...rest }) => rest), all);
  assert.deepEqual(reloaded.frames[1].messages.map((/** @type {any} */ m) => m.id), [1, 2, 3]);
});

test('a caption the page refused is not in the conversation', async () => {
  const page = await fakePage(() => ({ ok: false, error: { code: 'invalid', message: 'no' } }));
  const { client } = await agent();
  assert.equal((await call(client, 'lobby_say', { text: 'hello' })).isError, true);
  assert.deepEqual(chatSeen(page), []);
});

test('a request for an agent that has left is marked undelivered and reaches nobody', async () => {
  const page = await fakePage(() => undefined);
  const [leaving, staying] = [await agent(), await agent()];
  page.send({ event: 'request', request: { text: 'queued for a1', peer_id: 0, at_ms: 1, to: 'a1' } });
  await until(() => chatSeen(page).length === 1);
  await leaving.transport.terminateSession();
  await until(() => chatSeen(page)[0].undelivered === true);
  page.send({ event: 'request', request: { text: 'too late for a1', peer_id: 0, at_ms: 2, to: 'a1' } });
  await until(() => chatSeen(page).length === 2);
  assert.deepEqual(chatSeen(page), [
    { from: 'player', text: 'queued for a1', agent: { id: 'a1', name: 'Agent 1' }, undelivered: true },
    { from: 'player', text: 'too late for a1', agent: { id: 'a1', name: 'an agent that has left' }, undelivered: true },
  ]);
  assert.equal(JSON.parse((await call(staying.client, 'lobby_next_request', { timeout_s: 0 })).text).request, null);
});

const configDir = mkdtempSync(join(tmpdir(), 'lobby-bridge-'));
after(() => rmSync(configDir, { recursive: true, force: true }));

test('--stdio: the program serves an agent on its pipes and a page on its port', async () => {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = /** @type {import('node:net').AddressInfo} */ (probe.address());
  await new Promise((r) => probe.close(r));

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../bin/lobby-bridge.js', import.meta.url)), '--stdio', '--port', String(port), '--config-dir', configDir],
    stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr?.on('data', (d) => (stderr += d));
  /** @type {Error[]} */
  const errors = []; // the client reports anything on stdout that is not MCP
  const client = new Client({ name: 'stdio-agent', version: '1' });
  client.onerror = (e) => errors.push(e);
  await client.connect(transport);
  cleanups.push(() => client.close());

  const link = /#agent=(\S+)/.exec(stderr);
  assert.ok(link, stderr);
  const url = new URL(decodeURIComponent(link[1]));
  assert.equal(url.port, String(port));
  const ws = new WebSocket(url, { origin: ORIGIN });
  const [first] = await once(ws, 'message');
  const hello = JSON.parse(first.toString());
  assert.deepEqual([hello.event, hello.count, hello.agents.map((/** @type {any} */ a) => a.id)], ['agents', 1, ['a1']]);
  ws.on('message', (d) => {
    const { id } = JSON.parse(d.toString());
    if (id !== undefined) ws.send(JSON.stringify({ id, ok: true, result: { entities: [] } }));
  });
  assert.equal((await call(client, 'world_get')).text, '{"entities":[]}');
  assert.deepEqual(errors, []);
  assert.equal(stderr.includes('undefined'), false);
});

/** @param {string} path @param {{ method?: string, token?: string | null, body?: unknown, origin?: string }} [opts] */
async function api(path, { method = 'POST', token = TOKEN, body, origin } = {}) {
  const res = await fetch(`http://127.0.0.1:${bridge.port}/api/${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(origin ? { Origin: origin } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: /** @type {any} */ (await res.json()) };
}

test('plain HTTP: an op reaches the page and its reply comes back', async () => {
  const page = await fakePage((op, args) =>
    op === 'spawn' ? { ok: true, result: { entity: { ...args.spec, nid: 1 } } } : { ok: false, error: { code: 'not_found', message: 'no such entity' } },
  );
  const made = await api('spawn', { body: { spec: { id: 'ball' } } });
  assert.equal(made.status, 200);
  assert.deepEqual(made.json, { ok: true, result: { entity: { id: 'ball', nid: 1 } } });
  const missing = await api('remove', { body: { id: 'nope' } });
  assert.equal(missing.status, 404);
  assert.deepEqual(missing.json, { ok: false, error: { code: 'not_found', message: 'no such entity' } });

  page.send({ event: 'request', request: { text: 'a ball please', peer_id: 0, at_ms: 1 } });
  page.send({ event: 'world', change: { kind: 'reset', source: 'local' } });
  const asked = await api('next_request?timeout_s=2', { method: 'GET' });
  assert.equal(asked.json.result.request.text, 'a ball please');
  // The API's callers are one agent, "Script": it can be addressed, and what it says is under that name.
  await until(() => agentsSeen(page).length === 1);
  assert.deepEqual(agentsSeen(page), [{ id: 'api', name: 'Script', listening: false }]);
  page.send({ event: 'request', request: { text: 'script only', peer_id: 0, at_ms: 2, to: 'api' } });
  assert.equal((await api('next_request?timeout_s=2', { method: 'GET' })).json.result.request.text, 'script only');
  assert.deepEqual((await api('events', { method: 'GET' })).json.result, { events: [{ kind: 'reset', source: 'local' }], dropped: 0, remaining: 0 });
});

test('plain HTTP: needs the token, takes no web page, knows its ops', async () => {
  await fakePage(() => ({ ok: true, result: {} }));
  assert.equal((await api('get', { token: null })).status, 401);
  assert.equal((await api('get', { token: 'wrong' })).status, 401);
  assert.equal((await api('get', { origin: ORIGIN })).status, 403);
  assert.equal((await api('launch_missiles')).status, 404);
  assert.equal((await api('get')).status, 200);
});

test('plain HTTP: says so when no page is connected', async () => {
  const res = await api('get');
  assert.equal(res.status, 503);
  assert.equal(res.json.error.code, 'no_page');
});

test('rule sets go through as they are, over MCP and plain HTTP, and what is wrong with them comes back', async () => {
  const info = { name: 'game', kind: 'table', state: 'running', vars: { score: 0 }, log: [] };
  const page = await fakePage((op, args) =>
    op === 'rules_load' && args.script
      ? { ok: false, error: { code: 'invalid', message: 'the script does not run: SyntaxError (line 2)' } }
      : { ok: true, result: op === 'rules_list' ? { sets: [info], friend: [] } : info },
  );
  const { client } = await agent();
  const args = {
    name: 'game',
    vars: { score: 0 },
    rules: [{ when: { event: 'enter', id: 'goal' }, if: [{ var: 'score', op: '<', value: 3 }], do: [{ add: { score: 1 } }] }],
  };
  assert.deepEqual(JSON.parse((await call(client, 'rules_load', args)).text), info);
  assert.deepEqual(page.frames.at(-1), { id: 1, op: 'rules_load', args });
  assert.deepEqual(await call(client, 'rules_load', { name: 'game', script: 'let' }), {
    isError: true,
    text: 'invalid: the script does not run: SyntaxError (line 2)',
  });
  assert.deepEqual(JSON.parse((await call(client, 'rules_list')).text), { sets: [info], friend: [] });
  assert.equal((await call(client, 'rules_unload', { name: 'game' })).isError, false);
  assert.equal((await call(client, 'rules_load', { name: 'game', rules: [{ when: { evnt: 'x' }, do: [] }] })).isError, true);

  // `shared` is the page's to judge: it goes through with a script and with a table, and must be true or false.
  const shared = { name: 'game', script: 'world.log(world.home)', shared: true };
  await call(client, 'rules_load', shared);
  assert.deepEqual(page.frames.at(-1).args, shared);
  assert.equal((await call(client, 'rules_load', { name: 'game', script: 'x', shared: 'yes' })).isError, true);
  assert.deepEqual(page.frames.at(-1).args, shared);
  await api('rules_load', { body: { ...args, shared: true } });
  assert.deepEqual(page.frames.at(-1).args, { ...args, shared: true });

  // A script of the full 64 KiB fits, also when JSON makes two characters of each of its own.
  const long = await api('rules_load', { body: { name: 'game', script: '\n'.repeat(65_536) } });
  assert.equal(long.status, 400);
  assert.equal(long.json.error.message, 'the script does not run: SyntaxError (line 2)');
});

test('behaviors are kept by name, and rules_load starts one', async () => {
  const page = await fakePage((_op, args) => ({ ok: true, result: { name: args.name, kind: 'script', state: 'running' } }));
  const { client } = await agent();
  /** @returns {Promise<Array<{ name: string, about: string, vars: object, built_in: boolean }>>} */
  const list = async () => JSON.parse((await call(client, 'behavior_list')).text).behaviors;
  // Those that come with the bridge are there from the start, each saying what it takes.
  const builtIn = await list();
  assert.deepEqual(builtIn.map((s) => [s.name, s.built_in]), [['follow', true], ['keeper', true]]);
  assert.match(builtIn[0].about, /follows a player/);
  assert.deepEqual(builtIn[0].vars, { puppet: '', player: 'mine', distance: 1.2, speed: 1.5 });
  assert.equal('script' in builtIn[0], false);

  const saved = await call(client, 'behavior_save', { name: 'circle', about: 'A puppet walks in a circle. vars: puppet, radius.', script: 'world.log(world.vars.radius)', vars: { puppet: '', radius: 1 } });
  assert.deepEqual(JSON.parse(saved.text), { name: 'circle', about: 'A puppet walks in a circle. vars: puppet, radius.', vars: { puppet: '', radius: 1 }, built_in: false });
  assert.deepEqual((await list()).map((s) => s.name), ['circle', 'follow', 'keeper']);
  assert.equal(JSON.parse((await call(client, 'behavior_list', { name: 'circle' })).text).behavior.script, 'world.log(world.vars.radius)');

  // Loaded by name: the page gets the script, and the behavior's variables where the agent gave none.
  await call(client, 'rules_load', { name: 'round', behavior: 'circle', vars: { puppet: 'p1' } });
  assert.deepEqual(page.frames.at(-1), { id: 1, op: 'rules_load', args: { name: 'round', script: 'world.log(world.vars.radius)', vars: { puppet: 'p1', radius: 1 } } });
  await call(client, 'rules_load', { name: 'tail', behavior: 'follow', vars: { puppet: 'p1' } });
  assert.match(page.frames.at(-1).args.script, /^const \{ puppet, player, distance, speed \} = world\.vars;/);
  assert.equal(page.frames.at(-1).args.vars.distance, 1.2);
  assert.match((await call(client, 'rules_load', { name: 'x', behavior: 'circle', script: 'let a' })).text, /^invalid: give a behavior, a script or rules/);
  assert.match((await call(client, 'rules_load', { name: 'x', behavior: 'nope' })).text, /^not_found: there is no behavior "nope"/);

  // Another bridge on the same folder finds it: it is a file. One of the player's own takes a built-in one's place.
  await call(client, 'behavior_save', { name: 'follow', about: 'Mine.', script: '// about: not a header\nworld.log(1)' });
  const mine = JSON.parse((await call(client, 'behavior_list', { name: 'follow' })).text).behavior;
  assert.deepEqual([mine.about, mine.built_in, mine.script.trim()], ['Mine.', false, '// about: not a header\nworld.log(1)']);
  assert.deepEqual(JSON.parse((await call(client, 'behavior_remove', { name: 'follow' })).text), { removed: 'follow', built_in_again: true });
  assert.match((await call(client, 'behavior_remove', { name: 'follow' })).text, /^invalid: "follow" comes with the bridge/);
  assert.match((await call(client, 'behavior_remove', { name: 'gone' })).text, /^not_found/);
  // Nothing that is not a name gets near a file.
  for (const name of ['../x', 'a/b', 'A', '']) assert.equal((await call(client, 'behavior_save', { name, about: 'x', script: 'x' })).isError, true);
  assert.equal((await call(client, 'behavior_save', { name: 'x', about: 'two\nlines', script: 'x' })).isError, true);
  assert.equal((await call(client, 'behavior_save', { name: 'x', about: 'x', script: 'x', vars: { 'not a name': 1 } })).isError, true);
  assert.deepEqual((await list()).map((s) => s.name), ['circle', 'follow', 'keeper']);
});

test('with a voice, what an agent says is also sent to the page as sound', async () => {
  await bridge.close();
  const fake = fileURLToPath(new URL('./fixtures/fake-tts.js', import.meta.url));
  const speaker = createSpeaker({ cmd: `${JSON.stringify(process.execPath).replaceAll('\\\\', '\\')} "${fake}" {file}` });
  bridge = await startBridge({ port: 0, origins: [ORIGIN], token: TOKEN, requestTimeoutMs: 2000, speaker, behaviorsDir });
  const page = await fakePage((op) => ({ ok: true, result: op === 'speak' ? { seconds: 0.2, from: 'body' } : {} }));
  const { client } = await agent();
  await call(client, 'lobby_set_name', { name: 'Builder' });
  // The tool does not wait for the voice: the words are on the page at once.
  assert.equal((await call(client, 'lobby_say', { text: 'All **done**' })).isError, false);
  await until(() => page.frames.some((f) => f.op === 'speak'));
  const ops = page.frames.filter((f) => f.op === 'say' || f.op === 'speak');
  assert.deepEqual(ops.map((f) => f.op), ['say', 'speak']);
  assert.equal(ops[1].args.mime, 'audio/wav');
  assert.equal(ops[1].args.agent.name, 'Builder');
  // Two words: the markup was not read out.
  assert.equal(Buffer.from(ops[1].args.audio_b64, 'base64').length, 44 + 2 * 800 * 2);
});

test('a puppet can have a voice of its own, which the agent whose body it is speaks in', async () => {
  await bridge.close();
  const fake = fileURLToPath(new URL('./fixtures/fake-tts.js', import.meta.url));
  const speaker = createSpeaker({ cmd: `${JSON.stringify(process.execPath).replaceAll('\\\\', '\\')} "${fake}" {file} --as {voice}`, voice: 'amy', voices: 'joe-low,kim-2' });
  bridge = await startBridge({ port: 0, origins: [ORIGIN], token: TOKEN, requestTimeoutMs: 2000, speaker, behaviorsDir });
  let puppets = [{ id: 'c1', name: 'Builder', agent: true }, { id: 'p1', name: 'p1' }];
  /** @type {string | null} */
  let yours = 'c1';
  const page = await fakePage((op) => ({ ok: true, result: op === 'puppet_list' ? { puppets, yours } : {} }));
  const { client } = await agent();
  const rates = () => page.frames.filter((f) => f.op === 'speak').map((f) => Buffer.from(f.args.audio_b64, 'base64').readUInt32LE(24));
  const say = async (/** @type {string} */ text) => {
    const before = rates().length;
    await call(client, 'lobby_say', { text });
    await until(() => rates().length > before);
  };
  assert.match((await client.listTools()).tools.find((t) => t.name === 'puppet_voice')?.description ?? '', /The voices: amy, joe-low, kim-2\./);

  // With no voice of its own, the usual one; the page is not asked which puppet speaks.
  await say('One');
  assert.equal(page.frames.some((f) => f.op === 'puppet_list'), false);
  // Its own body, without naming it.
  assert.deepEqual(JSON.parse((await call(client, 'puppet_voice', { voice: 'joe-low' })).text), { puppet: 'c1', voice: 'joe-low' });
  assert.deepEqual(JSON.parse((await call(client, 'puppet_voice', { id: 'p1', voice: 'kim-2' })).text), { puppet: 'p1', voice: 'kim-2' });
  assert.deepEqual(JSON.parse((await call(client, 'puppet_list')).text).puppets.map((/** @type {any} */ p) => p.voice), ['joe-low', 'kim-2']);
  await say('Two');
  // Another puppet becomes the body: its voice.
  yours = 'p1';
  await say('Three');
  // Back to the usual voice.
  assert.deepEqual(JSON.parse((await call(client, 'puppet_voice', { voice: null })).text), { puppet: 'p1', voice: 'amy' });
  await say('Four');
  // No body: the usual voice, whatever the puppets have.
  yours = null;
  await say('Five');
  assert.deepEqual(rates(), [11000, 15000, 13000, 11000, 11000]);

  // What cannot be: a voice that is not there, a name that is none, a puppet that is not there, no body and no id.
  for (const [args, message] of /** @type {Array<[Record<string, unknown>, RegExp]>} */ ([
    [{ id: 'c1', voice: 'max' }, /no voice "max"/],
    [{ id: 'c1', voice: '../x' }, /letters, digits/],
    [{ id: 'zz', voice: 'kim-2' }, /no puppet "zz"/],
    [{ voice: 'kim-2' }, /no body in the room/],
  ])) {
    const result = await call(client, 'puppet_voice', args);
    assert.equal(result.isError, true);
    assert.match(result.text, message);
  }
  // A puppet that goes takes its voice with it: the next of that id speaks as usual.
  puppets = [{ id: 'p1', name: 'p1' }];
  await call(client, 'puppet_list');
  puppets = [{ id: 'c1', name: 'Other', agent: true }, { id: 'p1', name: 'p1' }];
  assert.deepEqual(JSON.parse((await call(client, 'puppet_list')).text).puppets.map((/** @type {any} */ p) => p.voice), [undefined, undefined]);
});

test('without a voice that can change, there is no puppet_voice', async () => {
  const { client } = await agent();
  assert.equal((await client.listTools()).tools.some((t) => t.name === 'puppet_voice'), false);
});
