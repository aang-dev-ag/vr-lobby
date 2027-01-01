#!/usr/bin/env node
/**
 * Checks that what is in the room comes back as it was: two real Chromium pages joined over `?transport=local`,
 * each with a database of its own, a game that is a rule script (fixed, driven and simulated parts, texts, a
 * sound, a window, variables), a second set built by an "agent" with a table of rules, the gizmo, and then
 * cycles of the events that used to lose things: the game started and stopped more often than any list is
 * long, a reload of either page, of both at once, with and without the friend there, the friend coming back,
 * the browser closed and opened, and a live update. After every event each entity is compared field by field
 * with what it was just before, on both pages, and so are the rule sets and their variables. A thing that is
 * there with nothing but an id counts as lost.
 *
 *   pnpm build
 *   node scripts/check-room-cycles.mjs [--new dist] [--next <dir of another build>] [--rounds 2] [--only <part of a step's name>]
 *
 * `--next`: a second build of the same code under another id (`VR_LOBBY_BUILD_ID=next pnpm exec vite build
 * --outDir <dir>`), which the pages are then updated to in place; without it the live update is not tried.
 * Playwright as for check-two-peers.mjs (PLAYWRIGHT, CHROME). About two minutes on one core.
 *
 * Not covered: a headset, hands (a thing held at the reload), real signaling, a bridge and its agents (the
 * agent's changes are made with the page's own operations, as its tools do), and a build before this one.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const arg = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const dirs = { new: resolve(arg('--new') ?? join(dirname(fileURLToPath(import.meta.url)), '..', 'dist')) };
if (arg('--next')) dirs.next = resolve(arg('--next'));
const ROUNDS = Number(arg('--rounds') ?? 2);
const only = arg('--only');
/** More than the 16 removals the comparison remembers of one id, and than a second's worth of anything else. */
const RESTARTS = 34;

