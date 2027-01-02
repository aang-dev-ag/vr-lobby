#!/usr/bin/env node
/**
 * Checks rooms and portals (docs/ROOMS.md) in two real Chromium pages joined over `?transport=local`, each with
 * a database of its own: the host builds in the lobby and starts a rule script, goes to a new room, both build
 * there, either page is reloaded, the guest takes both back, and a portal is stepped through. After each step
 * both pages must be in the same room with the same things, and a room must come back as it was left.
 *
 *   pnpm build
 *   node scripts/check-rooms.mjs [--dist dist] [--shots folder]
 *
 * In the lobby the host also has a window open and a screen shared: neither may be in the other room for anybody,
 * nor the lobby's table and boards, nor its agent until it is called; all of it is back with the lobby, also after reloads in the other room.
 *
 * Playwright as for check-room-cycles.mjs (PLAYWRIGHT, CHROME). Not covered: a headset, real signaling, a
 * friend's page from before there were rooms (rooms.test.ts has that), a bridge and its agents.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const root = resolve(args.includes('--dist') ? args[args.indexOf('--dist') + 1] : join(dirname(fileURLToPath(import.meta.url)), '..', 'dist'));
const shots = args.includes('--shots') ? resolve(args[args.indexOf('--shots') + 1]) : null;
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

/** Before the page's own scripts: a database and a store channel per role, as two browsers have. */
function ownDatabase() {
  const role = new URLSearchParams(location.search).get('role') ?? 'solo';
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

/** What "Share" captures here, as no screen can be picked: a picture that changes. */
function fakeScreen() {
  navigator.mediaDevices.getDisplayMedia = async () => {
    const canvas = document.createElement('canvas');
    [canvas.width, canvas.height] = [320, 180];
    const ctx = canvas.getContext('2d');
    setInterval(() => {
      ctx.fillStyle = `hsl(${(Date.now() / 20) % 360} 80% 50%)`;
      ctx.fillRect(0, 0, 320, 180);
    }, 100);
    return canvas.captureStream(10);
  };
}

const SWING = `
const from = world.get('lift').pos;
world.vars.ticks = 0;
world.on('tick', ({ time }) => { world.vars.ticks++; world.setPose('lift', [from[0], from[1] + 0.2 * Math.sin(time * 3), from[2]]); });
`;

const inPage = {
  async snapshot() {
    const d = window.__vrLobbyDiag();
    const things = [...d.worldStore.entities()].map((e) => `${e.id}${e.material?.color ?? ''}`).sort();
    return {
      peer: d.peerState,
      room: d.roomCheck.rooms.current(),
      things,
      gravity: d.worldStore.physics.gravity[1],
      panels: [...d.elements.map((e) => `window ${e.title}`), ...(d.screenPositions.local ? ['own screen'] : []), ...(d.screenPositions.remote ? ['their screen'] : []), ...(d.furnished ? ['furniture'] : [])].sort(),
      puppets: d.world.actors.shown.map(({ actor }) => actor.name).sort(),
      rules: d.roomCheck.rules().list().map((s) => `${s.name}:${s.state}`).sort(),
      asking: d.roomCheck.keeping.conflicts(),
      rooms: (await d.roomCheck.rooms.ops.room_list()).rooms.map((r) => `${r.id}:${r.things}`).sort(),
    };
  },
  spawn(spec) {
    window.__vrLobbyDiag().worldStore.spawn(spec);
  },
  async window(title) {
    await window.__vrLobbyDiag().roomCheck.windows.window_show({ id: 'board', place: 'left', code: `root = Window("${title}", [a])\na = Text("Only here")` });
  },
  /** There is no bridge here: what it would list is given to the keeper of the bodies, at each of its looks. */
  agent() {
    const { actors } = window.__vrLobbyDiag().world;
    actors.keeper.clear = () => actors.keeper.sync([{ key: 'a1', name: 'Scout', state: 'idle', to: { id: 'a1', name: 'Scout' }, home: 'agent:Scout' }], performance.now());
    actors.spawn({ id: 'goalie', name: 'Goalie', pos: [-1, 1.4, -1] });
  },
  call() {
    return window.__vrLobbyDiag().world.actors.keeper.bring('a1');
  },
  async script(script) {
    await window.__vrLobbyDiag().roomCheck.games.agentRules.load({ name: 'swing', script });
  },
  async go(room) {
    return (await window.__vrLobbyDiag().roomCheck.rooms.ops.room_go({ room })).room;
  },
  physics(config) {
    window.__vrLobbyDiag().worldStore.setPhysics(config);
  },
  liftY() {
    return window.__vrLobbyDiag().worldStore.get('lift')?.pos[1] ?? null;
  },
};
const call = (page, name, input) => page.evaluate(`(${inPage[name].toString().replace(/^(async )?\w+/, '$1function')})(${JSON.stringify(input ?? null)})`);

const failures = [];
const profile = await mkdtemp(join(tmpdir(), 'rooms-'));
const context = await chromium.launchPersistentContext(profile, {
  headless: true,
  ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}),
  permissions: ['microphone'],
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--disable-features=WebRtcHideLocalIpsWithMdns'],
});
await context.addInitScript(ownDatabase);
await context.addInitScript(fakeScreen);

