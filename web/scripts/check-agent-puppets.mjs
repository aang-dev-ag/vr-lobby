#!/usr/bin/env node
/**
 * Checks in a real Chromium, with two connected pages in emulated headsets, that every agent a player can talk to
 * has a puppet in the room and that the talk button is for the puppet the player faces (docs/EMBODIED-AGENTS.md §3a):
 *
 *   pnpm build && node scripts/check-agent-puppets.mjs            in web/
 *
 * The lobby bridge of each player is a stand-in played with Playwright's `routeWebSocket`: it lists agents, hears
 * every recording as "hello" and notes the requests it is sent. Nothing real is spoken to.
 *
 * It needs Playwright with its Chromium and the `iwer` WebXR emulator, which are not dependencies of this package:
 * set PLAYWRIGHT and IWER to the paths of the installed packages if they are not found, and CHROME to a Chromium
 * if Playwright's own is not installed. OLD_DIST: the built page of the build before this one; with it the friend's
 * page is that build, which shows that the two get on (one version back). An emulator is not a headset.
 */
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
let playwright;
let iwer;
try {
  playwright = require(process.env.PLAYWRIGHT ?? 'playwright');
  iwer = readFileSync(join(process.env.IWER ?? dirname(require.resolve('iwer/package.json')), 'build', 'iwer.min.js'), 'utf8');
} catch {
  console.error('Playwright or iwer was not found. Set PLAYWRIGHT and IWER to the paths of the installed packages.');
  process.exit(2);
}

const DIST = { new: join(here, '..', 'dist'), ...(process.env.OLD_DIST ? { old: resolve(process.env.OLD_DIST) } : {}) };
for (const dir of Object.values(DIST)) {
  if (!existsSync(join(dir, 'index.html'))) {
    console.error(`There is no built page in ${dir}: run "pnpm build" first.`);
    process.exit(2);
  }
}
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.png': 'image/png' };
// Both builds from one origin, as the two pages find each other through a BroadcastChannel.
const server = createServer((req, res) => {
  const [, build, ...rest] = new URL(req.url, 'http://x').pathname.split('/');
  const root = DIST[build];
  const file = root && normalize(join(root, rest.join('/') || 'index.html'));
  if (!file || !file.startsWith(root) || !existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-store' });
  createReadStream(file).pipe(res);
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const ORIGIN = `http://localhost:${server.address().port}`;

const browser = await playwright.chromium.launch({
  ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}),
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-blink-features=WebXR', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
});

let failed = false;
const check = (ok, what) => {
  console.log(`${ok ? 'ok' : 'FAILED'}: ${what}`);
  if (!ok) failed = true;
};

/** A player's lobby bridge: the agents it lists, and what the page sent it. */
function standIn(context, port, agents) {
  const bridge = { socket: null, requests: [], results: [], agents };
  const list = () => JSON.stringify({ type: 'acp.agents', count: bridge.agents.length, agents: bridge.agents.map((a) => ({ client: 'stand-in', listening: true, ...a })) });
  bridge.setAgents = (next) => {
    bridge.agents = next;
    bridge.socket?.send(list());
  };
  let nextOp = 1;
  /** An op as the bridge sends it for a tool call of an agent; answers with the page's result. */
  bridge.op = async (page, op, args) => {
    const id = nextOp++;
    bridge.socket.send(JSON.stringify({ type: 'sys.op', id, op, args }));
    for (let i = 0; i < 100; i++) {
      const result = bridge.results.find((r) => r.id === id);
      if (result) return result;
      await page.waitForTimeout(100);
    }
    throw new Error(`the page did not answer ${op}`);
  };
  const routes = [
    context.routeWebSocket(new RegExp(`127\\.0\\.0\\.1:${port}/v2/page`), (ws) => {
      bridge.socket = ws;
      ws.onMessage((data) => {
        const m = JSON.parse(data);
        if (m.type === 'sys.result') bridge.results.push(m);
        if (m.type === 'acp.request') bridge.requests.push(m.request);
        if (m.type !== 'sys.hello') return;
        ws.send(JSON.stringify({ type: 'sys.welcome', protocol_version: 2, server_version: 'stand-in', capabilities: ['streaming_stt'] }));
        ws.send(list());
        ws.send(JSON.stringify({ type: 'acp.chat_history', messages: [] }));
      });
    }),
    context.routeWebSocket(new RegExp(`127\\.0\\.0\\.1:${port}/v1/listen`), (ws) => {
      ws.onMessage((data) => {
        if (typeof data === 'string' && data.includes('Finalize')) {
          ws.send(JSON.stringify({ type: 'Results', is_final: true, speech_final: true, from_finalize: true, channel: { alternatives: [{ transcript: 'hello' }] } }));
        }
      });
    }),
  ];
  bridge.ready = Promise.all(routes);
  bridge.link = `ws://127.0.0.1:${port}/v2/page?token=${'A'.repeat(43)}`;
  return bridge;
}

/** A fifth of a second of a tone, as the bridge's voice would send it. */
function tone() {
  const rate = 8000;
  const samples = rate / 5;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + samples * 2, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) wav.writeInt16LE(Math.round(8000 * Math.sin((i * 2 * Math.PI * 440) / rate)), 44 + i * 2);
  return wav.toString('base64');
}