const require = createRequire(import.meta.url);
let chromium;
try {
  ({ chromium } = require(process.env.PLAYWRIGHT ?? 'playwright'));
} catch {
  console.error('Playwright was not found. Set PLAYWRIGHT to the path of an installed "playwright" package.');
  process.exit(2);
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.wasm': 'application/wasm', '.mp3': 'audio/mpeg' };
/** `/live/` is the build that is published now, with the other's files still there. */
let live = 'new';
const server = createServer(async (req, res) => {
  const [, site, ...rest] = decodeURIComponent(new URL(req.url, 'http://localhost').pathname).split('/');
  const file = rest.join('/') || 'index.html';
  const tries = site === 'live' ? [live, ...Object.keys(dirs).filter((d) => d !== live)] : [site];
  for (const name of tries) {
    const root = dirs[name];
    const path = root && normalize(join(root, file));
    if (!path?.startsWith(root)) continue;
    try {
      const body = await readFile(path);
      res.writeHead(200, { 'Content-Type': TYPES[extname(path)] ?? 'application/octet-stream', 'Cache-Control': 'no-store' });
      res.end(body);
      return;
    } catch {
      // The other build may have it.
    }
  }
  res.writeHead(404);
  res.end();
});
await new Promise((done) => server.listen(Number(process.env.PORT ?? 0), '127.0.0.1', done));
const origin = `http://127.0.0.1:${server.address().port}`;

// --- The test data: nothing of a player's is read. ---

const TAG = 'g-golf';
/** As an agent writes a game after the tool's text: it builds everything itself, then moves and counts. */
const GOLF = `
const T = '${TAG}';
const wood = { color: '#8b5a2b', roughness: 0.9 };
const parts = [
  { id: 'rg-footl', pos: [-0.45, 0.03, -1.2], shape: { kind: 'box', size: [0.1, 0.06, 0.5] }, material: wood, body: { type: 'fixed' }, tags: [T] },
  { id: 'rg-footr', pos: [0.45, 0.03, -1.2], shape: { kind: 'box', size: [0.1, 0.06, 0.5] }, material: wood, body: { type: 'fixed' }, tags: [T] },
  { id: 'rg-rung1', pos: [0, 0.5, -1.2], shape: { kind: 'box', size: [0.9, 0.04, 0.04] }, material: { color: '#d22b2b' }, body: { type: 'fixed' }, tags: [T] },
  { id: 'rg-rung2', pos: [0, 0.9, -1.2], shape: { kind: 'box', size: [0.9, 0.04, 0.04] }, material: { color: '#2b6cd2' }, body: { type: 'fixed' }, tags: [T] },
  { id: 'rg-rung3', pos: [0, 1.3, -1.2], rot: [0, 0.1736482, 0, 0.9848078], shape: { kind: 'box', size: [0.9, 0.04, 0.04] }, material: { color: '#2bd26c', opacity: 0.8 }, body: { type: 'fixed' }, tags: [T] },
  { id: 'rg-pts3', pos: [0.55, 0.5, -1.2], label: { text: '3', size: 0.12 }, tags: [T] },
  { id: 'rg-line', pos: [0, 0.005, 0.6], scale: 2, shape: { kind: 'box', size: [1.2, 0.01, 0.02] }, material: { color: '#ffffff', emissive: '#404040' }, tags: [T] },
  { id: 'rg-tray', pos: [0.9, 0.4, -0.2], shape: { kind: 'box', size: [0.5, 0.04, 0.5] }, material: wood, body: { type: 'fixed', friction: 1 }, tags: [T] },
  { id: 'rg-bola1', pos: [0.8, 0.5, -0.2], shape: { kind: 'sphere', size: [0.05] }, material: { color: '#ffd000' }, body: { type: 'dynamic', mass: 0.2, restitution: 0.1, friction: 1, linear_damping: 2, angular_damping: 2 }, grabbable: true, tags: [T, 'bola'] },
  { id: 'rg-bola2', pos: [1.0, 0.5, -0.2], shape: { kind: 'box', size: [0.08, 0.08, 0.08] }, material: { color: '#00d0ff' }, body: { type: 'dynamic', mass: 0.2, restitution: 0.1, friction: 1 }, grabbable: true, tags: [T, 'bola'] },
  { id: 'rg-gate', pos: [-0.9, 0.6, -0.6], shape: { kind: 'box', size: [0.3, 0.3, 0.05] }, material: { color: '#aa00ff' }, body: { type: 'kinematic' }, tags: [T] },
  { id: 'rg-flag', pos: [-0.9, 1.2, -0.6], shape: { kind: 'box', size: [0.2, 0.1, 0.01] }, material: { color: '#ff8800' }, tags: [T] },
  { id: 'rg-goal', pos: [0, 0.9, -1.3], shape: { kind: 'box', size: [0.9, 1, 0.1] }, body: { type: 'fixed', sensor: true }, tags: [T] },
  { id: 'rg-score', pos: [0, 1.6, -1.2], label: { text: 'Score 0', size: 0.1, color: '#ffffff' }, tags: [T] },
  SOUND
];
for (const part of parts) await world.spawn(part);
const gate = world.get('rg-gate').pos;
const flag = world.get('rg-flag').pos;
world.on('tick', ({ time }) => {
  world.setPose('rg-gate', [gate[0] + 0.2 * Math.sin(time * 3), gate[1], gate[2]]);
  world.setPose('rg-flag', [flag[0], flag[1] + 0.1 * Math.sin(time * 3), flag[2]]);
});
world.on('point', async () => {
  world.vars.score += 1;
  await world.update('rg-score', { label: { text: 'Score ' + world.vars.score, size: 0.1, color: '#ffffff' } });
});
world.window.show('golf-board', 'root = Text("Golf")', { on: 'rg-score' }).catch((err) => world.log('window: ' + err.message));
`;
const DRIVEN = { 'rg-gate': 0, 'rg-flag': 1 };
const SIMULATED = ['rg-bola1', 'rg-bola2', 'desk-cup'];

const DESK = 'g-desk';
const DESK_PARTS = [
  { id: 'desk-top', pos: [-1.6, 0.7, 0.8], shape: { kind: 'box', size: [1, 0.05, 0.6] }, material: { color: '#553311' }, body: { type: 'fixed' }, tags: [DESK] },
  { id: 'desk-leg', pos: [-1.6, 0.35, 0.8], shape: { kind: 'cylinder', size: [0.05, 0.7] }, material: { color: '#222222', metalness: 0.5 }, tags: [DESK] },
  { id: 'diagram-board', pos: [-1.6, 1.4, 0.55], rot: [0.0871557, 0, 0, 0.9961947], shape: { kind: 'box', size: [0.9, 0.6, 0.03] }, material: { color: '#f4f4f4' }, tags: [DESK] },
  { id: 'diagram-title', pos: [-1.6, 1.8, 0.56], label: { text: 'Plan', size: 0.08 }, tags: [DESK] },
  { id: 'desk-cup', pos: [-1.5, 0.8, 0.8], shape: { kind: 'cylinder', size: [0.04, 0.1] }, material: { color: '#cc2222' }, body: { type: 'dynamic', mass: 0.3, friction: 1 }, grabbable: true, tags: [DESK] },
  { id: 'lone-lamp', pos: [1.8, 0.5, 1.2], shape: { kind: 'sphere', size: [0.12] }, material: { color: '#ffffaa', emissive: '#ffff66' } },
];
const DESK_RULES = {
  name: 'work-desk',
  vars: { notes: 0, mode: 'draft' },
  rules: [{ when: { event: 'note' }, do: [{ add: { notes: 1 } }, { set: { mode: 'busy' } }, { update: { id: 'diagram-title', patch: { label: { text: 'Plan {notes}', size: 0.08 } } } }] }],
};

// --- In the page ---

/**
 * Before the page's own scripts: a database per role, since two tabs of one origin would share the one, and
 * with it a channel of their own for telling other tabs what was written: the two are different browsers.
 */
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

const inPage = {
  snapshot() {
    const d = window.__vrLobbyDiag();
    const round = (key, v) => (typeof v === 'number' ? Math.round(v * 1e4) / 1e4 : v);
    const entities = {};
    for (const { nid: _n, creator: _c, owner: _o, ...spec } of d.worldStore.entities()) entities[spec.id] = JSON.parse(JSON.stringify(spec, round));
    return {
      build: d.buildId,
      peer: d.peerState,
      entities,
      physics: JSON.parse(JSON.stringify(d.worldStore.physics, round)),
      rules: d.roomCheck.rules().list().map((s) => ({ name: s.name, kind: s.kind, state: s.state, vars: s.vars, log: s.log.slice(-3) })),
      games: d.roomCheck.games.list().map((g) => `${g.name}:${g.running}`),
      windows: d.elements.map((e) => e.title).sort(),
      asking: d.roomCheck.keeping.conflicts(),
      health: d.roomCheck.keeping.health?.() ?? null,
    };
  },
  /** Where a driven thing is, a few times: the middle of its way says where its script thinks it stands. */
  pose(id) {
    const e = window.__vrLobbyDiag().worldStore.get(id);
    return e ? [...e.pos] : null;
  },
  async build({ parts, rules }) {
    const d = window.__vrLobbyDiag();
    for (const part of parts) d.worldStore.spawn(part);
    await d.roomCheck.games.agentRules.load(rules);
  },
  async sound() {
    // A short click as a WAV file, made here: 800 samples of 8 bit.
    const samples = 800;
    const bytes = new Uint8Array(44 + samples);
    const view = new DataView(bytes.buffer);
    const text = (at, s) => [...s].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
    text(0, 'RIFF');
    view.setUint32(4, 36 + samples, true);
    text(8, 'WAVEfmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, 8000, true);
    view.setUint32(28, 8000, true);
    view.setUint16(32, 1, true);
    view.setUint16(34, 8, true);
    text(36, 'data');
    view.setUint32(40, samples, true);
    for (let i = 0; i < samples; i++) bytes[44 + i] = 128 + Math.round(60 * Math.sin(i / 3));
    const { hash } = await window.__vrLobbyDiag().roomCheck.media().assets.put(bytes, 'audio/wav');
    return hash;
  },
  async saveGame({ script, hash }) {
    const d = window.__vrLobbyDiag();
    await d.roomCheck.games.agentRules.load({ name: 'golf', script, vars: { score: 0 }, save: { title: 'Golf', tag: 'g-golf', assets: [hash] } });
  },
  async toggle(name) {
    await window.__vrLobbyDiag().roomCheck.games.toggle(name);
  },
  /** The gizmo of a set, taken by the right hand, carried until its handle is at `to` and turned `yaw`, then let go. */
  async carry({ key, to, yaw }) {
    const { arranger } = window.__vrLobbyDiag().roomCheck;
    const frames = (n) => new Promise((done) => {
      const step = () => (n-- > 0 ? requestAnimationFrame(step) : done());
      step();
    });
    // Plain objects that behave as the vectors the gizmo is given: it copies them into its own.
    const vec = (x, y, z) => window.__roomCheckVector(x, y, z);
    const origin = vec(0, 1.5, 3);
    const point = vec(0, 1, 0);
    arranger.pull(key);
    if (!arranger.carry('right', origin, point, undefined, 0)) return `the gizmo of ${key} could not be taken`;
    await frames(3);
    const len = Math.hypot(to[0] - 0, to[1] - 1.5, to[2] - 3);
    // The same distance along a new ray; the rig's turn is what turns it.
    arranger.aim('right', origin, vec((to[0] - 0) / len, (to[1] - 1.5) / len, (to[2] - 3) / len), undefined, yaw);
    await frames(6);
    if (!arranger.release('right', 'left')) return `the gizmo of ${key} was not let go`;
    await frames(3);
    return null;
  },
  update({ id, patch }) {
    window.__vrLobbyDiag().worldStore.update(id, patch);
  },
  emit(name) {
    window.__vrLobbyDiag().worldStore.emit({ name });
  },
  physics(config) {
    window.__vrLobbyDiag().worldStore.setPhysics(config);
  },
  save() {
    window.__vrLobbyDiag().roomCheck.keeping.save();
  },
};
const call = (page, name, input) => page.evaluate(`(${inPage[name].toString().replace(/^(async )?\w+/, '$1function')})(${JSON.stringify(input ?? null)})`);

// --- Comparing ---

const failures = [];
const fail = (step, text) => {
  failures.push(`${step}: ${text}`);
  console.log(`  FAIL ${text}`);
};
const DEFINING = ['shape', 'label', 'model', 'sound', 'material', 'body'];
const near = (a, b, by) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) <= by);
const turnedAlike = (a, b) => Array.isArray(a) && Array.isArray(b) && Math.abs(a.reduce((sum, v, i) => sum + v * b[i], 0)) > 0.999;

