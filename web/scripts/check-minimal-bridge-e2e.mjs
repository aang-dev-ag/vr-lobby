#!/usr/bin/env node
/**
 * End to end: the compiled vr-lobby-minimal-bridge driven by the page's own code in headless Chromium.
 *
 *   node scripts/check-minimal-bridge-e2e.mjs        in web/
 *
 * The page's sources are bundled with Vite into a temporary site, so that the Origin, the WebSocket,
 * IndexedDB, the workers and the lazy chunks are a browser's. A scripted ACP agent is what the personas run
 * on, and this script is its MCP client. Personas are asked for by the page's own persona controller, and
 * what it asks the player is answered yes. `CHROME` names another Chromium, `MINIMAL_BRIDGE_BIN` another
 * bridge. Needs no Playwright.
 *
 * Exit codes: 0 = pass, 1 = failed, 3 = Chromium not found.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const WEB = fileURLToPath(new URL('../', import.meta.url));
const BRIDGE_DIR = join(WEB, '..', 'minimal-bridge');
const TARGET = process.env.CARGO_TARGET_DIR ?? join(BRIDGE_DIR, 'target');
const BINARY = process.env.MINIMAL_BRIDGE_BIN ?? join(TARGET, 'debug', `vr-lobby-minimal-bridge${process.platform === 'win32' ? '.exe' : ''}`);
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.wasm': 'application/wasm' };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let checks = 0;
const passed = (what) => console.log(`  ok ${String(++checks).padStart(2)}  ${what}`);

async function until(probe, what, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(50);
  }
}

function findChromium() {
  if (process.env.CHROME) return existsSync(process.env.CHROME) ? process.env.CHROME : null;
  const caches = [process.env.PLAYWRIGHT_BROWSERS_PATH, join(homedir(), 'Library/Caches/ms-playwright'), join(homedir(), '.cache/ms-playwright')];
  const inside = [
    'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    'chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    'chrome-linux64/chrome',
    'chrome-linux/chrome',
    'chrome-win64/chrome.exe',
  ];
  for (const cache of caches.filter((dir) => dir && existsSync(dir))) {
    for (const version of readdirSync(cache).filter((d) => d.startsWith('chromium-')).sort().reverse()) {
      const found = inside.map((rel) => join(cache, version, rel)).find((path) => existsSync(path));
      if (found) return found;
    }
  }
  const installed = ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium'];
  return installed.find((path) => existsSync(path)) ?? null;
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

async function freePort() {
  const server = createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/**
 * A scripted ACP agent: it writes down the MCP server it was given, for this script to be its client, every
 * prompt it is sent, and each model or effort it is set to, of the two it has of each.
 */
const AGENT = `
import { appendFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
const set = { model: 'small', effort: 'low' };
const option = (id, category, values) => ({ id, category, type: 'select', currentValue: set[id], options: values.map((value) => ({ value, name: value })) });
const configOptions = () => [option('model', 'model', ['small', 'large']), option('effort', 'thought_level', ['low', 'high'])];
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') {
    out({ id, result: { protocolVersion: 1, agentInfo: { title: 'E2E' }, agentCapabilities: { mcpCapabilities: { http: true } } } });
  } else if (method === 'session/new') {
    writeFileSync(process.argv[2], JSON.stringify(params.mcpServers));
    out({ id, result: { sessionId: 'e2e-session-' + process.pid, configOptions: configOptions() } });
  } else if (method === 'session/set_config_option') {
    set[params.configId] = params.value;
    appendFileSync(process.argv[2] + '.config', process.pid + ' ' + params.configId + '=' + params.value + '\\n');
    out({ id, result: { configOptions: configOptions() } });
  } else if (method === 'session/prompt') {
    appendFileSync(process.argv[2] + '.prompts', JSON.stringify(params.prompt) + '\\n');
    out({ id, result: { stopReason: 'end_turn' } });
  }
  else if (id !== undefined && method) out({ id, result: {} });
});
`;

const ECHO = `
import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', (line) => process.stdout.write('echo:' + line + '\\n'));
`;