const lobby = `rooms${Date.now().toString(36)}`;
const pages = {};
const ready = (page) => page.waitForFunction(() => typeof window.__vrLobbyDiag === 'function' && window.__vrLobbyDiag().roomCheck?.rooms !== undefined, null, { timeout: 60_000 });
async function open(role) {
  const page = await context.newPage();
  page.on('pageerror', (err) => failures.push(`${role}: page error: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'warning' && /\[(sync|world|rules|rooms)\]/.test(msg.text())) console.log(`    (${role}) ${msg.text().slice(0, 300)}`);
  });
  await page.goto(`${origin}/?transport=local&room=${lobby}&role=${role}&autoupdate=0`);
  await ready(page);
  pages[role] = page;
}
async function reload(role) {
  await pages[role].reload();
  await ready(pages[role]);
}

/** Waits until both pages are joined and say the same for two seconds, then gives what they say. */
async function both() {
  let last = '';
  let still = 0;
  let shots = [];
  for (let i = 0; i < 60 && still < 4; i++) {
    await pages.host.waitForTimeout(500);
    shots = await Promise.all([call(pages.host, 'snapshot'), call(pages.guest, 'snapshot')]);
    const now = JSON.stringify(shots);
    still = now === last && shots.every((s) => s.peer === 'connected') ? still + 1 : 0;
    last = now;
  }
  await pages.host.waitForTimeout(3000);
  return Promise.all([call(pages.host, 'snapshot'), call(pages.guest, 'snapshot')]);
}

async function expect(step, want) {
  const [host, guest] = await both();
  const problems = [];
  for (const [role, shot] of [['host', host], ['guest', guest]]) {
    if (shot.room !== want.room) problems.push(`${role} is in "${shot.room}", not "${want.room}"`);
    if (JSON.stringify(shot.things) !== JSON.stringify(want.things)) problems.push(`${role} has ${JSON.stringify(shot.things)}, not ${JSON.stringify(want.things)}`);
    if (want.gravity !== undefined && shot.gravity !== want.gravity) problems.push(`${role} has gravity ${shot.gravity}, not ${want.gravity}`);
    if (want.rooms && JSON.stringify(shot.rooms) !== JSON.stringify(want.rooms)) problems.push(`${role} keeps ${JSON.stringify(shot.rooms)}, not ${JSON.stringify(want.rooms)}`);
    if (shot.asking.length > 0) problems.push(`${role} is asked to pick: ${shot.asking.join(', ')}`);
  }
  for (const [role, shot] of [['host', host], ['guest', guest]]) {
    if (want.panels && JSON.stringify(shot.panels) !== JSON.stringify(want.panels[role])) problems.push(`${role} sees ${JSON.stringify(shot.panels)}, not ${JSON.stringify(want.panels[role])}`);
    if (want.puppets && JSON.stringify(shot.puppets) !== JSON.stringify(want.puppets)) problems.push(`${role} sees the puppets ${JSON.stringify(shot.puppets)}, not ${JSON.stringify(want.puppets)}`);
    if (shots) await pages[role].screenshot({ path: join(shots, `${step.replace(/\W+/g, '-')}-${role}.png`) });
  }
  if (want.rules && JSON.stringify(host.rules) !== JSON.stringify(want.rules)) problems.push(`the host runs ${JSON.stringify(host.rules)}, not ${JSON.stringify(want.rules)}`);
  for (const problem of problems) failures.push(`${step}: ${problem}`);
  console.log(`${problems.length === 0 ? 'ok  ' : 'FAIL'} ${step}${problems.map((p) => `\n       ${p}`).join('')}`);
}

const ball = (id, color, x) => ({ id, pos: [x, 1, 0], shape: { kind: 'sphere', size: [0.1] }, material: { color } });
const PORTAL_LOBBY = ['portal-lobby-1#7dd3fc', 'portal-lobby-2#7dd3fc'];
const PORTAL_ARCADE = ['portal-arcade-1#7dd3fc', 'portal-arcade-2#7dd3fc'];

try {
  await open('host');
  await open('guest');
  await call(pages.host, 'spawn', ball('desk', '#8b5a2b', -1));
  await call(pages.host, 'spawn', { id: 'lift', pos: [1, 1, 0], shape: { kind: 'box', size: [0.3, 0.05, 0.3] }, material: { color: '#334155' }, body: { type: 'kinematic' } });
  await call(pages.host, 'script', SWING);
  await call(pages.host, 'agent');
  await call(pages.host, 'window', 'Lobby board');
  await pages.host.evaluate(() => document.getElementById('btn-share').click());
  const LOBBY = ['desk#8b5a2b', 'lift#334155'];
  const LOBBY_PANELS = { host: ['furniture', 'own screen', 'window Lobby board'], guest: ['furniture', 'their screen'] };
  const NO_PANELS = { host: [], guest: [] };
  await expect('the lobby, with a script running', { room: 'lobby', things: LOBBY, rules: ['swing:running'], panels: LOBBY_PANELS, puppets: ['Goalie', 'Scout'] });

  await call(pages.host, 'go', 'Arcade');
  await expect('the host takes both to a new room', { room: 'arcade', things: PORTAL_LOBBY, rules: [], gravity: -9.81, panels: NO_PANELS, puppets: [] });
  await call(pages.guest, 'go', 'Lobby');
  await expect('back in the lobby, its panels are there', { room: 'lobby', things: [...LOBBY, ...PORTAL_ARCADE].sort(), rules: ['swing:running'], panels: LOBBY_PANELS, puppets: ['Goalie', 'Scout'] });
  await call(pages.host, 'go', 'Arcade');
  await call(pages.host, 'call');
  await call(pages.host, 'window', 'Arcade board');
  const ARCADE_PANELS = { host: ['window Arcade board'], guest: ['their screen'] };

  await call(pages.host, 'spawn', ball('pinball', '#ef4444', 0));
  await call(pages.guest, 'spawn', ball('joystick', '#22c55e', 0.5));
  await call(pages.host, 'physics', { engine: 'simple', gravity: [0, -1.6, 0] });
  const ARCADE = ['joystick#22c55e', 'pinball#ef4444', ...PORTAL_LOBBY].sort();
  await expect('both build in the new room', { room: 'arcade', things: ARCADE, gravity: -1.6, panels: ARCADE_PANELS, puppets: ['Scout'] });

  await reload('guest');
  await expect('the guest reloads in the new room', { room: 'arcade', things: ARCADE, gravity: -1.6 });
  await reload('host');
  await expect('the host reloads in the new room', { room: 'arcade', things: ARCADE, gravity: -1.6, panels: ARCADE_PANELS });

  await call(pages.guest, 'go', 'Lobby');
  const LOBBY_NOW = [...LOBBY, ...PORTAL_ARCADE].sort();
  await expect('the guest takes both back to the lobby', { room: 'lobby', things: LOBBY_NOW, rules: ['swing:running'], gravity: -9.81, rooms: [`arcade:${ARCADE.length}`, `lobby:${LOBBY_NOW.length}`], panels: { host: ['furniture', 'window Lobby board'], guest: ['furniture', 'their screen'] } });
  const from = await call(pages.host, 'liftY');
  let moves = false;
  // Drawn by software, a page may take more than a second for a frame.
  for (let i = 0; i < 25 && !moves; i++) {
    await pages.host.waitForTimeout(200);
    moves = (await call(pages.host, 'liftY')) !== from;
  }
  if (!moves) failures.push('the script of the lobby does not move its lift after coming back');
  console.log(`${moves ? 'ok  ' : 'FAIL'} the lobby's script drives its lift again`);

  await reload('host');
  await reload('guest');
  await expect('both reload in the lobby', { room: 'lobby', things: LOBBY_NOW, rules: ['swing:running'], gravity: -9.81 });

  await call(pages.host, 'go', 'arcade');
  await expect('back in the arcade as it was left', { room: 'arcade', things: ARCADE, rules: [], gravity: -1.6, panels: ARCADE_PANELS });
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
console.log('\nRooms and portals: all steps passed.');