/** Every difference between a page's room and what it was. `where` names the page. */
function compare(step, where, was, now) {
  let bad = 0;
  const say = (text) => {
    bad++;
    fail(step, `${where}: ${text}`);
  };
  const ids = new Set([...Object.keys(was.entities), ...Object.keys(now.entities)]);
  for (const id of [...ids].sort()) {
    const [before, after] = [was.entities[id], now.entities[id]];
    if (!before) say(`"${id}" is there and was not: ${JSON.stringify(after)}`);
    else if (!after) say(`"${id}" is gone`);
    else if (!DEFINING.some((key) => key in after)) say(`"${id}" is empty, at ${JSON.stringify(after.pos)}: ${JSON.stringify(after)}`);
    else {
      for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
        if (key === 'pos' || key === 'rot') {
          // A script moves these all the time, and physics those: where they stand is compared below, loosely.
          if (id in DRIVEN) continue;
          const loose = SIMULATED.includes(id);
          // The friend's page is shown what a hand or the gizmo carries as the wire has it, to the millimetre,
          // until it joins again; what it keeps is the host's own number.
          const by = where === 'host' ? 2e-4 : 2e-3;
          const same = key === 'pos' ? near(before.pos, after.pos, loose ? 0.03 : by) : loose ? turnedAlike(before.rot, after.rot) : near(before.rot, after.rot, by) || near(before.rot, after.rot.map((v) => -v), by);
          if (!same) say(`"${id}" ${key} ${JSON.stringify(after[key])}, was ${JSON.stringify(before[key])}`);
        } else if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) say(`"${id}" ${key} ${JSON.stringify(after[key])}, was ${JSON.stringify(before[key])}`);
      }
    }
  }
  if (JSON.stringify(was.physics) !== JSON.stringify(now.physics)) say(`physics ${JSON.stringify(now.physics)}, was ${JSON.stringify(was.physics)}`);
  if (was.rules) {
    const sets = (s) => JSON.stringify(s.rules.map(({ name, kind, state, vars }) => ({ name, kind, state, vars })).sort((a, b) => (a.name < b.name ? -1 : 1)));
    if (sets(was) !== sets(now)) say(`rule sets ${sets(now)}, were ${sets(was)}; ${JSON.stringify(now.rules.map((s) => s.log))}`);
    if (JSON.stringify(was.games) !== JSON.stringify(now.games)) say(`games ${JSON.stringify(now.games)}, were ${JSON.stringify(was.games)}`);
    if (JSON.stringify(was.windows) !== JSON.stringify(now.windows)) say(`windows ${JSON.stringify(now.windows)}, were ${JSON.stringify(was.windows)}`);
  }
  if (now.asking.length > 0) say(`the two copies differ, and a player is asked to pick: ${now.asking.join(', ')}`);
  if (now.health && (now.health.empty > 0 || now.health.refused > 0)) say(`the room's own check counted ${JSON.stringify(now.health)}`);
  return bad;
}

