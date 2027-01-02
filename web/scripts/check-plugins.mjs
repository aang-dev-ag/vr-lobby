#!/usr/bin/env node
/**
 * Checks plugins (docs/PLUGINS.md) in two real Chromium pages joined over `?transport=local`, each with a database
 * of its own, with the example plugin (public/plugins/moon-deck.js) at an address that this script answers for: one
 * player adds it, the other is asked and lets it run, a portal to its room, its surroundings and screen on both pages, a press that
 * reaches the friend's copy, a file that changes at its address, Update, a reload in the plugin's room, one that is
 * not reachable any more, and its removal.
 *
 *   pnpm build
 *   node scripts/check-plugins.mjs [--dist dist] [--shots <folder for pictures>]
 *
 * Playwright as for check-room-cycles.mjs (PLAYWRIGHT, CHROME). Not covered: a headset, real signaling, two computers.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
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
const ADDRESS = 'https://plugins.example/moon-deck.js';
const CHOOSE = 'const choose = (next) => {';
/** The example, telling this script which colour its lamp has. */
const MOON = (await readFile(join(root, 'plugins/moon-deck.js'), 'utf8')).replace(CHOOSE, `${CHOOSE} window.moonColor = next % COLORS.length;`);
const newer = MOON.replace("name: 'Moon Deck',\n  description", "name: 'Moon Deck 2',\n  description");
if (newer === MOON) throw new Error('the example plugin no longer has its name where this script changes it');
let served = MOON;
await context.route(ADDRESS, (route) =>
  served === null ? route.abort() : route.fulfill({ body: served, contentType: 'text/plain', headers: { 'Access-Control-Allow-Origin': '*' } }),
);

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
      plugins: host.view().plugins.map((p) => `${p.name}:${p.state}${p.asks ? ` asks ${p.asks}` : ''}${p.problem ? ` (${p.problem})` : ''}`).join(),
      shown: host.interactable !== null,
      screens: host.screens().length,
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
const LOBBY = { room: 'lobby', shown: false, screens: 0 };
const DECK = { room: 'moon-deck', shown: true, screens: { host: 1, guest: 0 } };

try {
  await Promise.all([open('host'), open('guest')]);
  await expect('no plugins yet', { ...LOBBY, plugins: '' });

  await pages.host.evaluate(() => document.getElementById('btn-plugins').click());
  await pages.host.waitForFunction(() => window.__vrLobbyDiag().roomCheck.plugins.part.window?.open);
  await host('host', '(h, url) => h.add(url)', ADDRESS);
  await expect('one adds it and the other is asked', { ...LOBBY, plugins: { host: 'Moon Deck:on', guest: 'moon-deck.js:asking asks new' } });
  await pages.guest.waitForFunction(() => window.__vrLobbyDiag().roomCheck.plugins.part.window?.open);
  await host('guest', '(h, url) => h.setOn(url, true)', ADDRESS);
  await expect('both have it', { ...LOBBY, plugins: 'Moon Deck:on' });

  await host('guest', "(h) => h.portal('moon-deck')");
  await pages.host.evaluate(() => document.getElementById('btn-plugins').click());
  await expect('a portal stands in the lobby', LOBBY);
  await host('guest', "(h) => h.go('moon-deck')");
  await expect('both are in its room', DECK);

  await host('guest', "(h) => { h.interactable.press('flat'); }");
  await expect('a press of one reaches both', { ...DECK, color: 1 });

  served = newer;
  await reload('guest');
  await expect('another file at the address changes nothing', { ...DECK, plugins: 'Moon Deck:on' });
  await host('guest', '(h, url) => h.update(url)', ADDRESS);
  await expect('an update is asked about too', { ...DECK, plugins: { host: 'Moon Deck:on asks update', guest: 'Moon Deck 2:on' } });
  await host('host', '(h, url) => h.setOn(url, true)', ADDRESS);
  await expect('both run the newer one', { ...DECK, plugins: 'Moon Deck 2:on' });

  served = null;
  await reload('host');
  await expect('a reload in its room without the address', { ...DECK, plugins: 'Moon Deck 2:on' });
  await pages.guest.evaluate(() => caches.delete('vr-lobby-plugins'));
  await reload('guest');
  await expect('a page without a copy gets the friend\'s', { ...DECK, plugins: 'Moon Deck 2:on' });

  await host('host', '(h, url) => h.remove(url)', ADDRESS);
  await expect('one removes it and both are without it', { shown: false, screens: 0, plugins: '' });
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