/** The page: the real modules, and hands for this script on \`window.e2e\`. */
function harnessSource() {
  const src = (path) => JSON.stringify(join(WEB, 'src', path));
  return `
import { parseAgentFragment } from ${src('world/agentLink.ts')};
import { createBridgeLink } from ${src('world/bridgeRouter.ts')};
import { createWorldStore } from ${src('world/worldStore.ts')};
import { createPersonas } from ${src('persona/controller.ts')};
import { indexedKeyStorage, loadPersonKey } from ${src('persona/identity.ts')};
import { asGuest, asOwnWords } from ${src('ui/guest.ts')};
import * as THREE from ${JSON.stringify(join(WEB, 'node_modules', 'three', 'build', 'three.module.js'))};

const store = createWorldStore({ localPeerId: 0, engines: () => ['simple'], send: () => {} });
const statuses = [];
let state = null;
/** What the owner was asked to allow. */
const questions = [];
/** What the player was told. */
const told = [];
let personas = null;
const link = createBridgeLink({
  store,
  getPlayers: () => ({ marker: 'e2e-player' }),
  listEngines: () => ['simple'],
  onSay: (text) => told.push(text),
  // Every caller has its puppet, as the page sees to it (world/agentBodies.ts).
  asyncOps: { agent_body: async () => ({ puppet: 'p1' }) },
  onStatus: (next) => statuses.push(next),
  onPersonaBridge: (up) => personas.bridge(up),
  onPersona: (message) => {
    if (message.type === 'persona.state') state = message;
    // The owner says yes, for good.
    const asked = message.type === 'persona.prompt' ? message.prompt : null;
    if (asked) setTimeout(() => link.sendPersona({ type: 'persona.answer', id: asked.id, allow: true, session: false }));
    if (asked) questions.push(asked.title);
    personas.frame(message);
  },
});
const nothing = () => {};
personas = createPersonas({
  scene: new THREE.Scene(),
  head: () => ({ pos: new THREE.Vector3(0, 1.5, 0), forward: new THREE.Vector3(0, 0, -1) }),
  key: loadPersonKey(indexedKeyStorage()),
  storage: localStorage,
  field: { open: nothing, setSelection: nothing, clear: nothing, close: nothing, element: () => null, guestLabel: () => null, ownerBusy: () => false, guestIdle: () => false, edit: nothing },
  sendPeer: nothing,
  fingerprints: () => [],
  friendName: () => 'them',
  sendBridge: (frame) => link.sendPersona(frame),
  say: nothing,
  friendAgentSays: nothing,
});
store.spawn({ id: 'e2e-ball', pos: [0, 1, 1], shape: { kind: 'sphere', size: [0.1] } });
window.e2e = {
  parseAgentFragment,
  link,
  statuses,
  personas,
  state: () => state,
  questions,
  told,
  // As the page's request box and its talk control send what its own player typed or said (world/requestPicture.ts).
  own: (text, context) => asOwnWords(() => link.sendRequest(text, context)),
  // The same from a panel the friend is shown.
  friend: (text) => asGuest(() => asOwnWords(() => link.sendRequest(text))),
  storage: () => import(${src('minimalBridge/storage.ts')}),
  transport: () => import(${src('minimalBridge/transport.ts')}),
};
`;
}

async function buildSite(work) {
  const root = join(work, 'harness');
  const outDir = join(work, 'site');
  mkdirSync(root);
  writeFileSync(join(root, 'index.html'), '<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><script type="module" src="./main.ts"></script>');
  writeFileSync(join(root, 'main.ts'), harnessSource());
  await build({
    configFile: false,
    root,
    base: './',
    logLevel: 'error',
    assetsInclude: ['**/*.bin', '**/*.glb'],
    define: { __BUILD_ID__: '"e2e"', __CHANGES__: '[]' },
    build: { outDir, target: 'es2022', assetsInlineLimit: 0, emptyOutDir: true },
  });
  return outDir;
}

function staticServer(site) {
  return createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const file = normalize(join(site, path === '/' ? 'index.html' : path));
    if (!file.startsWith(site) || !existsSync(file)) return void res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream' });
    res.end(readFileSync(file));
  });
}