/** The middle of the way a driven thing goes, over a little more than one swing. */
async function middle(page, id) {
  let [low, high] = [Infinity, -Infinity];
  for (let i = 0; i < 24; i++) {
    const pos = await call(page, 'pose', id);
    if (!pos) return null;
    const v = pos[DRIVEN[id]];
    low = Math.min(low, v);
    high = Math.max(high, v);
    await page.waitForTimeout(100);
  }
  return { at: (low + high) / 2, swing: high - low };
}

// --- The run ---

const profile = await mkdtemp(join(tmpdir(), 'room-cycles-'));
let context;
async function launch() {
  context = await chromium.launchPersistentContext(profile, {
    headless: true,
    ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}),
    permissions: ['microphone'],
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--disable-features=WebRtcHideLocalIpsWithMdns'],
  });
  await context.addInitScript(ownDatabase);
  await context.addInitScript(() => {
    window.__roomCheckVector = (x, y, z) => {
      const v = { x, y, z };
      v.copy = (o) => Object.assign(v, { x: o.x, y: o.y, z: o.z });
      v.clone = () => window.__roomCheckVector(v.x, v.y, v.z);
      v.sub = (o) => Object.assign(v, { x: v.x - o.x, y: v.y - o.y, z: v.z - o.z });
      v.normalize = () => {
        const n = Math.hypot(v.x, v.y, v.z) || 1;
        return Object.assign(v, { x: v.x / n, y: v.y / n, z: v.z / n });
      };
      v.distanceTo = (o) => Math.hypot(v.x - o.x, v.y - o.y, v.z - o.z);
      return v;
    };
  });
}

