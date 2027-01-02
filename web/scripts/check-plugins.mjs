#!/usr/bin/env node
/**
 * Checks plugins (docs/PLUGINS.md) in two real Chromium pages joined over `?transport=local`, each with a database
 * of its own, with the example plugin (public/plugins/moon-deck.js) as a folder with a file beside the script: one
 * player picks it, shares it and the other downloads and runs it, a portal to its room, its surroundings and screen on
 * both pages, a press that reaches the friend's copy, a reload in the plugin's room, a newer version that is offered by
 * itself, and its removal by one and then the other.
 *
 *   pnpm build
 *   node scripts/check-plugins.mjs [--dist dist] [--shots <folder for pictures>]
 *
 * Playwright as for check-room-cycles.mjs (PLAYWRIGHT, CHROME). Not covered: a headset, real signaling, two computers.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const root = resolve(args.includes('--dist') ? args[args.indexOf('--dist') + 1] : join(dirname(fileURLToPath(import.meta.url)), '..', 'dist'));
const require = createRequire(import.meta.url);
let chromium;
try {
  ({ chromium } = require(process.env.PLAYWRIGHT ?? 'playwright'));
} catch {
  console.error('Playwright was not found. Set PLAYWRIGHT to the path of an installed "playwright" package.');
  process.exit(2);
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.wasm': 'application/wasm', '.mp3': 'audio/mpeg' };
const server = createServer(async (req, res) => {
  const file = decodeURIComponent(new URL(req.url, 'http://localhost').pathname).replace(/^\/+/, '') || 'index.html';
  const path = normalize(join(root, file));
  try {
    if (!path.startsWith(root)) throw new Error('outside');
    const body = await readFile(path);
    res.writeHead(200, { 'Content-Type': TYPES[extname(path)] ?? 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end();
  }
});
await new Promise((done) => server.listen(Number(process.env.PORT ?? 0), '127.0.0.1', done));
const origin = `http://127.0.0.1:${server.address().port}`;

/** Before the page's own scripts: a database, a cache and a store channel per role, as two browsers have. */
function ownDatabase() {
  const role = new URLSearchParams(location.search).get('role') ?? 'solo';
  for (const name of ['open', 'delete']) {
    const plain = CacheStorage.prototype[name];
    CacheStorage.prototype[name] = function (cache) {
      return plain.call(this, `${cache}-${role}`);
    };
  }
  const open = IDBFactory.prototype.open;
  IDBFactory.prototype.open = function (name, ...rest) {
    return open.call(this, `${name}-${role}`, ...rest);
  };
  window.BroadcastChannel = class extends window.BroadcastChannel {
    constructor(name) {
      super(name === 'vr-lobby.store' ? `${name}-${role}` : name);
    }
  };
}

const failures = [];
const profile = await mkdtemp(join(tmpdir(), 'plugins-'));
const context = await chromium.launchPersistentContext(profile, {
  headless: true,
  ...(args.includes('--shots') ? { deviceScaleFactor: 2, viewport: { width: 1280, height: 720 } } : {}),
  ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}),
  permissions: ['microphone'],
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--disable-features=WebRtcHideLocalIpsWithMdns'],
});
await context.addInitScript(ownDatabase);


const shots = args.includes('--shots') ? resolve(args[args.indexOf('--shots') + 1]) : null;
const CHOOSE = 'const choose = (next) => {';
/** The example, telling this script which colour its lamp has, and what is in the file beside it. */
const MOON = (await readFile(join(root, 'plugins/moon-deck.js'), 'utf8')).replace(
  CHOOSE,
  `fetch(new URL('./assets/note.txt', ctx.url)).then((r) => r.text()).then((text) => (window.moonNote = text)); ${CHOOSE} window.moonColor = next % COLORS.length;`,
);
const newer = MOON.replace("name: 'Moon Deck',\n  description", "name: 'Moon Deck 2',\n  description");
if (newer === MOON || !MOON.includes('moonNote')) throw new Error('the example plugin no longer has the lines that this script changes');
const folder = join(profile, 'moon-deck');
async function writePlugin(script, note) {
  await mkdir(join(folder, 'assets'), { recursive: true });
  await writeFile(join(folder, 'moon-deck.js'), script);
  await writeFile(join(folder, 'assets/note.txt'), note);
}
/** Through the browser's own window for picking files. */
async function pick(role) {
  const [chooser] = await Promise.all([
    pages[role].waitForEvent('filechooser'),
    pages[role].evaluate(() => window.__vrLobbyDiag().roomCheck.plugins.part.window.actions.addFolder()),
  ]);
  await chooser.setFiles(folder);
}