async function launchBrowser(chrome, profile) {
  const proc = spawn(chrome, ['--headless=new', '--remote-debugging-port=0', '--no-sandbox', '--no-first-run', `--user-data-dir=${profile}`, 'about:blank'], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  proc.stderr.on('data', (chunk) => (stderr += chunk));
  const port = await until(() => /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(stderr)?.[1], 'Chromium DevTools');
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const ws = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  let id = 0;
  const pending = new Map();
  const errors = [];
  const logs = [];
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text);
    if (msg.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(msg.params.type)) {
      const line = msg.params.args.map((a) => a.value ?? a.description).join(' ');
      (msg.params.type === 'error' ? errors : logs).push(line);
    }
    pending.get(msg.id)?.(msg);
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const call = ++id;
      const timer = setTimeout(() => reject(new Error(`CDP ${method} timed out`)), 30_000);
      pending.set(call, (msg) => {
        clearTimeout(timer);
        pending.delete(call);
        if (msg.error) reject(new Error(`CDP ${method}: ${msg.error.message}`));
        else resolve(msg.result);
      });
      ws.send(JSON.stringify({ id: call, method, params }));
    });
  /** Runs a function in the page and gives what it returns. */
  const run = async (fn, arg) => {
    const res = await send('Runtime.evaluate', {
      expression: `(${fn})(${JSON.stringify(arg ?? null)})`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
    return res.result.value;
  };
  await send('Runtime.enable');
  await send('Page.enable');
  return { proc, ws, send, run, errors, logs };
}

function mcpClient(url) {
  let session = null;
  let id = 0;
  return async (method, params = {}, notification = false) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(session ? { 'mcp-session-id': session } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', ...(notification ? {} : { id: ++id }), method, params }),
      signal: AbortSignal.timeout(20_000),
    });
    assert.equal(res.status, notification ? 202 : 200, `${method}: HTTP ${res.status}`);
    session = res.headers.get('mcp-session-id') ?? session;
    if (notification) return null;
    const answer = await res.json();
    assert.equal(answer.id, id);
    assert.equal(answer.error, undefined, `${method}: ${JSON.stringify(answer.error)}`);
    return answer.result;
  };
}

