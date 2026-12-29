#!/usr/bin/env node
/**
 * Checks the Rust bridge's hosted agent from a real Chromium page, over `/v2/page`: the handshake
 * with the token as a subprotocol and the page's Origin, a turn of the agent, its panel tools, and
 * the refusal of a page with a wrong token. The agent is the bridge's stand-in (`acp_mock_agent`),
 * so nothing is sent to a model. It speaks the protocol itself; `check-bridge-lobby.mjs` drives the real
 * lobby page.
 *
 *   node scripts/check-bridge-page.mjs
 *
 * Builds `../bridge` with cargo first. It needs Playwright and its Chromium, which are not
 * dependencies of this package: set PLAYWRIGHT to the path of an installed `playwright` package if
 * it is not found. Port 5173 has to be free (PORT for another of the bridge's allowed origins).
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';

const PORT = Number(process.env.PORT ?? 5173);
const workspace = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bridge');
const exe = process.platform === 'win32' ? '.exe' : '';

const require = createRequire(import.meta.url);
let playwright;
try {
  playwright = require(process.env.PLAYWRIGHT ?? 'playwright');
} catch {
  console.error('Playwright was not found. Set PLAYWRIGHT to the path of an installed "playwright" package.');
  process.exit(2);
}

execFileSync('cargo', ['build', '-q', '-p', 'vr-lobby-bridge', '--features', 'mock-agent', '--bins'], {
  cwd: workspace,
  stdio: 'inherit',
});
const bin = (name) => join(process.env.CARGO_TARGET_DIR ?? join(workspace, 'target'), 'debug', `${name}${exe}`);

const dir = mkdtempSync(join(tmpdir(), 'bridge-page-'));
const command = `"${bin('acp_mock_agent')}" --http --sessions "${join(dir, 'sessions.json')}"`;
writeFileSync(
  join(dir, 'config.toml'),
  `schema_version = 1\n[[providers]]\nid = "mock"\nname = "Stand-in"\ncommand = '''${command}'''\n`,
);
const bridge = spawn(bin('vr-lobby-bridge'), ['--config-dir', dir, 'serve', '--bind', '127.0.0.1:0'], {
  stdio: ['ignore', 'ignore', 'pipe'],
});
let log = '';
const port = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`the bridge did not start:\n${log}`)), 20_000);
  bridge.stderr.on('data', (chunk) => {
    log += chunk;
    const found = /http:\/\/127\.0\.0\.1:(\d+)\/mcp/.exec(log);
    if (found) {
      clearTimeout(timer);
      resolve(Number(found[1]));
    }
  });
  bridge.on('exit', (code) => reject(new Error(`the bridge ended with ${code}:\n${log}`)));
});
const token = readFileSync(join(dir, 'token'), 'utf8').trim();

const vite = await createViteServer({ server: { port: PORT, strictPort: true }, logLevel: 'error' });
let browser;
try {
  await vite.listen();
  browser = await playwright.chromium.launch();
  const page = await browser.newPage();
  page.on('console', (message) => console.log(message.text()));
  await page.goto(`http://localhost:${PORT}/`);
  await page.evaluate(
    async ({ url, token }) => {
      const check = (ok, what) => {
        if (!ok) throw new Error(`failed: ${what}`);
        console.log(`ok: ${what}`);
      };

      const refused = new WebSocket(url, ['token', 'x'.repeat(43)]);
      const code = await new Promise((done) => {
        refused.onopen = () => refused.send(JSON.stringify({ type: 'sys.hello', protocol_version: 2, client_kind: 'web' }));
        refused.onclose = (event) => done(event.code);
      });
      check(code === 4401, `a wrong token is closed with 4401 (got ${code})`);

      const socket = new WebSocket(url, ['token', token]);
      const frames = [];
      let wake = () => {};
      socket.onmessage = (event) => {
        const frame = JSON.parse(event.data);
        if (frame.type === 'sys.op') {
          const result = frame.op === 'ui_screenshot' ? { mime: 'image/png', data_b64: 'aGk=', width: 1, height: 1 } : {};
          socket.send(JSON.stringify({ type: 'sys.result', id: frame.id, ok: true, result }));
          return;
        }
        frames.push(frame);
        wake();
      };
      const next = async (what, wanted) => {
        const until = Date.now() + 15_000;
        for (;;) {
          const at = frames.findIndex(wanted);
          if (at >= 0) return frames.splice(0, at + 1).at(-1);
          if (Date.now() > until) throw new Error(`no ${what}`);
          await new Promise((done) => {
            wake = done;
            setTimeout(done, 100);
          });
        }
      };
      const send = (frame) => socket.send(JSON.stringify(frame));
      const idle = () => next('idle agent', (f) => f.type === 'acp.agent' && f.agent.status === 'idle');
      const ask = async (text) => {
        send({ type: 'acp.request', request: { text, peer_id: 0, at_ms: Date.now() } });
        const reply = await next('answer', (f) => f.type === 'acp.reply' && f.done && f.stop);
        await idle();
        return reply.text;
      };

      await new Promise((done, fail) => {
        socket.onopen = done;
        socket.onerror = () => fail(new Error('the socket did not open'));
      });
      check(socket.protocol === 'token', 'the subprotocol is taken');
      send({ type: 'sys.hello', protocol_version: 2, client_kind: 'web' });
      const welcome = await next('welcome', (f) => f.type === 'sys.welcome');
      check(welcome.capabilities.includes('hosted_agent'), 'the welcome names a hosted agent');
      const providers = await next('providers', (f) => f.type === 'acp.providers');
      check(providers.active === 'mock', 'the provider is listed');
      await idle();
      check((await ask('say:hello from the browser')) === 'hello from the browser', 'a turn is answered');

      send({
        type: 'acp.request',
        request: { text: 'mcp:ui_put_widget:{"id":"w","doc":{"root":{"type":"text","text":"Built in a browser check"}}}', peer_id: 0, at_ms: Date.now() },
      });
      const panel = await next('panel', (f) => f.type === 'ui.panel' && f.panel?.widgets?.some((w) => w.id === 'w'));
      check(JSON.stringify(panel.panel).includes('Built in a browser check'), 'the agent put a widget on the panel');
      const change = await next('change', (f) => f.type === 'ui.change' && f.change);
      check(change.change.label.length > 0, `the change is offered: ${change.change.label}`);
      await idle();
      send({ type: 'ui.change_action', action: 'undo' });
      await next('undone panel', (f) => f.type === 'ui.panel' && f.panel === null);
      check(true, 'undo takes it away again');
      socket.close();
    },
    { url: `ws://127.0.0.1:${port}/v2/page`, token },
  );
  console.log('the page check passed');
} catch (error) {
  console.error(error.message);
  console.error(log);
  process.exitCode = 1;
} finally {
  await browser?.close();
  await vite.close();
  bridge.kill();
  await new Promise((done) => (bridge.exitCode === null ? bridge.once('exit', done) : done()));
  rmSync(dir, { recursive: true, force: true });
}