const lobby = `plugins${Date.now().toString(36)}`;
const pages = {};
const ready = (page) => page.waitForFunction(() => typeof window.__vrLobbyDiag === 'function' && window.__vrLobbyDiag().roomCheck?.plugins?.part, null, { timeout: 60_000 });
async function open(role) {
  const page = (pages[role] = await context.newPage());
  page.on('pageerror', (err) => failures.push(`${role}: page error: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error' || /\[(plugins?|sync)/.test(msg.text())) console.log(`    (${role}) ${msg.text().slice(0, 300)}`);
  });
  await page.goto(`${origin}/?transport=local&room=${lobby}&role=${role}&autoupdate=0`);
  await ready(page);
}
async function reload(role) {
  await pages[role].reload();
  await ready(pages[role]);
}

/** What one page says of it all. */
const state = (page) =>
  page.evaluate(() => {
    const d = window.__vrLobbyDiag();
    const { host } = d.roomCheck.plugins.part;
    return {
      joined: d.peerState === 'connected',
      room: d.roomCheck.rooms.current(),
      plugins: host.view().plugins.map((p) => `${p.name}:${p.state}${p.problem ? ` (${p.problem})` : ''}`).join(),
      shown: host.interactable !== null,
      screens: host.screens().length,
      friend: host.view().plugins.map((p) => p.friend).join(),
      note: window.moonNote ?? null,
      color: window.moonColor ?? null,
      asking: d.roomCheck.keeping.conflicts().join(),
    };
  });

/** Waits until both pages are as `want` says, each of its fields alike or by role. */
async function expect(step, want) {
  let problems = [];
  for (let i = 0; i < 50; i++) {
    problems = [];
    for (const role of ['host', 'guest']) {
      const now = await state(pages[role]);
      for (const [field, wished] of Object.entries({ joined: true, asking: '', ...want })) {
        const wish = wished !== null && typeof wished === 'object' ? wished[role] : wished;
        if (now[field] !== wish) problems.push(`${role}: ${field} is ${JSON.stringify(now[field])}, not ${JSON.stringify(wish)}`);
      }
    }
    if (problems.length === 0) break;
    await pages.host.waitForTimeout(400);
  }
  for (const problem of problems) failures.push(`${step}: ${problem}`);
  console.log(`${problems.length === 0 ? 'ok  ' : 'FAIL'} ${step}${problems.map((p) => `\n       ${p}`).join('')}`);
  if (shots) for (const role of ['host', 'guest']) await pages[role].screenshot({ path: join(shots, `${step.replace(/\W+/g, '-')}-${role}.png`) });
}
const host = (role, run, arg) => pages[role].evaluate(`(${run})(window.__vrLobbyDiag().roomCheck.plugins.part.host, ${JSON.stringify(arg ?? null)})`);
/** The player's yes to what the friend offers, as the Share files window gives it. */
async function accept(role) {
  const waiting = () => {
    const { files } = window.__vrLobbyDiag().roomCheck.fileShare.part;
    return files.list().find((share) => share.direction === 'in' && share.kind === 'plugin' && share.state === 'offered');
  };
  await pages[role].waitForFunction(waiting, null, { timeout: 20_000 });
  const question = await pages[role].evaluate(`(() => {
    const { files } = window.__vrLobbyDiag().roomCheck.fileShare.part;
    const share = (${waiting})();
    void files.accept(share.id);
    return files.question(share);
  })()`);
  console.log(`     ${role} is asked: ${question}`);
}
const LOBBY = { room: 'lobby', shown: false, screens: 0 };
const DECK = { room: 'moon-deck', shown: true, screens: { host: 1, guest: 0 } };

try {
  await Promise.all([open('host'), open('guest')]);
  await expect('no plugins yet', { ...LOBBY, plugins: '' });

  for (const role of ['host', 'guest']) {
    await pages[role].evaluate(() => document.getElementById('btn-plugins').click());
    await pages[role].waitForFunction(() => window.__vrLobbyDiag().roomCheck.plugins.part.window?.open);
  }
  await writePlugin(MOON, 'first');
  await pick('host');
  await expect('one adds it, for themselves', { ...LOBBY, plugins: { host: 'Moon Deck:on', guest: '' }, note: { host: 'first', guest: null } });
  await host('host', "(h) => h.share('moon-deck')");
  await accept('guest');
  await expect('the other downloads it and both have it', { ...LOBBY, plugins: 'Moon Deck:on', note: 'first', friend: { host: 'Guest has it too', guest: 'Host has it too' } });

  await host('guest', "(h) => h.portal('moon-deck')");
  for (const role of ['host', 'guest']) await pages[role].evaluate(() => document.getElementById('btn-plugins').click());
  await expect('a portal stands in the lobby', LOBBY);
  await host('guest', "(h) => h.go('moon-deck')");
  await expect('both are in its room', DECK);
  await host('guest', "(h) => { h.interactable.press('flat'); }");
  await expect('a press of one reaches both', { ...DECK, color: 1 });
  await reload('guest');
  await expect('a reload in its room', { ...DECK, plugins: 'Moon Deck:on', note: 'first' });

  await writePlugin(newer, 'second');
  await pages.guest.evaluate(() => document.getElementById('btn-plugins').click());
  await pages.guest.waitForFunction(() => window.__vrLobbyDiag().roomCheck.plugins.part.window?.open);
  await pick('guest');
  await expect('a newer version runs where it was added, and the other goes on', { ...DECK, plugins: { host: 'Moon Deck:on', guest: 'Moon Deck 2:on' } });
  await accept('host');
  await expect('it was offered by itself, and both run it', { ...DECK, plugins: 'Moon Deck 2:on', note: 'second' });

  await host('host', "(h) => h.remove('moon-deck')");
  await expect('one removes it and the other keeps it', { plugins: { host: '', guest: 'Moon Deck 2:on' }, shown: { host: false, guest: true } });
  await host('guest', "(h) => h.remove('moon-deck')");
  await Promise.all([reload('host'), reload('guest')]);
  await expect('it stays removed', { shown: false, plugins: '' });
} catch (err) {
  failures.push(`the run stopped: ${err?.stack ?? err}`);
} finally {
  await context.close();
  server.close();
  await rm(profile, { recursive: true, force: true }).catch(() => {});
}

if (failures.length > 0) {
  console.error(`\n${failures.length} problem(s):\n${failures.map((f) => `  ${f}`).join('\n')}`);
  process.exit(1);
}
console.log('\nPlugins: all steps passed.');