/** As `BODY_GRACE_MS` in src/world/agentBodies.ts. */
const BODY_WAIT_MS = 8000;
const flat = (a, b) => Math.hypot(a[0] - b[0], a[2] - b[2]);
const errors = [];

/**
 * Puts the right controller into the gizmo over Builder's body and takes it out again, twice, for its menu; then
 * carries the body by the grip and back.
 */
async function touchGizmo(page, diag, until) {
  const sign = (d) => d.windows.signs.a1;
  const home = await page.evaluate(() => ({ head: window.__dev.position.toArray?.() ?? [window.__dev.position.x, window.__dev.position.y, window.__dev.position.z], hand: [window.__dev.controllers.right.position.x, window.__dev.controllers.right.position.y, window.__dev.controllers.right.position.z] }));
  const hand = (p) => page.evaluate((q) => window.__dev.controllers.right.position.set(...q), p);
  // The room is the tracking frame turned about the vertical and moved: three places of the hand say how.
  const tipAt = async (p) => {
    await hand(p);
    await page.waitForTimeout(500);
    return (await diag(page)).windows.tips[1];
  };
  const o = await tipAt([0, 1, 0]);
  const x = await tipAt([1, 1, 0]);
  const [cos, sin] = [x[0] - o[0], x[2] - o[2]];
  const tracked = (room) => {
    const [dx, dy, dz] = room.map((n, i) => n - o[i]);
    return [cos * dx + sin * dz, 1 + dy, -sin * dx + cos * dz];
  };
  await hand(home.hand);
  await until(page, 'an agent within reach has its gizmo over it', (d) => sign(d) !== null && d.menu === null);
  const shots = process.env.SHOTS;
  const at = tracked(sign(await diag(page)));
  await hand(at);
  await until(page, 'a controller’s tip put into the gizmo opens the agent’s menu', (d) => d.menu === 'agent:a1' && d.target?.id === 'a1');
  await page.waitForTimeout(800);
  await until(page, 'and staying in it does not close it again', (d) => d.menu === 'agent:a1');
  if (shots) await page.screenshot({ path: join(shots, 'agent-menu.png') });
  await hand(home.hand);
  await page.waitForTimeout(600);
  await hand(tracked(sign(await diag(page))));
  await until(page, 'touched again, it closes', (d) => d.menu === null);

  const bodyAt = (d) => d.shown.find((p) => p.own && p.actor.id === d.bodies.a1).actor.pos;
  const squeeze = (value) => page.evaluate((v) => window.__dev.controllers.right.updateButtonValue('squeeze', v), value);
  const before = bodyAt(await diag(page));
  await hand(home.hand);
  await page.waitForTimeout(600);
  const grip = tracked(sign(await diag(page)));
  await hand(grip);
  await page.waitForTimeout(400);
  await squeeze(1);
  await page.waitForTimeout(400);
  await hand([grip[0] + 0.3, grip[1], grip[2]]);
  await until(page, 'the grip on the gizmo carries the body', (d) => flat(bodyAt(d), before) > 0.15);
  await hand(grip);
  await until(page, 'and carries it back', (d) => flat(bodyAt(d), before) < 0.08);
  await squeeze(0);
  await hand(home.hand);
}

