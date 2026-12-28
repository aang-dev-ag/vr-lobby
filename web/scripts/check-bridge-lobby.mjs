#!/usr/bin/env node
/**
 * Checks the lobby page itself against the Rust bridge in a real Chromium: it is paired by its link,
 * the hosted agent answers a typed request and a spoken one (written down over `/v1/listen`), a
 * forwarded screen is shown, and all of it comes back after the bridge is restarted. The agent, the
 * speech server and the Moonlight sidecar are stand-ins: nothing is sent to a model.
 *
 *   node scripts/check-bridge-lobby.mjs
 *
 * Builds `../bridge` with cargo first. It needs ffmpeg with libx264, and Playwright with its Chromium,
 * which are not dependencies of this package: set PLAYWRIGHT to the path of an installed `playwright`
 * package if it is not found. Port 5173 has to be free (PORT for another of the bridge's allowed
 * origins).
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createRequire } from 'node:module';
import { createServer as createNetServer } from 'node:net';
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

const listening = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

// The speech server: whatever it is sent, the player said this.
const SPOKEN = 'say:hello from my voice';
const speech = createHttpServer((request, response) => {
  request.resume();
  request.on('end', () => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ text: SPOKEN }));
  });
});
const speechPort = await listening(speech);

// A fixed port, so that a restarted bridge is where the page left it.
const probe = createNetServer();
const port = await listening(probe);
await new Promise((done) => probe.close(done));

const dir = mkdtempSync(join(tmpdir(), 'bridge-lobby-'));
const stream = join(dir, 'screen.h264');
execFileSync('ffmpeg', [
  '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', '-t', '2',
  '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-profile:v', 'high', '-tune', 'zerolatency',
  '-x264-params', 'keyint=30', '-f', 'h264', stream,
]);
const command = `"${bin('acp_mock_agent')}" --http --sessions "${join(dir, 'sessions.json')}"`;
writeFileSync(
  join(dir, 'config.toml'),
  [
    'schema_version = 1',
    '[stt]',
    'protocol = "openai-batch"',
    `url = "http://127.0.0.1:${speechPort}/v1/audio/transcriptions"`,
    '[[providers]]',
    'id = "mock"',
    'name = "Stand-in"',
    `command = '''${command}'''`,
    '[[video.sources]]',
    'id = "screen"',
    'label = "Test screen"',
    'host = "mock.local"',
    '',
  ].join('\n'),
);

let log = '';
async function startBridge() {
  const bridge = spawn(bin('vr-lobby-bridge'), ['--config-dir', dir, 'serve', '--bind', `127.0.0.1:${port}`], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, VR_LOBBY_BRIDGE_SIDECAR: bin('moonlight_mock_sidecar'), VR_LOBBY_MOCK_H264: stream },
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the bridge did not start:\n${log}`)), 20_000);
    bridge.stderr.on('data', (chunk) => {
      log += chunk;
      if (String(chunk).includes(`http://127.0.0.1:${port}/mcp`)) {
        clearTimeout(timer);
        resolve();
      }
    });
    bridge.once('exit', (code) => reject(new Error(`the bridge ended with ${code}:\n${log}`)));
  });
  return bridge;
}
const stopBridge = (bridge) =>
  new Promise((done) => {
    if (bridge.exitCode !== null) return done();
    bridge.once('exit', done);
    bridge.kill();
  });

let bridge = await startBridge();
const token = readFileSync(join(dir, 'token'), 'utf8').trim();
const vite = await createViteServer({ server: { port: PORT, strictPort: true }, logLevel: 'error' });
let browser;
try {
  await vite.listen();
  browser = await playwright.chromium.launch({
    channel: 'chromium',
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
  });
  const context = await browser.newContext({ permissions: ['microphone'] });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  const check = (ok, what) => {
    if (!ok) throw new Error(`failed: ${what}`);
    console.log(`ok: ${what}`);
  };
  const diag = () => page.evaluate(() => window.__vrLobbyDiag().world);
  const until = async (what, probeDiag, ms = 20_000) => {
    const end = Date.now() + ms;
    let last;
    for (;;) {
      last = await diag();
      if (probeDiag(last)) return console.log(`ok: ${what}`);
      if (Date.now() > end) throw new Error(`failed: ${what}; the page has ${JSON.stringify(last).slice(0, 1500)}`);
      await page.waitForTimeout(100);
    }
  };
  const said = (text, from) => (world) => world.chat.messages.some((m) => m.from === from && m.text === text);
  const idle = (world) => world.hosted.agent?.status === 'idle';

  const link = `ws://127.0.0.1:${port}/v2/page?token=${token}`;
  await page.goto(`http://localhost:${PORT}/#agent=${encodeURIComponent(link)}`);
  check(!page.url().includes('token'), 'the pairing link is taken out of the address');
  await page.click('#btn-ai-toggle');
  await until('the page is connected, with the hosted agent', (w) => w.link.state === 'connected' && idle(w));

  await page.fill('#ai-request', 'say:hello from typing');
  await page.press('#ai-request', 'Enter');
  await until('a typed request is answered', said('hello from typing', 'agent'));
  await until('and the agent is idle again', idle);

  const talk = await page.locator('#btn-ai-talk').boundingBox();
  await page.mouse.move(talk.x + talk.width / 2, talk.y + talk.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(2500);
  await page.mouse.up();
  await until('what was spoken reaches the agent as speech', (w) =>
    w.chat.messages.some((m) => m.from === 'player' && m.text === SPOKEN && m.spoken));
  await until('and is answered', said('hello from my voice', 'agent'));

  await until('the screen of the bridge is offered', (w) => w.video.sources.includes('screen'));
  await page.click('#ai-video-list button');
  await until('it is shown', (w) => w.video.shown);
  check((await page.textContent('#ai-video-list button')) === 'Hide Test screen', 'its button hides it');

  await stopBridge(bridge);
  await until('the screen goes with the bridge', (w) => w.link.state !== 'connected' && !w.video.shown);
  bridge = await startBridge();
  await until('the page comes back to the restarted bridge', (w) => w.link.state === 'connected', 40_000);
  await until('and shows the screen again', (w) => w.video.shown, 30_000);
  await page.click('#ai-video-list button');
  await until('which ends on request', (w) => !w.video.shown && w.video.wanted === null);

  await page.click('#btn-ai-toggle');
  await until('turning the agent off closes the link', (w) => w.link.state === 'off');
  check(errors.length === 0, `no errors on the page ${errors.join('; ')}`);
  console.log('the lobby check passed');
} catch (error) {
  console.error(error.message);
  console.error(log.slice(-4000));
  process.exitCode = 1;
} finally {
  await browser?.close();
  await vite.close();
  await stopBridge(bridge);
  speech.close();
  rmSync(dir, { recursive: true, force: true });
}
