import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { normalizeRelayAgent, startAcpRelay } from '../src/acp/relay.js';
import { startBridge } from '../src/bridge.js';

const ORIGIN = 'http://localhost:5173';
const PAGE_TOKEN = 'page-tok';
const RELAY_TOKEN = 'relay-secret-token-value-123456';
const MOCK = fileURLToPath(new URL('./fixtures/acp-mock-agent.js', import.meta.url));

/** @type {string[]} */
const temps = [];
/** @type {Array<() => unknown>} */
let cleanups = [];
afterEach(async () => {
  for (const fn of cleanups.reverse()) await fn();
  cleanups = [];
});
after(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

/** @param {() => unknown} ready @param {string} what */
async function until(ready, what) {
  const deadline = Date.now() + 10_000;
  while (!ready()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** @param {{ port: number }} bridge */
async function openPage(bridge) {
  const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}/page?token=${PAGE_TOKEN}`, { origin: ORIGIN });
  /** @type {any[]} */
  const frames = [];
  /** @type {string[]} */
  const ops = [];
  ws.on('message', (data) => {
    const msg = JSON.parse(data.toString());
    frames.push(msg);
    if (msg.op === undefined) return;
    ops.push(msg.op);
    ws.send(JSON.stringify({ id: msg.id, ok: true, result: msg.op === 'spawn' ? { entity: { id: 'ball' } } : {} }));
  });
  await once(ws, 'message');
  const of = (/** @type {string} */ event) => frames.filter((f) => f.event === event);
  const last = (/** @type {string} */ event) => of(event).at(-1);
  return {
    ws, frames, ops, of, last,
    status: () => last('agent')?.agent.status,
    idle: () => until(() => last('agent')?.agent.status === 'idle', 'relay agent idle'),
    send: (/** @type {object} */ msg) => ws.send(JSON.stringify(msg)),
    async turn(/** @type {string} */ text) {
      const before = of('agent_reply').filter((f) => f.done).length;
      ws.send(JSON.stringify({ event: 'request', request: { text, peer_id: 1, at_ms: 1 } }));
      await until(() => of('agent_reply').filter((f) => f.done).length > before && last('agent')?.agent.status === 'idle', `turn ${text}`);
      return of('agent_reply').filter((f) => f.done).at(-1);
    },
    close: () => {
      ws.close();
      return once(ws, 'close');
    },
  };
}

test('relay profiles isolate OpenCode by catalog id or launch command, others stay as they are', () => {
  assert.equal(normalizeRelayAgent({ id: 'opencode', command: 'opencode acp' }).isolate, 'opencode');
  assert.equal(normalizeRelayAgent({ id: 'custom-oc', command: 'npx -y opencode-ai acp' }).isolate, 'opencode');
  assert.equal(normalizeRelayAgent({ id: 'pi', command: 'pi-acp' }).isolate, undefined);
});

test('acp-relay requires bearer token and lists agents on /info', async () => {
  const base = mkdtempSync(join(tmpdir(), 'relay-info-'));
  temps.push(base);
  const relay = await startAcpRelay({
    host: '127.0.0.1',
    port: 0,
    key: RELAY_TOKEN,
    workspaceDir: join(base, 'relay-ws'),
    agents: [{ id: 'mock-http', label: 'Mock HTTP', command: `"${process.execPath}" "${MOCK}" --http` }],
  });
  cleanups.push(() => relay.close());

  const denied = await fetch(`http://127.0.0.1:${relay.port}/info`);
  assert.equal(denied.status, 401);

  const ok = await fetch(`http://127.0.0.1:${relay.port}/info`, { headers: { Authorization: `Bearer ${RELAY_TOKEN}` } });
  assert.equal(ok.status, 200);
  const body = /** @type {any} */ (await ok.json());
  assert.equal(body.ok, true);
  assert.equal(body.agents[0].id, 'mock-http');
});

test('acp-relay multiplexes HTTP-MCP and stdio-MCP agents, syncs edits immediately before ui_check, and pushes Undo back', async () => {
  const base = mkdtempSync(join(tmpdir(), 'relay-e2e-'));
  temps.push(base);
  const relayWs = join(base, 'relay-ws');
  const bridgeWs = join(base, 'bridge-ws');
  const relay = await startAcpRelay({
    host: '127.0.0.1',
    port: 0,
    key: RELAY_TOKEN,
    workspaceDir: relayWs,
    agents: [
      { id: 'mock-http', label: 'Mock HTTP', command: `"${process.execPath}" "${MOCK}" --http --models m1,m2 --efforts low,high`, env: { NODE_TEST_CONTEXT: '' } },
      { id: 'mock-stdio', label: 'Mock Stdio', command: `"${process.execPath}" "${MOCK}"`, env: { NODE_TEST_CONTEXT: '' } },
    ],
  });
  cleanups.push(() => relay.close());

  const bridge = await startBridge({
    port: 0,
    origins: [ORIGIN],
    token: PAGE_TOKEN,
    requestTimeoutMs: 2000,
    acp: {
      workspaceDir: bridgeWs,
      defaultProvider: 'r-http',
      providers: [
        { id: 'r-http', name: 'Relay HTTP', transport: 'relay', url: `ws://127.0.0.1:${relay.port}/acp`, token: RELAY_TOKEN, agent: 'mock-http', allowAutoMode: false, autoAllowEdits: true, askRoomTools: false },
        { id: 'r-stdio', name: 'Relay Stdio', transport: 'relay', url: `ws://127.0.0.1:${relay.port}/acp`, token: RELAY_TOKEN, agent: 'mock-stdio', allowAutoMode: false, autoAllowEdits: true, askRoomTools: false },
      ],
    },
  });
  cleanups.push(() => bridge.close());

  const page = await openPage(bridge);
  cleanups.push(() => page.close());
  await page.idle();

  // Model & effort exposed over relay.
  assert.equal(page.last('agent').agent.model.current, 'm1');
  assert.equal(page.last('agent').agent.effort.current, 'low');

  // Agent edits a widget locally on the relay workspace and immediately calls ui_check (proving sync_flush).
  const widgetJson = JSON.stringify({ title: 'relay', root: { type: 'label', text: 'HI' } });
  const r1 = await page.turn(`edit:ui/widgets/hi.json:${widgetJson}\nmcp:ui_check:{}\nmcp:world_spawn:{"id":"ball","shape":{"kind":"sphere","size":[0.1]}}`);
  assert.match(r1.text, /"ok":true/);
  assert.match(r1.text, /"id":"hi"/);
  assert.ok(page.ops.includes('spawn'));
  assert.ok(existsSync(join(bridgeWs, 'ui', 'widgets', 'hi.json')));

  // Undo on the bridge pushes the deletion back to the relay workspace.
  page.send({ event: 'change_action', action: 'undo' });
  await until(() => !existsSync(join(bridgeWs, 'ui', 'widgets', 'hi.json')), 'bridge undo');
  await until(() => !existsSync(join(relayWs, 'ui', 'widgets', 'hi.json')), 'relay undo sync');

  // Switch to the stdio-MCP-only agent (like pi-acp) over the SAME relay WebSocket.
  page.send({ event: 'provider_select', id: 'r-stdio' });
  await until(() => page.last('agent')?.agent.provider_id === 'r-stdio' && page.status() === 'idle', 'stdio relay ready');
  const r2 = await page.turn('mcp:world_spawn:{"id":"cube","shape":{"kind":"box","size":[0.2,0.2,0.2]}}\nmcp:ui_check:{}');
  assert.match(r2.text, /world_spawn ->/);
  assert.match(r2.text, /ui_check ->/);
  assert.equal(readFileSync(join(relayWs, 'AGENTS.md'), 'utf8').startsWith('# Your panel'), true);
});