/**
 * One room with two players. `friendBuild`: the build the friend's page is of. Returns what both saw, for the run
 * with the build before to be compared with nothing: it only has to hold.
 */
async function run(friendBuild) {
  const older = friendBuild !== 'new';
  console.log(`\n--- the friend's page is ${older ? 'the build before this one' : 'this build'} ---`);
  const context = await browser.newContext({ permissions: ['microphone'], viewport: { width: 1000, height: 700 } });
  // Both players have turned the agents' voices on.
  await context.addInitScript(`${iwer}; window.__dev = new IWER.XRDevice(IWER.metaQuest3); window.__dev.installRuntime(); localStorage.setItem('vr-lobby.agentVoices', '1');`);
  const mine = standIn(context, 47981, [{ id: 'a1', name: 'Builder' }, { id: 'a2', name: 'Agent 2' }]);
  const theirs = standIn(context, 47982, [{ id: 'a1', name: 'Scout' }]);
  await Promise.all([mine.ready, theirs.ready]);

  const open = async (build, role, bridge) => {
    const page = await context.newPage();
    page.on('pageerror', (e) => errors.push(`${role}: ${e.message}`));
    await page.goto(`${ORIGIN}/${build}/?transport=local&room=puppets-${friendBuild}&role=${role}&autoupdate=0#agent=${encodeURIComponent(bridge.link)}`);
    return page;
  };
  const diag = (page) =>
    page.evaluate(() => {
      const d = window.__vrLobbyDiag();
      const { actors, link } = d.world;
      return { inVR: d.inVR, peer: d.peerState, link: link.state, pick: link.pick, target: link.target, shown: actors.shown, bodies: actors.bodies, without: actors.without, eyes: actors.eyeContact, menu: actors.menu, talk: d.world.talk, voice: d.world.voice, head: d.headWorld, forward: d.headForward, windows: actors.windows, status: document.getElementById('ai-talk-status')?.textContent ?? '' };
    });
  const until = async (page, what, probe, ms = 30000) => {
    const end = Date.now() + ms;
    for (;;) {
      const last = await diag(page);
      if (probe(last)) return check(true, what);
      if (Date.now() > end) {
        check(false, `${what}: ${JSON.stringify(last).slice(0, 900)}`);
        throw new Error('gave up');
      }
      await page.waitForTimeout(100);
    }
  };
  const pair = async (page) => {
    await page.bringToFront();
    if (!(await page.isVisible('#btn-ai-toggle'))) await page.click('#btn-ai-agent');
    if ((await diag(page)).link !== 'connected') await page.click('#btn-ai-toggle', { timeout: 5000 }).catch(() => undefined);
    await until(page, 'a page is paired with its stand-in bridge', (d) => d.link === 'connected');
  };

  const a = await open('new', 'host', mine);
  await until(a, 'the first page is up', (d) => d.peer !== undefined);
  await pair(a);
  const b = await open(friendBuild, 'guest', theirs);
  await until(a, 'the two pages are connected', (d) => d.peer === 'connected');
  await until(b, 'both ways', (d) => d.peer === 'connected');
  await pair(b);
  // The page before this one gives a body only when its player asks: it is asked.
  if (older) await b.evaluate(() => window.__vrLobbyDiag().world.actors.toggle());
  for (const page of [a, b]) {
    await page.bringToFront();
    await page.click('#btn-enter-vr');
    await until(page, 'a page is in VR (IWER)', (d) => d.inVR);
  }
  await a.bringToFront();

  // --- A puppet for each agent, named, seen by both.
  const own = (d) => d.shown.filter((s) => s.own).map((s) => s.actor);
  const friends = (d) => d.shown.filter((s) => !s.own).map((s) => s.actor);
  await until(a, 'each of the player\'s two agents has a puppet of its own, with its name', (d) => own(d).length === 2 && own(d).every((p) => p.agent) && ['Builder', 'Agent 2'].every((n) => own(d).some((p) => p.name === n)) && Object.keys(d.bodies).sort().join() === 'a1,a2');
  await until(b, 'the friend sees both, as agents\' bodies, by name', (d) => friends(d).length === 2 && friends(d).every((p) => p.agent) && friends(d).some((p) => p.name === 'Builder'));
  await until(a, 'the player sees the friend\'s agent as a puppet too', (d) => friends(d).length === 1 && friends(d)[0].name === 'Scout' && friends(d)[0].agent);
  const first = await diag(a);
  const byName = (d, name) => d.shown.find((s) => s.actor.name === name).actor;
  const all = first.shown.map((s) => s.actor.pos);
  check(all.every((p, i) => all.every((q, j) => i === j || flat(p, q) >= 0.44)), `no puppet stands on another: ${JSON.stringify(all.map((p) => p.map((n) => +n.toFixed(2))))}`);
  check(own(first).every((p) => flat(p.pos, first.head) >= 0.59 && flat(p.pos, first.head) < 2.5), 'the player\'s puppets stand beside them, not on them');
  const friendHead = (await diag(b)).head;
  check(own(first).every((p) => flat(p.pos, friendHead) > flat(p.pos, first.head)), `they are on the player's side of the room, away from the friend (player at ${first.head.map((n) => +n.toFixed(2))}, friend at ${friendHead.map((n) => +n.toFixed(2))})`);
  if (!older) check(friends(first).every((p) => flat(p.pos, first.head) > flat(p.pos, friendHead)), 'and the friend\'s agent stands on the friend\'s side');

  // --- The name follows lobby_set_name.
  mine.setAgents([{ id: 'a1', name: 'Builder' }, { id: 'a2', name: 'Painter' }]);
  await until(a, 'an agent that names itself is named on its puppet', (d) => own(d).some((p) => p.name === 'Painter') && own(d).length === 2 && d.bodies.a2 === first.bodies.a2);
  await until(b, 'for the friend as well', (d) => friends(d).some((p) => p.name === 'Painter') && friends(d).length === 2);

  // --- Coming up to a body and touching the icon over it opens its conversation.
  if (!older) await touchGizmo(a, diag, until);

  // --- Facing chooses.
  let yaw = 0;
  /** Turns the emulated headset until the player looks at a point in the room. */
  const face = async (point) => {
    for (let i = 0; i < 3; i++) {
      const d = await diag(a);
      const to = [point[0] - d.head[0], point[1] - d.head[1], point[2] - d.head[2]];
      yaw += Math.atan2(-to[0], -to[2]) - Math.atan2(-d.forward[0], -d.forward[2]);
      const pitch = Math.atan2(to[1], Math.hypot(to[0], to[2]));
      const [sy, cy, sp, cp] = [Math.sin(yaw / 2), Math.cos(yaw / 2), Math.sin(pitch / 2), Math.cos(pitch / 2)];
      await a.evaluate((q) => window.__dev.quaternion.set(...q), [cy * sp, sy * cp, -sy * sp, cy * cp]);
      await a.waitForTimeout(500);
    }
  };
  const button = (value) => a.evaluate((v) => window.__dev.controllers.left.updateButtonValue('x-button', v), value);
  /** Holds the talk button for a moment and lets go; answers with what the page showed while it was held. */
  const say = async () => {
    const before = mine.requests.length;
    await button(1);
    await until(a, 'the talk button is held, and the page listens', (d) => d.talk.state === 'listening');
    await a.waitForTimeout(1200);
    const held = await diag(a);
    if (process.env.SHOTS) await a.screenshot({ path: join(process.env.SHOTS, `held-${friendBuild}-${before}.png`) });
    await button(0);
    await until(a, 'let go, and what was said is on its way', (d) => d.talk.state === 'idle' && mine.requests.length > before, 20000);
    return { held, request: mine.requests.at(-1) };
  };

  const builder = byName(await diag(a), 'Builder');
  const painter = byName(await diag(a), 'Painter');
  await face(builder.pos);
  await until(a, 'facing a puppet makes its agent the one a press would address', (d) => d.talk.choice.kind === 'faced' && d.talk.choice.key === 'a1');
  let said = await say();
  check(said.held.talk.heard?.name === 'Builder' && said.held.talk.heard.how === 'faced' && said.held.talk.heardBody === first.bodies.a1, `while it is held the page knows who hears: ${JSON.stringify(said.held.talk.heard)}`);
  check(said.held.eyes === first.bodies.a1 && (await diag(a)).eyes === null, 'and that body looks at the player for as long, and no longer')
  check(said.held.talk.text.startsWith('Builder is listening'), `and says so in view: "${said.held.talk.text}"`);
  check(said.held.talk.indicator, 'on the indicator before the player\'s eyes');
  check(said.request.to === 'a1' && said.request.text === 'hello' && said.request.source === 'voice', `what was said went to that agent: ${JSON.stringify(said.request)}`);

  await face(painter.pos);
  await until(a, 'facing the other puppet chooses the other agent', (d) => d.talk.choice.kind === 'faced' && d.talk.choice.key === 'a2');
  said = await say();
  check(said.held.talk.heard?.name === 'Painter' && said.request.to === 'a2', `the other agent heard it: ${JSON.stringify(said.request)}`);

  // --- Nobody faced: the agent talked to last, and the player is told.
  await face([first.head[0], first.head[1] + 5, first.head[2] - 0.5]);
  await until(a, 'looking at the ceiling faces nobody', (d) => d.talk.choice.kind === 'last');
  said = await say();
  check(said.held.talk.heard?.how === 'last' && said.held.talk.text.startsWith('No puppet faced: Painter is listening'), `with no puppet faced the indicator says who hears instead: "${said.held.talk.text}"`);
  check(said.request.to === 'a2', 'and it goes to the agent that was talked to last');

  // --- The friend's agent is theirs.
  const scout = byName(await diag(a), 'Scout');
  await face(scout.pos);
  await until(a, 'facing the friend\'s agent', (d) => d.talk.choice.kind === 'friends');
  const sent = mine.requests.length;
  await button(1);
  await a.waitForTimeout(1500);
  const refused = await diag(a);
  await button(0);
  await a.waitForTimeout(1500);
  check(refused.talk.state === 'idle' && /Scout is .*'s agent and cannot hear you/.test(refused.status), `nothing is recorded, and the player is told why: "${refused.status}"`);
  check(mine.requests.length === sent && theirs.requests.length === 0, 'nobody is sent anything');

  // --- The list on the wrist, as before.
  await face(builder.pos);
  await a.evaluate(() => {
    const { link } = window.__vrLobbyDiag().world;
    link.nextPick(); // the list: any agent
    link.nextPick(); // Builder
    link.nextPick(); // Painter
  });
  await until(a, 'the wrist menu\'s button goes over to the list, and through it', (d) => d.pick === 'list' && d.target?.id === 'a2' && d.talk.choice.kind === 'list');
  said = await say();
  check(said.request.to === 'a2' && said.held.talk.heard?.name === 'Painter' && said.held.talk.heard.how === 'list', `with the list, the listed agent hears, whoever is faced: ${JSON.stringify(said.held.talk.heard)}`);
  await a.evaluate(() => window.__vrLobbyDiag().world.link.nextPick());
  await until(a, 'the next press goes back to facing', (d) => d.pick === 'puppet' && d.talk.choice.kind === 'faced' && d.talk.choice.key === 'a1');

  // --- A body in every sense: the tools without a name mean it.
  const byA2 = await mine.op(a, 'puppet_list', { by: 'a2' });
  check(byA2.ok && byA2.result.yours === first.bodies.a2, `puppet_list tells an agent which puppet is its own: ${byA2.result?.yours}`);
  const looked = await mine.op(a, 'puppet_look', { by: 'a1', player: 'mine' });
  check(looked.ok && looked.result.puppet.id === first.bodies.a1, 'a puppet tool without an id moves the caller\'s own body');
  const moved = await mine.op(a, 'puppet_move', { by: 'a2', pos: [painter.pos[0], painter.pos[1], painter.pos[2] - 0.6], speed: 3 });
  check(moved.ok && moved.result.id === first.bodies.a2, 'and the other agent\'s call moves the other body');
  await until(b, 'which the friend sees move', (d) => friends(d).some((p) => p.name === 'Painter' && Math.abs(p.pos[2] - (painter.pos[2] - 0.6)) < 0.1));
  const shot = await mine.op(a, 'screenshot', { by: 'a1', view: 'puppet', width: 256 });
  check(shot.ok, `an agent sees from its body (screenshot, view "puppet"): ${shot.ok ? 'a picture' : JSON.stringify(shot.error)}`);
  // A bridge of before does not say who calls: with the agent that is talked to, as it was.
  const unnamed = await mine.op(a, 'puppet_list', {});
  check(unnamed.ok && unnamed.result.yours === first.bodies.a2, `a bridge that does not say who calls gets the body of the agent that is talked to: ${unnamed.result?.yours}`);
  const caption = await mine.op(a, 'room_caption', { text: 'Here I am', agent: { id: 'a1', name: 'Builder' } });
  check(caption.ok, 'what an agent says is taken (it shows over its own body)');

  // --- Its voice comes from its body, for both players, and never from no place.
  const voice = (agent) => mine.op(a, 'speak', { audio_b64: tone(), mime: 'audio/wav', agent });
  await until(a, 'the friend listens for voices', (d) => d.voice.on && d.voice.friendListens);
  const spoken = await voice({ id: 'a1', name: 'Builder' });
  check(spoken.ok && spoken.result.from === 'body' && spoken.result.shared === true, `an agent that connected by itself is heard from its own body, and the friend is sent the sound: ${JSON.stringify(spoken.result ?? spoken.error)}`);
  const stranger = await voice({ id: 'a9', name: 'Nobody yet' });
  check(stranger.ok && stranger.result.from === 'body', `a voice whose agent has no body yet still has a place in the room: ${JSON.stringify(stranger.result ?? stranger.error)}`);

  // --- A page of the build before, with a bridge that says who calls: it does not look at `by`.
  if (older) {
    const list = await theirs.op(b, 'puppet_list', { by: 'a1' });
    const body = list.result?.yours;
    check(list.ok && typeof body === 'string', `the page of before answers puppet_list with \`by\` as it did without: ${JSON.stringify(list.result?.yours)}`);
    const turn = await theirs.op(b, 'puppet_look', { by: 'a1', player: 'mine' });
    const order = await theirs.op(b, 'puppet_catch', { by: 'a1', tag: 'ball' });
    const sense = await theirs.op(b, 'puppet_sense', { by: 'a1' });
    check(turn.ok && turn.result.puppet.id === body && order.ok && sense.ok, 'and carries out the other puppet ops with it');
  }

  // --- Sessions that end.
  const spot = byName(await diag(a), 'Builder').pos;
  mine.setAgents([{ id: 'a2', name: 'Painter' }]);
  await a.waitForTimeout(2500);
  check(own(await diag(a)).length === 2, 'a session that is gone for a moment keeps its puppet');
  mine.setAgents([{ id: 'a1', name: 'Builder' }, { id: 'a2', name: 'Painter' }]);
  await a.waitForTimeout(1500);
  const back = await diag(a);
  check(back.bodies.a1 === first.bodies.a1 && byName(back, 'Builder').pos.every((n, i) => Math.abs(n - spot[i]) < 1e-6), 'and has the same one, in the same place, when it is back');
  mine.setAgents([{ id: 'a2', name: 'Painter' }]);
  await until(a, 'a session that has ended loses its puppet after a wait', (d) => own(d).length === 1 && own(d)[0].name === 'Painter' && d.bodies.a1 === undefined, 20000);
  await until(b, 'and it leaves the friend\'s room as well', (d) => friends(d).length === 1 && friends(d)[0].name === 'Painter');
  mine.setAgents([{ id: 'a2', name: 'Painter' }, { id: 'a3', name: 'Agent 3' }]);
  await until(a, 'a new session gets a new puppet', (d) => own(d).length === 2 && d.bodies.a3 !== undefined);
  await until(b, 'which the friend sees', (d) => friends(d).length === 2 && friends(d).some((p) => p.name === 'Agent 3'));

  // --- A live update of the page: the bodies stay as they are, for both players.
  if (!older) {
    const was = await diag(a);
    const seen = friends(await diag(b));
    // The page asks for its index.html to see what the build is: it is given one that names another entry script.
    await a.route((url) => url.pathname === '/new/index.html', async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, body: (await response.text()).replace(/(src="[^"]*assets\/index-[^"]*\.js)"/, '$1?v=2"') });
    });
    const swapped = await a.evaluate(() => window.__vrLobbyDiag().applyUpdate());
    check(swapped === true, 'the page swaps a new build of itself in');
    await until(a, 'and is back in the room with its agents', (d) => d.link === 'connected' && d.inVR && own(d).length === 2, 40000);
    check(friends(await diag(a)).some((p) => p.name === 'Scout'), 'and knows the friend\'s puppet from the first moment, handed over by the build before');
    await a.waitForTimeout(BODY_WAIT_MS + 2000);
    const now = await diag(a);
    check(JSON.stringify(now.bodies) === JSON.stringify(was.bodies), `after a live update every agent has the body it had: ${JSON.stringify(now.bodies)}`);
    check(own(was).every((p) => own(now).some((q) => q.id === p.id && q.name === p.name && q.pos.every((n, i) => Math.abs(n - p.pos[i]) < 1e-6))), 'in the place it stood in, the one an agent had moved as well');
    const after = friends(await diag(b));
    check(after.length === 2 && seen.every((p) => after.some((q) => q.id === p.id && flat(q.pos, p.pos) < 0.01)), `and the friend sees the same two where they were: ${after.map((p) => p.name).join(', ')}`);
    check(friends(now).length === 1 && friends(now)[0].name === 'Scout', 'the page still knows the friend\'s puppet, which the friend did not tell of again');
    const again = await mine.op(a, 'puppet_list', { by: 'a2' });
    check(again.ok && again.result.yours === was.bodies.a2, 'an agent\'s tools still mean its body');
  }
  await context.close();
}

