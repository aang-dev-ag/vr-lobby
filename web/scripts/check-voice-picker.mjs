#!/usr/bin/env node
/**
 * Checks the Voices window against the Rust bridge in a real Chromium: the page lists the voices the
 * bridge offers, a press plays a sample from the agent's puppet, the voice that is kept reaches the
 * bridge, an agent then speaks in it, and the choice comes back after a reload of the page and after
 * a restart of the bridge. The agent and the speech program are stand-ins: nothing is sent to a model
 * and no speech engine is used, so this says nothing of how a voice sounds.
 *
 *   node scripts/check-voice-picker.mjs
 *
 * Builds `../bridge` with cargo first. It needs Playwright, which is not a dependency of this
 * package: set PLAYWRIGHT to the path of an installed `playwright` or `playwright-core` package, and
 * CHROME to a Chromium if Playwright's own is not installed. Port 5173 has to be free (PORT for
 * another of the bridge's allowed origins).
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

execFileSync('cargo', ['build', '-q', '-p', 'vr-lobby-bridge', '--features', 'mock-agent', '--bins'], { cwd: workspace, stdio: 'inherit' });
const bin = (name) => join(process.env.CARGO_TARGET_DIR ?? join(workspace, 'target'), 'debug', `${name}${exe}`);

const probe = createNetServer();
const port = await new Promise((resolve) => probe.listen(0, '127.0.0.1', () => resolve(probe.address().port)));
await new Promise((done) => probe.close(done));

const dir = mkdtempSync(join(process.env.SCRATCH ?? tmpdir(), 'voice-picker-'));
const slash = (path) => path.replaceAll('\\', '/');
// The speech program: half a second of a tone as a WAV, and a line in a log of which voice said what.
const said = join(dir, 'said.log');
const program = join(dir, 'speak.mjs');
writeFileSync(
  program,
  `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const [, , file, voice] = process.argv;
const rate = 8000, n = rate / 2, data = Buffer.alloc(n * 2);
for (let i = 0; i < n; i++) data.writeInt16LE(Math.round(8000 * Math.sin((i * 2 * Math.PI * 440) / rate)), i * 2);
const head = Buffer.alloc(44);
head.write('RIFF', 0); head.writeUInt32LE(36 + data.length, 4); head.write('WAVEfmt ', 8); head.writeUInt32LE(16, 16);
head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate * 2, 28);
head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write('data', 36); head.writeUInt32LE(data.length, 40);
writeFileSync(file, Buffer.concat([head, data]));
appendFileSync(${JSON.stringify(slash(said))}, voice + '|' + readFileSync(0, 'utf8').trim() + '\\n');
`,
);
const VOICES = ['en_US-lessac-medium', 'en_US-ryan-medium', 'en_GB-alan-medium', 'en_GB-alba-medium'];
const command = `"${slash(bin('acp_mock_agent'))}" --http --sessions "${slash(join(dir, 'sessions.json'))}"`;
writeFileSync(
  join(dir, 'config.toml'),
  [
    'schema_version = 1',
    '[tts]',
    'protocol = "cmd"',
    `cmd = '''"${slash(process.execPath)}" "${slash(program)}" {file} {voice}'''`,
    `voice = "${VOICES[0]}"`,
    `voices = ${JSON.stringify(VOICES)}`,
    '[[providers]]',
    'id = "mock"',
    'name = "Stand-in"',
    `command = '''${command}'''`,
    '',
  ].join('\n'),
);

let log = '';
async function startBridge() {
  const bridge = spawn(bin('vr-lobby-bridge'), ['--config-dir', dir, 'serve', '--bind', `127.0.0.1:${port}`], { stdio: ['ignore', 'ignore', 'pipe'] });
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
    ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chromium' }),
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
  // Functions do not cross to this side: the picker's are called in the page.
  const diag = () => page.evaluate(() => JSON.parse(JSON.stringify(window.__vrLobbyDiag().world, (key, value) => (typeof value === 'function' ? undefined : value))));
  const act = (name, ...args) => page.evaluate(([n, a]) => window.__vrLobbyDiag().world.voice.picker.actions[n](...a), [name, args]);
  const until = async (what, probeDiag, ms = 20_000) => {
    const end = Date.now() + ms;
    let last;
    for (;;) {
      last = await diag();
      if (probeDiag(last)) return console.log(`ok: ${what}`);
      if (Date.now() > end) throw new Error(`failed: ${what}; the page has ${JSON.stringify(last.voice).slice(0, 1500)}`);
      await page.waitForTimeout(100);
    }
  };
  const saidLines = () => (existsSync(said) ? readFileSync(said, 'utf8').trim().split('\n').filter(Boolean) : []);
  const picker = (w) => w.voice.picker;
  const body = (w) => picker(w).model.bodies[0];

  const link = `ws://127.0.0.1:${port}/v2/page?token=${token}`;
  await page.goto(`http://localhost:${PORT}/#agent=${encodeURIComponent(link)}`);
  await page.click('#btn-ai-toggle');
  await until('the page is connected, and the agent has a body', (w) => w.link.state === 'connected' && picker(w).model.bodies.length === 1);
  await until('the bridge said which voices it has', (w) => picker(w).model.link === 'ready' && picker(w).model.voices.length === VOICES.length);
  check(JSON.stringify(picker(await diag()).model.voices) === JSON.stringify(VOICES), 'they are the voices of its configuration, none of the page’s own');

  await page.click('#btn-agent-voice');
  await until('the Voices window opens from the page’s button', (w) => picker(w).open);
  check(picker(await diag()).model.voicesOn === false, 'voices are muted at first, and opening the window does not turn them on');
  await act('hear', VOICES[2]);
  await page.waitForTimeout(600);
  check(saidLines().length === 0, 'muted: a press asks the bridge for no sample');
  check((await diag()).voice.on === false, 'and still does not turn voices on');

  await page.click('#btn-agent-voices');
  await page.waitForTimeout(400);
  await act('hear', VOICES[2]);
  await until('a press plays a sample from the agent’s puppet', (w) => w.voice.speaking.includes(`puppet:${body(w).puppet}`));
  check(saidLines().at(-1) === `${VOICES[2]}|Hello! This is how I sound in this voice.`, 'in the voice that was pressed, with the bridge’s fixed sentence');
  check(Object.keys(picker(await diag()).bridge.puppets).length === 0, 'hearing a voice chooses nothing');
  // SHOT: a path to write a picture of the page to, with the window open and a voice heard.
  if (process.env.SHOT) {
    // The page's controls lie over the room: out of the way for the picture.
    const overlay = await page.addStyleTag({ content: 'body * { visibility: hidden !important } canvas { visibility: visible !important }' });
    await page.screenshot({ path: process.env.SHOT });
    await overlay.evaluate((style) => style.remove());
  }

  await act('keep');
  await until('keeping it gives the puppet that voice at the bridge', (w) => picker(w).bridge.puppets[body(w).puppet] === VOICES[2] && picker(w).model.current === VOICES[2]);
  const before = saidLines().length;
  await page.fill('#ai-request', 'say:hello in my voice');
  await page.press('#ai-request', 'Enter');
  await until('the agent answers', (w) => w.chat.messages.some((m) => m.from === 'agent' && m.text === 'hello in my voice'));
  for (let i = 0; i < 100 && saidLines().length === before; i++) await page.waitForTimeout(100);
  check(saidLines().slice(before).every((line) => line.startsWith(`${VOICES[2]}|`)) && saidLines().length > before, 'and speaks in the chosen voice');

  await page.reload();
  await until('after a reload the page is connected again', (w) => w.link.state === 'connected' && picker(w).model.bodies.length === 1, 40_000);
  await until('and the choice is still the agent’s', (w) => picker(w).model.current === VOICES[2] && picker(w).bridge?.puppets[body(w).puppet] === VOICES[2]);

  await stopBridge(bridge);
  await until('the bridge is gone', (w) => w.link.state !== 'connected');
  check(picker(await diag()).model.link === 'off', 'and the window would say so');
  bridge = await startBridge();
  await until('after a restart of the bridge, which had forgotten it, the page has told it the choice again', (w) => w.link.state === 'connected' && picker(w).model.bodies.length === 1 && picker(w).bridge?.puppets[body(w).puppet] === VOICES[2], 60_000);

  await act('hear', null);
  await act('keep');
  await until('the usual voice can be chosen again', (w) => picker(w).model.current === null && Object.keys(picker(w).bridge.puppets).length === 0);
  check(errors.length === 0, `no page errors${errors.length ? `: ${errors.join('; ')}` : ''}`);
  console.log('The Voices window works against the bridge.');
} finally {
  await browser?.close();
  await vite.close();
  await stopBridge(bridge);
  rmSync(dir, { recursive: true, force: true });
}