const room = `cycles${Date.now().toString(36)}`;
const pages = { host: null, guest: null };
const errors = [];
async function open(role, site = 'live') {
  const page = await context.newPage();
  page.on('pageerror', (err) => errors.push(`${role}: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'warning' && /\[(sync|world|rules|room)\]/.test(msg.text())) console.log(`    (${role}) ${msg.text().slice(0, 300)}`);
  });
  await page.goto(`${origin}/${site}/?transport=local&room=${room}&role=${role}&autoupdate=0`);
  await ready(page);
  pages[role] = page;
  return page;
}
const ready = (page) => page.waitForFunction(() => typeof window.__vrLobbyDiag === 'function' && window.__vrLobbyDiag().roomCheck !== undefined, null, { timeout: 60_000 });
async function reload(role) {
  await pages[role].reload();
  await ready(pages[role]);
}
const here = () => Object.entries(pages).filter(([, page]) => page && !page.isClosed());

/** Waits until the pages hold still: joined where there are two, every running script up, nothing coming or going. */
async function settled(want) {
  const all = here();
  let last = '';
  let still = 0;
  for (let i = 0; i < 80; i++) {
    await all[0][1].waitForTimeout(500);
    const shots = await Promise.all(all.map(([, page]) => call(page, 'snapshot')));
    const joined = all.length < 2 || shots.every((s) => s.peer === 'connected');
    const sets = shots[0].rules.map((s) => `${s.name}:${s.state}`).sort().join();
    const counts = shots.map((s) => Object.keys(s.entities).length);
    const now = `${joined}|${sets}|${counts}|${shots.map((s) => s.windows)}`;
    const enough = !want || (joined && want.rules.every((r) => sets.includes(`${r.name}:${r.state}`)) && counts.every((n) => n === Object.keys(want.entities).length));
    still = now === last && enough ? still + 1 : 0;
    last = now;
    if (still >= 4) break;
  }
  // The comparison of the two copies answers within a second, and its window waits two more.
  await all[0][1].waitForTimeout(all.length > 1 ? 3500 : 1500);
}

/** After an event: every page against what the host's room was just before. */
async function check(step, was) {
  if (only && !step.includes(only)) return;
  await settled(was);
  let bad = 0;
  for (const [role, page] of here()) {
    const now = await call(page, 'snapshot');
    // The friend's page runs none of the host's sets and has none of its games.
    bad += compare(step, role, role === 'host' ? was : { ...was, rules: null }, now);
    if (role !== 'host') continue;
    for (const id of Object.keys(DRIVEN)) {
      const before = was.middles[id];
      let after = await middle(page, id);
      // A machine that is busy for a moment shows too little of the way: it is looked at once more.
      if (after && after.swing < before.swing * 0.9) after = await middle(page, id);
      if (!after || Math.abs(after.at - before.at) > 0.03 || after.swing < before.swing / 2) {
        bad++;
        fail(step, `host: "${id}" swings about ${after?.at.toFixed(3)} by ${after?.swing.toFixed(3)}, was about ${before.at.toFixed(3)} by ${before.swing.toFixed(3)}`);
      }
    }
  }
  for (const error of errors.splice(0)) {
    bad++;
    fail(step, `page error: ${error}`);
  }
  console.log(`${bad === 0 ? 'ok  ' : 'FAIL'} ${step}`);
}

/** The host's room as it is, to compare with afterwards. Places are written down a second after things rest. */
async function remember() {
  await settled();
  // What still rolls would be somewhere else by the time it is compared.
  let last = '';
  for (let i = 0; i < 30; i++) {
    const now = JSON.stringify(await Promise.all(SIMULATED.map((id) => call(pages.host, 'pose', id))));
    if (now === last) break;
    last = now;
    await pages.host.waitForTimeout(500);
  }
  await pages.host.waitForTimeout(1500);
  const was = await call(pages.host, 'snapshot');
  was.middles = {};
  for (const id of Object.keys(DRIVEN)) was.middles[id] = await middle(pages.host, id);
  return was;
}

async function restarts(times) {
  for (let i = 0; i < times; i++) {
    await call(pages.host, 'toggle', 'golf');
    await call(pages.host, 'toggle', 'golf');
    // Now and then long enough for the two pages to tell each other, mostly not.
    if (i % 8 === 7) await pages.host.waitForTimeout(700);
  }
  await pages.host.waitForFunction(() => window.__vrLobbyDiag().roomCheck.rules().list().some((s) => s.name === 'golf' && s.state === 'running'), null, { polling: 250 });
  // No player carries a game off between its script's reading where a part stands and first moving it, a frame or
  // two later; on a slow machine this check did.
  await pages.host.waitForTimeout(1000);
}

let step = 0;
let lampHome = null;
/** What a player and an agent do between two reloads; each round a little differently. */
async function play(round) {
  const n = ++step;
  const carry = (key, to, yaw) => call(pages.host, 'carry', { key, to, yaw });
  let problem = await carry(`group:${TAG}`, [0.4 * n - 0.6, 1, -0.3], 0.5 * n);
  problem ??= await carry(`group:${DESK}`, [0.2 * n - 1, 1, 1], 0.7 * n);
  // Carried away by a player, and then put back where it was made by an agent, turned: the record of where the
  // players had it still says "made there, belongs over here", and a reload must not act on it again.
  lampHome ??= await call(pages.host, 'pose', 'lone-lamp');
  problem ??= await carry('world:lone-lamp', [1, 1, 1], 0.4 * n);
  const half = 0.2 * n;
  await call(pages.host, 'update', { id: 'lone-lamp', patch: { pos: lampHome, rot: [0, Math.sin(half), 0, Math.cos(half)] } });
  if (problem) fail(`round ${round}`, problem);
  await call(pages.host, 'update', { id: 'rg-rung1', patch: { material: { color: n % 2 ? '#101010' : '#f0f0f0', roughness: 0.3 } } });
  await call(pages.host, 'update', { id: 'rg-pts3', patch: { label: { text: `3 (${n})`, size: 0.12 } } });
  await call(pages.host, 'update', { id: 'diagram-board', patch: { scale: 1 + n / 10, material: { color: '#e0e0ff' } } });
  await call(pages.host, 'update', { id: 'rg-bola1', patch: { linvel: [0.3, 1, 0] } });
  await call(pages.host, 'update', { id: 'desk-leg', patch: { tags: [DESK, `round-${n}`], grabbable: false } });
  await call(pages.host, 'physics', { engine: 'simple', gravity: [0, -9.81 + n / 10, 0] });
  for (let i = 0; i < 2; i++) {
    await call(pages.host, 'emit', 'point');
    await call(pages.host, 'emit', 'note');
    await pages.host.waitForTimeout(150);
  }
}

await launch();
try {
  await open('host');
  const hash = await call(pages.host, 'sound');
  const script = GOLF.replace('SOUND', `{ id: 'rg-bell', pos: [0, 1.5, -1.2], shape: { kind: 'sphere', size: [0.04] }, material: { color: '#cccc00' }, sound: { asset: '${hash}', volume: 0.5, ref_distance: 2 }, tags: [T] },`);
  await call(pages.host, 'build', { parts: DESK_PARTS, rules: DESK_RULES });
  await call(pages.host, 'saveGame', { script, hash });
  let was = await remember();
  const built = Object.keys(was.entities).length;
  if (built !== 15 + DESK_PARTS.length || was.rules.some((s) => s.state !== 'running')) throw new Error(`the test's own room did not come up: ${built} things, ${JSON.stringify(was.rules)}`);
  console.log(`built ${built} things and ${was.rules.length} rule sets`);

  for (let round = 1; round <= ROUNDS; round++) {
    console.log(`--- round ${round} ---`);
    await restarts(RESTARTS);
    await check(`${round}: the game was started and stopped ${RESTARTS} times, alone`, { ...(await remember()) });
    await play(round);
    was = await remember();
    await reload('host');
    await check(`${round}: the host reloads, alone`, was);
    await reload('host');
    await check(`${round}: the host reloads again, alone`, was);

    if (pages.guest && !pages.guest.isClosed()) await pages.guest.close();
    await open('guest');
    await check(`${round}: the friend comes`, was);
    await reload('guest');
    await check(`${round}: the friend reloads`, was);
    await reload('host');
    await check(`${round}: the host reloads with the friend there`, was);

    await restarts(RESTARTS);
    await play(round);
    was = await remember();
    await check(`${round}: started and stopped ${RESTARTS} times and moved, together`, was);
    await Promise.all([reload('host'), reload('guest')]);
    await check(`${round}: both reload at once`, was);
    await reload('guest');
    await reload('host');
    await check(`${round}: the friend reloads, then the host`, was);

    if (dirs.next) {
      // Both are on the build that was live until now, and each takes the other one in place.
      live = live === 'new' ? 'next' : 'new';
      for (const role of round % 2 ? ['host', 'guest'] : ['guest', 'host']) {
        const took = await pages[role].evaluate(() => window.__vrLobbyDiag().applyUpdate());
        if (!took) fail(`round ${round}`, `the ${role}'s page did not take the update`);
        await pages[role].waitForTimeout(1500);
        await ready(pages[role]);
        await check(`${round}: a live update of the ${role}'s page`, was);
      }
    }

    // The friend leaves, the host plays on and reloads, the friend comes back with what they kept.
    await pages.guest.close();
    await pages.host.waitForTimeout(1500);
    await play(round);
    was = await remember();
    await reload('host');
    await check(`${round}: the host reloads after the friend left`, was);
    await open('guest');
    await check(`${round}: the friend comes back with an older copy`, was);

    // The browser is closed and opened: what is on disk is all there is.
    await call(pages.host, 'save');
    await pages.host.waitForTimeout(800);
    await context.close();
    await launch();
    pages.guest = null;
    await open('host');
    await check(`${round}: the browser was closed and opened`, was);
    await open('guest');
    await check(`${round}: the friend comes after the browser was opened`, was);
    await pages.guest.close();
    await pages.host.waitForTimeout(1500);
  }
} catch (err) {
  fail('run', String(err?.stack ?? err));
} finally {
  await context?.close().catch(() => undefined);
  server.close();
  await rm(profile, { recursive: true, force: true }).catch(() => undefined);
}

console.log(failures.length === 0 ? 'The room came back as it was after every event.' : `${failures.length} differences:\n${failures.join('\n')}`);
process.exit(failures.length === 0 ? 0 : 1);