/**
 * Both players are in the room on the build before, as when this build is deployed, and their pages update
 * themselves to it one after the other.
 */
async function upgrade() {
  console.log('\n--- both pages are of the build before, and update themselves live ---');
  const context = await browser.newContext({ permissions: ['microphone'], viewport: { width: 1000, height: 700 } });
  await context.addInitScript(`${iwer}; window.__dev = new IWER.XRDevice(IWER.metaQuest3); window.__dev.installRuntime();`);
  const mine = standIn(context, 47983, [{ id: 'a1', name: 'Builder' }, { id: 'a2', name: 'Painter' }]);
  const theirs = standIn(context, 47984, [{ id: 'a1', name: 'Scout' }]);
  await Promise.all([mine.ready, theirs.ready]);
  // What a page of the build before is given when it asks what the build is: this build's page.
  await context.route((url) => url.pathname === '/old/index.html', async (route) => {
    const html = readFileSync(join(DIST.new, 'index.html'), 'utf8');
    await route.fulfill({ contentType: 'text/html', body: html.replace(/(src|href)="\.\/assets\//g, '$1="../new/assets/') });
  });
  const diag = (page) =>
    page.evaluate(() => {
      const d = window.__vrLobbyDiag();
      return { inVR: d.inVR, peer: d.peerState, link: d.world.link.state, pick: d.world.link.pick, shown: d.world.actors.shown, bodies: d.world.actors.bodies };
    });
  const until = async (page, what, probe, ms = 40000) => {
    const end = Date.now() + ms;
    for (;;) {
      const last = await diag(page);
      if (probe(last)) return check(true, what);
      if (Date.now() > end) {
        check(false, `${what}: ${JSON.stringify(last).slice(0, 900)}`);
        throw new Error('gave up');
      }
      await page.waitForTimeout(100);
    }
  };
  const open = async (role, bridge) => {
    const page = await context.newPage();
    page.on('pageerror', (e) => errors.push(`${role}: ${e.message}`));
    // It asks for the first page itself before the route above is of any use: that one is the build before.
    await page.goto(`${ORIGIN}/old/?transport=local&room=upgrade&role=${role}&autoupdate=0#agent=${encodeURIComponent(bridge.link)}`);
    await page.waitForFunction(() => typeof window.__vrLobbyDiag === 'function');
    await page.bringToFront();
    if (!(await page.isVisible('#btn-ai-toggle'))) await page.click('#btn-ai-agent');
    if ((await diag(page)).link !== 'connected') await page.click('#btn-ai-toggle', { timeout: 5000 }).catch(() => undefined);
    await until(page, 'a page of the build before is paired with its bridge', (d) => d.link === 'connected');
    return page;
  };
  const a = await open('host', mine);
  const b = await open('guest', theirs);
  await until(a, 'the two are connected', (d) => d.peer === 'connected');
  await until(b, 'both ways', (d) => d.peer === 'connected');
  for (const page of [a, b]) {
    await page.bringToFront();
    await page.click('#btn-enter-vr');
    await until(page, 'a page is in VR (IWER)', (d) => d.inVR);
  }
  const own = (d) => d.shown.filter((s) => s.own).map((s) => s.actor);
  const friends = (d) => d.shown.filter((s) => !s.own).map((s) => s.actor);
  // As the room is today: one agent was given a body by hand, and agents made a few puppets.
  await a.bringToFront();
  await a.evaluate(() => window.__vrLobbyDiag().world.actors.toggle());
  for (let i = 0; i < 3; i++) await mine.op(a, 'puppet_spawn', { pos: [i * 0.5, 1.2, -1] });
  await b.evaluate(() => window.__vrLobbyDiag().world.actors.toggle());
  await until(b, 'before the update the friend sees the player\'s body and three other puppets', (d) => friends(d).length === 4 && friends(d).filter((p) => p.agent).length === 1);
  check((await diag(a)).pick === undefined, 'the first page is of the build before');

  // The friend's page is first. A page of the build before does not tell of its puppets again, so a page that
  // updates while the other is still of that build sees the other's again only once that one has updated too.
  await b.bringToFront();
  check((await b.evaluate(() => window.__vrLobbyDiag().applyUpdate())) === true, 'the friend\'s page updates itself to this build');
  await until(b, 'and has a puppet for its agent', (d) => d.pick === 'puppet' && d.inVR && d.link === 'connected' && own(d).length === 1 && own(d)[0].name === 'Scout' && d.bodies.a1 !== undefined);
  await until(a, 'the player, still on the build before, sees the friend\'s one agent, once', (d) => friends(d).length === 1 && friends(d)[0].agent && friends(d)[0].name === 'Scout');

  await a.bringToFront();
  check((await a.evaluate(() => window.__vrLobbyDiag().applyUpdate())) === true, 'the player\'s page updates itself too');
  await until(a, 'and is in the room, with a puppet for each of its two agents', (d) => d.pick === 'puppet' && d.inVR && d.link === 'connected' && own(d).length === 2 && own(d).every((p) => p.agent) && Object.keys(d.bodies).sort().join() === 'a1,a2');
  await until(b, 'the friend sees those two, and nothing is left over of the four from before', (d) => friends(d).length === 2 && friends(d).every((p) => p.agent) && ['Builder', 'Painter'].every((n) => friends(d).some((p) => p.name === n)));
  await until(a, 'the player\'s page, which forgot the friend\'s puppet in the update, is told of it again within seconds', (d) => friends(d).length === 1 && friends(d)[0].name === 'Scout' && friends(d)[0].agent, 15000);
  await context.close();
}

try {
  await run('new');
  if (DIST.old) await run('old');
  if (DIST.old) await upgrade();
  check(errors.length === 0, `no errors on the pages ${errors.join('; ')}`);
} catch (error) {
  console.error(error.message);
  failed = true;
} finally {
  await browser.close();
  server.close();
}
console.log(failed ? '\nFAILED' : '\nthe agent puppets check passed');
process.exit(failed ? 1 : 0);
