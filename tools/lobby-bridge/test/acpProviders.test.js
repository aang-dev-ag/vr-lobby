import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { startBridge } from '../src/bridge.js';
import { createStdioTransport } from '../src/acp/transport.js';

const ORIGIN = 'http://localhost:5173';
const TOKEN = 'test-token';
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
  const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}/page?token=${TOKEN}`, { origin: ORIGIN });
  /** @type {any[]} */
  const frames = [];
  ws.on('message', (data) => {
    const msg = JSON.parse(data.toString());
    frames.push(msg);
    if (msg.op !== undefined) ws.send(JSON.stringify({ id: msg.id, ok: true, result: {} }));
  });
  await once(ws, 'message');
  const of = (/** @type {string} */ event) => frames.filter((f) => f.event === event);
  const last = (/** @type {string} */ event) => of(event).at(-1);
  return {
    ws, frames, of, last,
    status: () => last('agent')?.agent.status,
    send: (/** @type {object} */ msg) => ws.send(JSON.stringify(msg)),
    idle: () => until(() => last('agent')?.agent.status === 'idle', 'agent idle'),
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

test('multi-provider switching isolates sessions and chat history while sharing the panel, and changes model/effort', async () => {
  const base = mkdtempSync(join(tmpdir(), 'acp-providers-'));
  temps.push(base);
  const dir = join(base, 'agent');
  const sessA = join(base, 'mock-a.json');
  const sessB = join(base, 'mock-b.json');

  const bridge = await startBridge({
    port: 0,
    origins: [ORIGIN],
    token: TOKEN,
    requestTimeoutMs: 1000,
    acp: {
      workspaceDir: dir,
      stripEnv: ['NODE_TEST_CONTEXT'],
      defaultProvider: 'alpha',
      providers: [
        {
          id: 'alpha',
          name: 'Alpha',
          transport: 'stdio',
          command: `"${process.execPath}" "${MOCK}" --http --sessions "${sessA}" --models m1,m2,m3 --efforts low,high,max`,
          model: 'm2',
          effort: 'high',
          models: ['m2', 'm3'],
          allowAutoMode: false,
          autoAllowEdits: true,
          askRoomTools: false,
        },
        {
          id: 'beta',
          name: 'Beta',
          transport: 'stdio',
          command: `"${process.execPath}" "${MOCK}" --http --sessions "${sessB}" --models b1,b2`,
          allowAutoMode: false,
          autoAllowEdits: true,
          askRoomTools: false,
        },
      ],
    },
  });
  cleanups.push(() => bridge.close());

  const page = await openPage(bridge);
  cleanups.push(() => page.close());
  await page.idle();

  assert.equal(page.last('providers').active, 'alpha');
  assert.deepEqual(page.last('providers').providers.map((/** @type {any} */ p) => p.id), ['alpha', 'beta']);
  assert.equal(page.last('agent').agent.provider_id, 'alpha');
  // Curated model filter applied and defaults applied at startup.
  assert.equal(page.last('agent').agent.model.current, 'm2');
  assert.deepEqual(page.last('agent').agent.model.options.map((/** @type {any} */ o) => o.value), ['m2', 'm3']);
  assert.equal(page.last('agent').agent.effort.current, 'high');

  // Switch model and effort over agent_config.
  page.send({ event: 'agent_config', kind: 'model', value: 'm3' });
  await until(() => page.last('agent').agent.model.current === 'm3', 'model m3');
  page.send({ event: 'agent_config', kind: 'effort', value: 'max' });
  await until(() => page.last('agent').agent.effort.current === 'max', 'effort max');

  // Write a widget and send a message in Alpha's conversation.
  const replyA = await page.turn('config\nsay:from alpha\nwrite:ui/widgets/shared.json:{"root":{"type":"label","text":"SHARED"}}');
  assert.match(replyA.text, /model=m3 effort=max/);
  assert.ok(existsSync(join(dir, '.session.alpha.json')));
  assert.equal(page.last('ui').panel.widgets[0].id, 'shared');

  // Switch to Beta: fresh isolated chat_history, shared panel retained.
  const historiesBefore = page.of('chat_history').length;
  page.send({ event: 'provider_select', id: 'beta' });
  await until(() => page.of('chat_history').length > historiesBefore, 'beta chat_history');
  assert.deepEqual(page.last('chat_history').messages, []);
  await until(() => page.last('agent')?.agent.provider_id === 'beta' && page.status() === 'idle', 'beta idle');
  assert.equal(page.last('ui').panel.widgets[0].id, 'shared');
  const replyB = await page.turn('say:from beta');
  assert.equal(replyB.text, 'from beta');
  assert.ok(existsSync(join(dir, '.session.beta.json')));

  // Switch back to Alpha: Alpha's chat history comes back and overridden model/effort re-apply.
  const historiesBeforeBack = page.of('chat_history').length;
  page.send({ event: 'provider_select', id: 'alpha' });
  await until(() => page.of('chat_history').length > historiesBeforeBack, 'alpha chat_history restored');
  assert.ok(page.last('chat_history').messages.some((/** @type {any} */ m) => /from alpha/.test(m.text)));
  assert.ok(!page.last('chat_history').messages.some((/** @type {any} */ m) => /from beta/.test(m.text)));
  await until(() => page.last('agent')?.agent.provider_id === 'alpha' && page.status() === 'idle', 'alpha idle again');
  assert.equal(page.last('agent').agent.model.current, 'm3');
  assert.equal(page.last('agent').agent.effort.current, 'max');
  assert.equal(readFileSync(join(dir, 'ui', 'widgets', 'shared.json'), 'utf8').includes('SHARED'), true);
});

test('generic ws transport connects to a standard ACP WebSocket server with bearer auth', async () => {
  const base = mkdtempSync(join(tmpdir(), 'acp-ws-'));
  temps.push(base);
  const wsToken = 'ws-bearer-secret';
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(wss, 'listening');
  const wsPort = /** @type {import('node:net').AddressInfo} */ (wss.address()).port;
  cleanups.push(() => new Promise((r) => wss.close(() => r(undefined))));

  wss.on('connection', async (socket, req) => {
    if (req.headers.authorization !== `Bearer ${wsToken}`) {
      socket.close(4401, 'unauthorized');
      return;
    }
    const stdio = await createStdioTransport({
      command: `"${process.execPath}" "${MOCK}" --http --models w1,w2`,
      cwd: base,
      stripEnv: ['NODE_TEST_CONTEXT'],
    });
    const writer = stdio.writable.getWriter();
    const reader = stdio.readable.getReader();
    socket.on('message', (data) => {
      void writer.write(JSON.parse(data.toString()));
    });
    socket.on('close', () => {
      void stdio.close();
    });
    void (async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(value));
      }
    })();
  });

  writeFileSync(join(base, 'sentinel.txt'), 'ok');
  const bridge = await startBridge({
    port: 0,
    origins: [ORIGIN],
    token: TOKEN,
    requestTimeoutMs: 1000,
    acp: {
      workspaceDir: join(base, 'agent'),
      stripEnv: ['NODE_TEST_CONTEXT'],
      defaultProvider: 'ws-mock',
      providers: [
        { id: 'ws-mock', name: 'WS Mock', transport: 'ws', url: `ws://127.0.0.1:${wsPort}`, token: wsToken, allowAutoMode: false, autoAllowEdits: true, askRoomTools: false },
      ],
    },
  });
  cleanups.push(() => bridge.close());

  const page = await openPage(bridge);
  cleanups.push(() => page.close());
  await page.idle();
  assert.equal(page.last('agent').agent.model.current, 'w1');
  const reply = await page.turn('say:hello over ws');
  assert.equal(reply.text, 'hello over ws');
});