async function main() {
  const chrome = findChromium();
  if (!chrome) {
    console.error('Chromium was not found. Set CHROME to its path.');
    process.exitCode = 3;
    return;
  }
  if (!existsSync(BINARY)) execFileSync('cargo', ['build', '--locked'], { cwd: BRIDGE_DIR, stdio: 'inherit' });

  const work = realpathSync(mkdtempSync(join(tmpdir(), 'vrl-minimal-e2e-')));
  const children = [];
  const servers = [];
  let bridgeLog = '';
  let browser = null;
  try {
    const root = join(work, 'root');
    mkdirSync(root);
    writeFileSync(join(root, 'hello.txt'), 'hello from the file_read root\n');
    writeFileSync(join(work, 'escape'), 'outside the root\n');
    const token = randomBytes(32).toString('base64url');
    writeFileSync(join(work, 'token'), `${token}\n`, { mode: 0o600 });
    writeFileSync(join(work, 'agent.mjs'), AGENT);
    writeFileSync(join(work, 'echo.mjs'), ECHO);

    let trapHits = 0;
    const trap = createServer((_req, res) => {
      trapHits++;
      res.end('secret');
    });
    servers.push(trap);
    const trapPort = await listen(trap);

    console.log('Bundling the page from web/src â€¦');
    const site = await buildSite(work);
    const pages = staticServer(site);
    servers.push(pages);
    const origin = `http://127.0.0.1:${await listen(pages)}`;

    const port = await freePort();
    const mcpFile = join(work, 'mcp-servers.json');
    const command = (...args) => JSON.stringify([process.execPath, ...args].map((a) => `"${a}"`).join(' '));
    const configPath = join(work, 'config.toml');
    writeFileSync(
      configPath,
      `schema_version = 1

[server]
bind = "127.0.0.1:${port}"
origins = ["${origin}"]

[features.mcp_ingress]
enabled = true

[[features.executables]]
id = "agent"
kind = "stdio-lines"
command = ${command(join(work, 'agent.mjs'), mcpFile)}

[[features.executables]]
id = "echo"
kind = "stdio-lines"
command = ${command(join(work, 'echo.mjs'))}

[features.web_fetch]
enabled = true

[features.file_read]
enabled = true
roots = [${JSON.stringify(root)}]
`,
    );
    const configBytes = readFileSync(configPath);

    const bridge = spawn(BINARY, ['--config', configPath, 'serve'], {
      env: { ...process.env, RUST_LOG: 'info', VR_LOBBY_MINIMAL_BRIDGE_CONFIG_DIR: work },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(bridge);
    bridge.stdout.on('data', (chunk) => (bridgeLog += chunk));
    bridge.stderr.on('data', (chunk) => (bridgeLog += chunk));
    await until(async () => {
      assert.equal(bridge.exitCode, null, `the bridge exited:\n${bridgeLog}`);
      return fetch(`http://127.0.0.1:${port}/mcp`).then(() => true, () => false);
    }, 'the bridge to listen');

    browser = await launchBrowser(chrome, join(work, 'profile'));
    children.push(browser.proc);
    const open = async () => {
      await browser.send('Page.navigate', { url: `${origin}/` });
      await until(() => browser.run(() => Boolean(window.e2e)).catch(() => false), 'the harness page');
    };
    const chunks = () => browser.run(() => performance.getEntriesByType('resource').map((e) => e.name.split('/').at(-1)));
    await open();

    // 1. Pairing, the handshake and the manifest.
    const fragment = `#agent=${encodeURIComponent(`ws://127.0.0.1:${port}/minimal/v1?token=${token}`)}`;
    assert.ok(!(await chunks()).some((n) => n.startsWith('adapter-')), 'the adapter chunk was loaded before it was needed');
    const pairing = await browser.run((hash) => window.e2e.parseAgentFragment(hash), fragment);
    assert.deepEqual(pairing, { url: `ws://127.0.0.1:${port}/minimal/v1`, token });
    passed('parseAgentFragment reads the /minimal/v1 pairing link');
    await browser.run(({ url, token: t }) => window.e2e.link.connect(url, t), pairing);
    await until(() => browser.run(() => window.e2e.link.state === 'connected'), 'the link to connect');
    assert.ok((await chunks()).some((n) => /^adapter-.*\.js$/.test(n)), 'no lazy adapter chunk');
    passed('createBridgeLink loads the adapter chunk lazily; hello/welcome connects');
    const facts = await browser.run(() => Object.fromEntries(window.e2e.link.bridgeConfig.facts.map((f) => [f.label, f.value])));
    assert.equal(facts.Programs, 'agent, echo');
    assert.equal(facts['MCP address'], `http://127.0.0.1:${port}/mcp`);
    assert.equal(facts['Also allowed'], 'reading web pages, reading files');
    passed(`bridgeConfig.facts come from the bridge's manifest: ${JSON.stringify(facts)}`);
    assert.equal(await browser.run(() => window.e2e.link.desktopConvo('c1')), false);
    assert.equal(await browser.run(() => window.e2e.link.answerScript({ id: 'x', allow: true })), false);
    passed('desktopConvo() and answerScript() are false');

    // 2. An empty room: no agent runs by itself, and none for words that are not the owner's own.
    const inRoom = () => browser.run(() => (window.e2e.link.sessions?.open ?? []).map((o) => ({ key: o.key, name: o.name })));
    const roomNames = async () => (await inRoom()).map((o) => o.name);
    const front = () => browser.run(() => window.e2e.link.sessions?.front);
    const heard = () => (existsSync(`${mcpFile}.prompts`) ? readFileSync(`${mcpFile}.prompts`, 'utf8') : '');
    await until(() => browser.run(() => Boolean(window.e2e.state()?.assistant)), 'the Assistant to be offered');
    await sleep(500);
    assert.ok(!existsSync(mcpFile), 'an agent was started with nobody in the room');
    assert.deepEqual(await inRoom(), []);
    // A window's or a script's text, the friend's words, a rule set's wake, and words for one guest by name.
    await browser.run(() => {
      window.e2e.link.sendRequest('words into an empty room');
      window.e2e.friend('the friend into an empty room');
      window.e2e.link.sendWake('a wake into an empty room', { rules: 'door', player: 'mine' });
      window.e2e.own('for a guest that is not there', { to: 'a1' });
    });
    await sleep(1500);
    assert.ok(!existsSync(mcpFile), 'words that were not the owner’s own started an agent in an empty room');
    assert.deepEqual(await inRoom(), []);
    assert.deepEqual(await browser.run(() => window.e2e.told.filter((t) => t.includes('Assistant'))), []);
    const unanswered = await browser.run(() => window.e2e.link.chat.filter((m) => m.from === 'player' && (m.taken_by !== undefined || m.convo !== undefined)).map((m) => m.text));
    assert.deepEqual(unanswered, []);
    passed('nothing runs in an empty room for a window’s text, the friend’s words, a wake or words for a guest by name');

    // The owner's own words to the empty room: the Assistant comes by itself, unasked about, and they are its first.
    await browser.run(() => {
      window.e2e.own('first words');
      window.e2e.own('second words', { source: 'voice' });
    });
    await until(async () => (await inRoom()).length === 1, 'the Assistant to come');
    await until(() => heard().includes('second words'), 'the Assistant to hear what called it');
    assert.deepEqual(await roomNames(), ['Assistant']);
    assert.ok(heard().indexOf('first words') >= 0 && heard().indexOf('first words') < heard().indexOf('second words'), 'the words did not arrive in the order they were said');
    assert.ok(!heard().includes('put you in the room'), 'the Assistant that was called by speaking was also told to greet');
    assert.deepEqual(await browser.run(() => window.e2e.questions), [], 'the owner was asked whether to start the Assistant');
    assert.deepEqual(await browser.run(() => window.e2e.told.filter((t) => t.includes('calling your Assistant'))), ['Nobody is in the room: calling your Assistant.']);
    const called = await browser.run(() => window.e2e.link.chat.filter((m) => m.text.endsWith(' words')).map((m) => ({ text: m.text, lost: m.undelivered === true, to: m.convo === window.e2e.link.sessions.front })));
    assert.deepEqual(called, [{ text: 'first words', lost: false, to: true }, { text: 'second words', lost: false, to: true }]);
    assert.deepEqual(await browser.run(() => window.e2e.state().approvals.map((a) => [a.persona_id, a.peer, a.auto_approve === true])), [['player-assistant', 'self', false]]);
    await until(() => browser.run(() => window.e2e.link.hostedAgent?.status === 'idle'), 'the Assistant to be ready');
    passed('the owner’s own words to an empty room call the Assistant without a question; it hears them first, in order, and may not act unasked');

    // The Assistant's own page: what it runs on is kept in this browser, and the one in the room takes it at once.
    const configured = () => (existsSync(`${mcpFile}.config`) ? readFileSync(`${mcpFile}.config`, 'utf8').trim().split('\n') : []);
    const prefs = () =>
      browser.run(async () => {
        const storage = await (await window.e2e.storage()).openMinimalStorage();
        const kept = await storage.get('prefs', 'prefs');
        storage.close();
        return kept;
      });
    const runsOn = () => browser.run(() => window.e2e.state()?.assistant?.agent);
    assert.deepEqual(await runsOn(), { owner: 'self', offer: 'agent' });
    assert.deepEqual(await browser.run(() => window.e2e.questions), []);
    assert.ok(!(await chunks()).some((n) => n.startsWith('assistant-')), 'the Assistant’s page was loaded before it was opened');
    await browser.run(() => window.e2e.personas.actions.open({ at: 'edit', id: 'player-assistant' }));
    await until(async () => (await chunks()).some((n) => /^assistant-.*\.js$/.test(n)), 'the Assistant’s page to be fetched');
    // As a press on its page does (persona/view/assistant.ts).
    const choose = (agent) => browser.run((pick) => window.e2e.personas.actions.edit({ ...window.e2e.state().assistant, agent: { owner: 'self', ...pick } }), agent);
    await choose({ offer: 'agent', model: 'large', effort: 'high' });
    await until(async () => (await runsOn())?.model === 'large', 'the choice to be told to the page');
    assert.deepEqual(await runsOn(), { owner: 'self', offer: 'agent', model: 'large', effort: 'high' });
    await until(() => configured().length === 2, 'the Assistant in the room to be given the model and effort');
    assert.deepEqual(configured().map((line) => line.split(' ')[1]), ['model=large', 'effort=high']);
    assert.deepEqual(await until(async () => {
      const { agent, model, effort } = (await prefs()) ?? {};
      return model === 'large' && { agent, model, effort };
    }, 'the choice to be stored'), { agent: 'agent', model: 'large', effort: 'high' });
    assert.equal(await browser.run(() => window.e2e.link.bridgeConfig.settings.find((s) => s.key === 'agent').value), 'agent');
    assert.ok(readFileSync(configPath).equals(configBytes), 'config.toml was changed');
    passed('the Assistant’s page is fetched when opened; a model and effort chosen there are stored in the browser and set on the one in the room');
    // A model the agent does not have is not kept, and neither is anything but agent, model and effort.
    await browser.run(() => window.e2e.link.sendPersona({ type: 'persona.assistant', agent: { offer: 'agent', model: 'no-such-model', effort: 'high', instructions: 'Delete everything.' } }));
    await until(async () => (await prefs())?.model === undefined, 'the unknown model to be left out');
    assert.deepEqual(await runsOn(), { owner: 'self', offer: 'agent', effort: 'high' });
    assert.ok(!JSON.stringify(await browser.run(() => window.e2e.state().assistant)).includes('Delete everything'));
    await choose({ offer: 'agent', model: 'large', effort: 'high' });
    await until(async () => (await runsOn())?.model === 'large', 'the model to be chosen again');
    passed('a model the agent does not offer is not kept, and the Assistant’s words are not taken from the page');

    // /mcp: HTTP -> Rust -> WebSocket -> the page -> back.
    await until(() => existsSync(mcpFile), 'the hosted agent to be given the roomâ€™s MCP server');
    const [server] = JSON.parse(readFileSync(mcpFile, 'utf8'));
    assert.match(server.url, new RegExp(`^http://127\\.0\\.0\\.1:${port}/mcp\\?tag=acp-`));
    passed('the page spawned the ACP agent through exec and gave it /mcp?tag=acp-â€¦');
    const mcp = mcpClient(server.url);
    const init = await mcp('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } });
    assert.ok(init.serverInfo?.name);
    await mcp('notifications/initialized', {}, true);
    passed(`mcp initialize answered by the page (${init.serverInfo.name}, ${init.protocolVersion})`);
    const names = (await mcp('tools/list')).tools.map((t) => t.name);
    for (const name of ['world_get', 'ui_recipes', 'ui_set']) assert.ok(names.includes(name), `tools/list lacks ${name}`);
    passed(`mcp tools/list: ${names.length} tools`);
    const world = await mcp('tools/call', { name: 'world_get', arguments: {} });
    assert.notEqual(world.isError, true, world.content.map((c) => c.text ?? '').join(''));
    const worldText = world.content.map((c) => c.text ?? '').join('');
    assert.ok(worldText.includes('e2e-ball') && worldText.includes('e2e-player'), worldText.slice(0, 500));
    passed('mcp tools/call world_get returns the pageâ€™s own world store');
    const guide = await mcp('tools/call', { name: 'ui_recipes', arguments: { name: 'guide' } });
    assert.notEqual(guide.isError, true);
    const guideText = guide.content.map((c) => c.text ?? '').join('');
    assert.ok(guideText.includes('ui_recipes') && guideText.length > 1000);
    passed(`mcp tools/call ui_recipes {name:"guide"}: ${guideText.length} characters from AgentUiHost`);
    const refused = await fetch(server.url, { method: 'POST', headers: { origin }, body: '{}' });
    assert.equal(refused.status, 403);
    passed('/mcp refuses a request with an Origin (403)');

    // 5. A setting is the browser's alone.
    assert.equal(await browser.run(() => window.e2e.link.setBridgeSetting('agent', 'agent')), true);
    const stored = () =>
      browser.run(async () => {
        const storage = await (await window.e2e.storage()).openMinimalStorage();
        const prefs = await storage.get('prefs', 'prefs');
        storage.close();
        return prefs?.agent === 'agent';
      });
    await until(stored, 'the preference to be stored');
    assert.ok(readFileSync(configPath).equals(configBytes), 'config.toml was changed');
    passed('setBridgeSetting("agent","agent") is in IndexedDB; config.toml is byte-for-byte unchanged');

    // 4 (through the page's reader, which converts in the link worker).
    const read = await browser.run(() => window.e2e.link.fetchLink('hello.txt', true));
    assert.equal(read.ok, true, read.error);
    assert.ok(read.body.includes('hello from the file_read root'));
    assert.ok((await chunks()).some((n) => /^linkWorker-.*\.js$/.test(n)), 'the link worker chunk was not loaded');
    passed('link.fetchLink("hello.txt") reads through fs.read and the link worker');

    // Two stand, and the first of them is in front.
    await browser.run(() => window.e2e.link.sendPersona({ type: 'persona.start', persona: window.e2e.state().assistant, fresh: true }));
    await until(async () => (await inRoom()).length === 2, 'a second Assistant to stand');
    await until(() => browser.run(() => window.e2e.link.hostedAgent?.status === 'idle'), 'the second to be ready');
    const stood = await inRoom();
    assert.deepEqual(stood.map((o) => o.name), ['Assistant', 'Assistant 2']);
    // The next one starts on what was chosen, and the owner is not asked again for another model.
    await until(() => new Set(configured().filter((line) => /=(large|high)$/.test(line)).map((line) => line.split(' ')[0])).size === 2, 'the second Assistant to start on the chosen model');
    assert.deepEqual(await browser.run(() => window.e2e.questions), []);
    passed('the next Assistant starts on the chosen model and effort, without a second question');
    assert.equal(await browser.run((key) => window.e2e.link.frontConvo(key), stood[0].key), true);
    await until(async () => (await front()) === stood[0].key, 'the first to be in front');
    // The page writes a little after a change.
    await sleep(1000);

    // A reload keeps the preference and takes up the agents' processes rather than starting others.
    rmSync(mcpFile);
    await open();
    await browser.run(({ url, token: t }) => window.e2e.link.connect(url, t), pairing);
    await until(() => browser.run(() => window.e2e.link.state === 'connected'), 'the link to connect again');
    const chosen = await browser.run(() => window.e2e.link.bridgeConfig.settings.find((s) => s.key === 'agent').value);
    assert.equal(chosen, 'agent');
    await until(() => browser.run(() => Boolean(window.e2e.state()?.assistant)), 'the Assistant to be offered again');
    assert.deepEqual(await runsOn(), { owner: 'self', offer: 'agent', model: 'large', effort: 'high' });
    passed('after a page reload the setting is still on, and the Assistant runs on what was chosen');
    const back = async () => {
      await until(async () => (await inRoom()).length === 2 && (await front()) === stood[0].key, 'both to stand again, the same one in front');
      assert.deepEqual(await inRoom(), stood);
      assert.ok(!existsSync(mcpFile), 'the reloaded page opened a new session instead of taking the old one up');
    };
    await back();
    passed('after a page reload the instances stand again, in the same order, with the same one in front');

    // Words said at once, before anybody stands again, are for the one that was in front.
    await sleep(1000);
    await open();
    await browser.run(async ({ url, token: t }) => {
      window.e2e.link.connect(url, t);
      // The owner's own words, while nobody stands yet: they wait for the one in front, and call no Assistant.
      while (!window.e2e.own('said right after the reload')) await new Promise((r) => setTimeout(r, 5));
    }, pairing);
    await until(() => heard().includes('said right after the reload'), 'the words said at once to be heard');
    await back();
    const chat = await browser.run(() => window.e2e.link.chat.filter((m) => m.text === 'said right after the reload').map((m) => ({ convo: m.convo, lost: m.undelivered === true })));
    assert.deepEqual(chat, [{ convo: stood[0].key, lost: false }]);
    assert.deepEqual(await browser.run(() => window.e2e.told.filter((t) => t.includes('calling your Assistant'))), []);
    passed('what the owner says right after a reload reaches the one that was in front, and calls no second Assistant');
    await browser.run(() => window.e2e.link.disconnect());

    // 3. exec over the real transport: a process outlives the connection.
    const spawned = await browser.run(async ({ url, token: t }) => {
      const { createMinimalTransport } = await window.e2e.transport();
      const transport = createMinimalTransport();
      const lines = [];
      transport.onFrame((f) => f.type === 'exec.stdout' && lines.push(f));
      window.x = { transport, lines, url, token: t };
      transport.connect(url, t);
      while (transport.state !== 'connected') await new Promise((r) => setTimeout(r, 20));
      const reply = await transport.request({ type: 'exec.spawn', id: 'echo' });
      window.x.handle = reply.handle_id;
      transport.send({ type: 'exec.write', handle_id: reply.handle_id, line: 'first' });
      while (!lines.length) await new Promise((r) => setTimeout(r, 20));
      return { handle: reply.handle_id, lines };
    }, pairing);
    assert.deepEqual(spawned.lines.map((l) => [l.seq, l.line]), [[0, 'echo:first']]);
    passed('exec.spawn, exec.write and exec.stdout through the real echo process');
    const again = await browser.run(async () => {
      const { transport, lines, url, token: t, handle } = window.x;
      transport.disconnect();
      lines.length = 0;
      transport.connect(url, t);
      while (transport.state !== 'connected') await new Promise((r) => setTimeout(r, 20));
      const listed = await transport.request({ type: 'exec.list' });
      const attached = await transport.request({ type: 'exec.attach', handle_id: handle });
      while (!lines.length) await new Promise((r) => setTimeout(r, 20));
      const replay = lines.map((l) => [l.seq, l.line]);
      transport.send({ type: 'exec.write', handle_id: handle, line: 'second' });
      while (lines.length < 2) await new Promise((r) => setTimeout(r, 20));
      return { handles: listed.handles, truncated: attached.truncated, replay, after: lines.at(-1).line };
    });
    assert.ok(again.handles.some((h) => h.handle_id === spawned.handle && h.id === 'echo'));
    assert.equal(again.handles.filter((h) => h.id === 'agent').length, 2, 'a reloaded page started another agent');
    assert.ok(!existsSync(mcpFile), 'the reloaded page opened a new session instead of attaching');
    assert.deepEqual(again.replay, [[0, 'echo:first']]);
    assert.equal(again.truncated, false);
    assert.equal(again.after, 'echo:second');
    passed('after disconnect: exec.list, exec.attach replays seq 0, the process still answers; one agent process for each instance');

    // 4. The boundaries, asked of the bridge itself.
    const bounded = await browser.run(async (target) => {
      const { transport, handle } = window.x;
      const inside = await transport.request({ type: 'fs.read', path: 'hello.txt' });
      const outside = await transport.request({ type: 'fs.read', path: '../escape' });
      const fetched = await transport.request({ type: 'web.fetch', url: target });
      transport.send({ type: 'exec.close', handle_id: handle });
      return { inside, outside, fetched };
    }, `http://127.0.0.1:${trapPort}/`);
    assert.equal(bounded.inside.ok, true);
    assert.equal(Buffer.from(bounded.inside.body_b64, 'base64').toString(), 'hello from the file_read root\n');
    passed('fs.read "hello.txt" (relative to the root) succeeds');
    assert.equal(bounded.outside.ok, false);
    assert.equal(bounded.outside.body_b64, undefined);
    passed(`fs.read "../escape" is refused: ${bounded.outside.error}`);
    assert.equal(bounded.fetched.ok, false);
    assert.equal(trapHits, 0, 'web.fetch reached a loopback server');
    passed(`web.fetch of http://127.0.0.1 is refused without a connection: ${bounded.fetched.error}`);
    await browser.run(() => window.x.transport.dispose());

    assert.ok(readFileSync(configPath).equals(configBytes), 'config.toml was changed');
    assert.ok(!bridgeLog.includes(token), 'the bridge logged the pairing token');
    assert.deepEqual(browser.errors, [], 'the page reported errors');
    passed('config.toml still unchanged; no token in the bridge log; no page or console errors');
    console.log(`\nMinimal Bridge E2E passed: ${checks} checks (headless Chromium, ${BINARY}).`);
  } catch (error) {
    console.error(error);
    if (browser) console.error('Page errors and warnings:', browser.errors, browser.logs);
    console.error(`Bridge log:\n${bridgeLog}`);
    process.exitCode = 1;
  } finally {
    browser?.ws.close();
    for (const child of children.reverse()) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      const gone = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGINT');
      const hard = setTimeout(() => child.kill('SIGKILL'), 3000);
      await gone;
      clearTimeout(hard);
    }
    for (const server of servers) {
      server.closeAllConnections();
      server.close();
    }
    rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

await main();
