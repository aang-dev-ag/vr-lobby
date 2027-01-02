#!/usr/bin/env node
/**
 * Checks that two players end up in the same room: two real Chromium pages joined over
 * `?transport=local`, each of which has to see the other's head and receive their voice, not merely
 * say "connected". It pairs this build with the one before it in both roles (AGENTS.md: version N
 * works with N-1), and swaps the older pages for the newer build in place, as a deploy does to
 * players who are in the room. A third page that dials in while two are together has to wait, and is let in when
 * the friend leaves. A host with puppets in the room is joined too: they must not cost the guest
 * their place. Over a slow line (slow-link.mjs), the longest recording there can be is sent to the
 * friend's persona, and their poses have to keep arriving while it goes. Joining with screens already shared
 * is tried with the guest unable to reach the host by itself, as between two home networks.
 *
 *   pnpm build
 *   node scripts/check-two-peers.mjs --old <dir of an older build> [--new dist] [--only <part of a scenario's name>]
 *
 * An older build: check that commit out in another worktree and run `pnpm exec vite build --outDir <dir>`
 * there. Without --old only this build is paired with itself.
 *
 * It needs Playwright and its Chromium, which are not dependencies of this package: set PLAYWRIGHT to
 * the path of an installed `playwright` or `playwright-core` package, and CHROME to a Chromium if that
 * package has none of its own. Not covered: VR sessions, the lobby's real signaling and relays, bridges, and of personas only that a recording gets across.
 */
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { slowLink } from './slow-link.mjs';

const args = process.argv.slice(2);
const arg = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const dirs = { new: resolve(arg('--new') ?? join(dirname(fileURLToPath(import.meta.url)), '..', 'dist')) };
if (arg('--old')) dirs.old = resolve(arg('--old'));

const require = createRequire(import.meta.url);
let chromium;
try {
  ({ chromium } = require(process.env.PLAYWRIGHT ?? 'playwright'));
} catch {
  console.error('Playwright was not found. Set PLAYWRIGHT to the path of an installed "playwright" package.');
  process.exit(2);
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.wasm': 'application/wasm', '.mp3': 'audio/mpeg' };
/** `/new/` and `/old/` are the two builds; `/live/` is whichever is published now, with the other's files still there. */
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
      // The next build may have it.
    }
  }
  res.writeHead(404);
  res.end();
});
await new Promise((done) => server.listen(Number(process.env.PORT ?? 0), '127.0.0.1', done));
const origin = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({
  headless: true,
  ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}),
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--disable-features=WebRtcHideLocalIpsWithMdns'],
});

// Poses are counted by their bytes: the page asks for the rate once a second too, and each asking starts it from zero.
const read = (page) =>
  page.evaluate(async () => {
    const d = window.__vrLobbyDiag();
    const t = await Promise.resolve(d.getTelemetry()).catch(() => null);
    return { build: d.buildId, peer: d.peerState, seen: d.remoteAvatarVisible === true, poses: t?.avatarRxBytes ?? 0, voice: t?.audioRxPackets ?? 0 };
  });

/** Null once both pages see and hear each other; otherwise what is missing, after `seconds`. */
async function together(pages, seconds = 30) {
  let missing = '';
  for (let i = 0; i < seconds; i++) {
    const before = await Promise.all(pages.map(read));
    await pages[0].waitForTimeout(1000);
    const after = await Promise.all(pages.map(read));
    missing = after
      .flatMap((s, at) => {
        const lacks = [s.peer !== 'connected' && `link ${s.peer}`, !s.seen && 'friend not shown', !(s.poses > before[at].poses) && 'no poses', !(s.voice > before[at].voice) && 'no voice'].filter(Boolean);
        return lacks.length > 0 ? [`${at === 0 ? 'host' : 'guest'} (${s.build}): ${lacks.join(', ')}`] : [];
      })
      .join('; ');
    if (missing === '') return null;
  }
  return missing;
}

/**
 * In the page, before its own scripts, for the joins with screens: holds the microphone, which the page asks for
 * before it makes its connection, until the scenario has shared what it wants; stands in for the window picker;
 * and notes every ICE candidate the connection gathers and is given. On one machine two pages connect even when
 * the host never gets the guest's candidates (the guest's checks reach it anyway), which two home networks do
 * not do. So the guest here is deaf to the host's candidates: the only way through is the host reaching out to
 * the guest's, which it must therefore have been given, and kept.
 */
function joinProbe() {
  const deaf = new URLSearchParams(location.search).get('role') === 'guest';
  const connections = [];
  let release;
  const held = new Promise((done) => (release = done));
  const probe = (window.__join = {
    release,
    shareOnOffer: false,
    async state() {
      const pc = connections.at(-1);
      let videos = 0;
      (await pc?.getStats())?.forEach((r) => (videos += r.type === 'inbound-rtp' && r.kind === 'video' && r.framesDecoded > 0 ? 1 : 0));
      return { gathered: pc?.gathered ?? [], added: pc?.added ?? [], videos };
    },
  });
  const microphone = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async (constraints) => (await held, microphone(constraints));
  navigator.mediaDevices.getDisplayMedia = async () => {
    const canvas = Object.assign(document.createElement('canvas'), { width: 640, height: 360 });
    const context = canvas.getContext('2d');
    let frame = 0;
    setInterval(() => {
      context.fillStyle = `hsl(${frame++ % 360} 60% 50%)`;
      context.fillRect(0, 0, 640, 360);
    }, 100);
    return canvas.captureStream(10);
  };
  /** Candidates written into a description would get round what is noted and withheld here. */
  const bare = (d) => ({ type: d.type, sdp: d.sdp.replace(/^a=candidate:.*\r?\n/gm, '') });
  window.RTCPeerConnection = class extends window.RTCPeerConnection {
    gathered = [];
    added = [];
    constructor(config) {
      super(config);
      connections.push(this);
      this.addEventListener('icecandidate', (e) => e.candidate?.candidate && this.gathered.push(e.candidate.candidate));
    }
    async addIceCandidate(candidate) {
      if (!deaf) await super.addIceCandidate(candidate);
      this.added.push(candidate.candidate);
    }
    setRemoteDescription(description) {
      if (probe.shareOnOffer && description.type === 'offer') {
        probe.shareOnOffer = false;
        document.getElementById('btn-share').click();
      }
      return super.setRemoteDescription(bare(description));
    }
  };
}

/** Null once each page was given every candidate the other gathered and receives `videos` of its screens. */
async function exchanged(host, guest, videos) {
  let missing = '';
  for (let i = 0; i < 15; i++) {
    const [h, g] = await Promise.all([host, guest].map((page) => page.evaluate(() => window.__join.state())));
    const lost = (from, to) => from.gathered.filter((c) => !to.added.includes(c)).length;
    missing = [
      (h.gathered.length === 0 || g.gathered.length === 0) && 'no candidates gathered',
      lost(g, h) > 0 && `the host never added ${lost(g, h)} of the guest's ${g.gathered.length} candidates`,
      lost(h, g) > 0 && `the guest never added ${lost(h, g)} of the host's ${h.gathered.length} candidates`,
      h.videos !== videos.host && `the host receives ${h.videos} screens, not ${videos.host}`,
      g.videos !== videos.guest && `the guest receives ${g.videos} screens, not ${videos.guest}`,
    ]
      .filter(Boolean)
      .join('; ');
    if (missing === '') return null;
    await host.waitForTimeout(1000);
  }
  return missing;
}

let failed = false;
let serial = 0;
const only = arg('--only');
async function scenario(name, run, link) {
  if (only && !name.includes(only)) return;
  const context = await browser.newContext({ permissions: ['microphone'] });
  const line = link ? await slowLink(context, link) : null;
  const room = `check${Date.now().toString(36)}${serial++}`;
  const open = async (site, role) => {
    const page = await context.newPage();
    await page.goto(`${origin}/${site}/?transport=local&room=${room}&role=${role}&autoupdate=0`);
    await page.waitForFunction(() => typeof window.__vrLobbyDiag === 'function');
    return page;
  };
  let problem;
  try {
    problem = await run(open, context);
  } catch (err) {
    problem = String(err);
  }
  await context.close();
  await line?.close();
  failed ||= problem !== null;
  console.log(`${problem === null ? 'ok  ' : 'FAIL'} ${name}${problem === null ? '' : `: ${problem}`}`);
}

/** Agents' bodies in the host's room: a guest gets in, and back in, whatever stands there. Only this build can be given them from here. */
const puppets = (page, count) =>
  page.evaluate((n) => {
    const { spawn } = window.__vrLobbyDiag().world.actors;
    for (let i = 0; i < n; i++) spawn({ name: `Agent ${i + 1}`, pos: [-1.5 + i * 0.6, 1.5, 0.6], agent: true });
  }, count);
const shown = (page) => page.evaluate(() => window.__vrLobbyDiag().world.actors.shown.length);

const builds = Object.keys(dirs);
for (const guest of builds) {
  for (const count of [1, 4]) {
    await scenario(`host new with ${count} puppet${count > 1 ? 's' : ''}, then guest ${guest} joins and reloads`, async (open) => {
      const host = await open('new', 'host');
      await puppets(host, count);
      const joined = await open(guest, 'guest');
      const problem = (await together([host, joined])) ?? ((await shown(joined)) === count ? null : 'the guest does not see the puppets');
      if (problem !== null) return problem;
      await joined.reload();
      await joined.waitForFunction(() => typeof window.__vrLobbyDiag === 'function');
      return together([host, joined]);
    });
  }
  await scenario(`host new and guest ${guest} together, then 4 puppets appear`, async (open) => {
    const all = [await open('new', 'host'), await open(guest, 'guest')];
    const problem = await together(all);
    if (problem !== null) return problem;
    await puppets(all[0], 4);
    await all[0].waitForTimeout(2000);
    return (await together(all)) ?? ((await shown(all[1])) === 4 ? null : 'the guest does not see the puppets');
  });
}
/** The pair is together now and for the next `seconds`; otherwise what went missing. */
async function stays(pages, seconds) {
  for (let i = 0; i < seconds; i += 2) {
    const problem = await together(pages, 2);
    if (problem !== null) return `the pair did not stay together: ${problem}`;
  }
  return null;
}
const connection = (page) => page.evaluate(() => window.__vrLobbyDiag().connection);
const status = (page) => page.evaluate(() => document.getElementById('status-text')?.textContent ?? '');

// Whoever else has the link must not cost the friend their place (src/net/newcomer.ts), and gets it once it is free.
for (const [friend, third] of dirs.old ? [['new', 'new'], ['old', 'new'], ['new', 'old']] : [['new', 'new']]) {
  await scenario(`host new and guest ${friend} together, then a third page (${third}) dials in, then the guest leaves`, async (open) => {
    const host = await open('new', 'host');
    const guest = await open(friend, 'guest');
    let problem = await together([host, guest]);
    if (problem !== null) return problem;
    if (!(await status(host)).startsWith('Connected')) return `the host's status is "${await status(host)}"`;
    const other = await open(third, 'guest');
    problem = await stays([host, guest], 8);
    if (problem !== null) return problem;
    const held = await connection(host);
    if (!held.newcomer_waiting || !held.events.some((e) => e.what.startsWith('caller #2 held'))) return `the host did not hold the third page: ${JSON.stringify(held.recent)}`;
    if (third === 'new' && (await read(other)).peer === 'connected') return 'the third page got a connection while the friend was there';
    // The friend goes: the one who waited is let in without anyone doing anything.
    await guest.close();
    if (third === 'old') return null; // A page from before this heard what was meant for the friend, and has to dial again by itself.
    problem = await together([host, other]);
    if (problem !== null) return `the page that waited was not let in: ${problem}; ${JSON.stringify((await connection(host)).recent)}`;
    return (await connection(host)).events.some((e) => e.what.startsWith('caller #2 let in after waiting')) ? null : 'the log does not say that the one who waited was let in';
  });
}
await scenario('the status says "Connected" only once the friend is there, and the log has the join', async (open) => {
  const host = await open('new', 'host');
  const alone = await status(host);
  if (/connected/i.test(alone)) return `alone, the host's status is "${alone}"`;
  const guest = await open('new', 'guest');
  const problem = await together([host, guest]);
  if (problem !== null) return problem;
  // The page looks at its channels and counts voice packets once a second: the log has them a moment later.
  let lacking = '';
  for (let i = 0; i < 8; i++) {
    lacking = '';
    for (const page of [host, guest]) {
      const said = await status(page);
      if (!said.startsWith('Connected: your friend is here')) return `together, a status is "${said}"`;
      const { state, events, last_pose_s: pose, text } = await connection(page);
      const whats = events.map((e) => e.what);
      const missing = ['joining begins', 'hello from', 'direct link connected', 'channel avatar open', 'first pose packet', 'first voice packets', 'together'].filter((part) => !whats.some((w) => w.includes(part)));
      if (state !== 'together' || pose === null || pose > 3 || missing.length > 0 || !text.startsWith('Now: together')) lacking = `the log lacks ${missing.join(', ')}: ${JSON.stringify({ state, pose, whats })}`;
    }
    if (lacking === '') return null;
    await host.waitForTimeout(1000);
  }
  return lacking;
});

/** 2 Mbit/s each way, which the longest recording takes some 80 s of at the rate it is sent at. */
const SLOW = { bytesPerSec: 256 * 1024 };

/** Pose packets per second, and the longest wait for one, at `page` since `from` (its own clock). */
const poses = (page, from) =>
  page.evaluate((since) => {
    const now = performance.now();
    const at = window.__link.poses.filter((t) => t >= since);
    const gaps = [...at, now].map((t, i) => t - (i === 0 ? since : at[i - 1]));
    return { perSec: (at.length * 1000) / (now - since), worstGapMs: Math.round(Math.max(...gaps)) };
  }, from);
const clock = (page) => page.evaluate(() => performance.now());

for (const [speaker, owner] of dirs.old ? [['new', 'new'], ['new', 'old'], ['old', 'new']] : [['new', 'new']]) {
  await scenario(
    `over a slow line, host ${owner} and guest ${speaker}: poses keep coming while the guest sends the longest recording`,
    async (open) => {
      const host = await open(owner, 'host');
      const guest = await open(speaker, 'guest');
      let problem = await together([host, guest]);
      if (problem !== null) return problem;
      // The pages prove themselves to each other after the channel opens, and only then take what is said.
      await host.waitForTimeout(3000);
      const quiet = { at: await clock(host) };
      await host.waitForTimeout(5000);
      const before = await poses(host, quiet.at);
      const from = await clock(host);
      // A build from before the hook cannot be made to speak.
      if (!(await guest.evaluate(() => typeof window.__vrLobbyProbeVoice === 'function'))) {
        console.log(`     the ${speaker} build cannot be made to speak: not checked`);
        return null;
      }
      const sent = guest.evaluate(() => window.__vrLobbyProbeVoice(120));
      let answer;
      void sent.then((said) => (answer = said ?? 'no personas'));
      while (answer === undefined) await host.waitForTimeout(250);
      const during = await poses(host, from);
      const seconds = ((await clock(host)) - from) / 1000;
      const queued = await guest.evaluate(() => window.__link.queued);
      console.log(
        `     ${seconds.toFixed(1)} s to "${answer}"; poses/s ${before.perSec.toFixed(1)} quiet, ${during.perSec.toFixed(1)} sending; ` +
          `longest wait ${before.worstGapMs} ms quiet, ${during.worstGapMs} ms sending; most queued ${Math.round(queued / 1024)} KiB`,
      );
      // There is no persona called `probe`, so its owner refuses: that is the answer to a recording that arrived.
      // A build of before words it as not allowed.
      if (!/not there to hear|not allowed/.test(answer)) return `the recording did not get there: ${answer}`;
      // An older speaker sends it all at once; that is what it is, and it still has to arrive.
      if (speaker === 'old') return null;
      if (during.perSec < before.perSec * 0.7) return 'poses slowed down';
      if (during.worstGapMs > Math.max(1000, before.worstGapMs * 3)) return 'poses stopped for too long';
      if (queued > 128 * 1024) return 'too much was queued at once';
      return together([host, guest]);
    },
    SLOW,
  );
}

// Joining with things already shared (joinProbe). Nothing shared may keep the link from coming up. The host is this
// build: one from before 2026-12-30's fix loses the guest's candidates whatever the guest does at its end.
const SHARING = [
  { name: 'both sharing', host: true, guest: true },
  { name: 'only the host sharing', host: true },
  { name: 'only the guest sharing', guest: true },
  { name: 'the guest starting to share during the join', host: true, guest: 'during' },
  { name: 'both sharing, again after the guest reloads', host: true, guest: true, reload: true },
];
for (const other of builds) {
  for (const s of SHARING) {
    await scenario(`joining with screens, guest ${other}, ${s.name}`, async (open, context) => {
      await context.addInitScript(joinProbe);
      const share = async (page) => {
        await page.evaluate(() => document.getElementById('btn-share').click());
        await page.waitForFunction(() => window.__vrLobbyDiag().screens.length === 1);
      };
      /** Shares what is to be shared, and lets the page go on to make its connection. */
      const join = async (page, sharing) => {
        if (sharing === true) await share(page);
        await page.evaluate((later) => {
          window.__join.shareOnOffer = later;
          window.__join.release();
        }, sharing === 'during');
      };
      const host = await open('new', 'host');
      await join(host, s.host);
      const guest = await open(other, 'guest');
      await join(guest, s.guest);
      const videos = { host: s.guest ? 1 : 0, guest: s.host ? 1 : 0 };
      const check = async () => (await together([host, guest])) ?? (await exchanged(host, guest, videos));
      const problem = await check();
      if (problem !== null || !s.reload) return problem;
      await guest.reload();
      await guest.waitForFunction(() => typeof window.__vrLobbyDiag === 'function');
      await join(guest, s.guest);
      return check();
    });
  }
}

/** A database per role, as two browsers have: tabs of one origin would share the one, and the guest would have the host's room from there. */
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

/** As many things as a room holds (WORLD_MAX_ENTITIES), and as a build before 2027-01-02 takes of them (WORLD_FEW_ENTITIES_HELD). */
const FULL = 15_000;
const FEW = 512;
const size = (page) => page.evaluate(() => window.__vrLobbyDiag().worldStore.size);
/** Null once the page has so many things; otherwise how many it has, after `seconds`. */
async function has(page, who, count, seconds = 40) {
  let now = -1;
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await page.waitForTimeout(250)) if ((now = await size(page)) === count) return null;
  const some = await page.evaluate(() => [...window.__vrLobbyDiag().worldStore.entities()].slice(0, 3).map(({ id, creator, pos, tags }) => ({ id, creator, pos, tags })));
  return `the ${who} has ${now} things, not ${count}: ${JSON.stringify(some)}`;
}
const colorOf = (page, id) => page.evaluate((of) => window.__vrLobbyDiag().worldStore.get(of)?.material?.color, id);

for (const guest of builds) {
  await scenario(`a full room, guest ${guest} joins`, async (open, context) => {
    await context.addInitScript(ownDatabase);
    const host = await open('new', 'host');
    await host.evaluate((count) => {
      const store = window.__vrLobbyDiag().worldStore;
      for (let i = 0; i < count; i++) {
        store.spawn({ id: `full-${i}`, pos: [(i % 123) * 0.4 - 25, 0.1, Math.floor(i / 123) * 0.4 - 25], shape: { kind: 'box', size: [0.2, 0.2, 0.2] }, body: { type: 'fixed' }, tags: ['g-full'] });
      }
    }, FULL);
    const from = Date.now();
    const joined = await open(guest, 'guest');
    let problem = await has(joined, 'guest', FULL);
    // A build before 2027-01-02 takes the first few, any later one all.
    if (guest !== 'new' && (await size(joined)) === FEW) problem = null;
    problem ??= await together([host, joined]);
    if (problem !== null) return problem;
    console.log(`     there after ${((Date.now() - from) / 1000).toFixed(1)} s`);
    await host.evaluate(() => window.__vrLobbyDiag().worldStore.update('full-3', { material: { color: '#00ff00' } }));
    await host.waitForTimeout(3000);
    if ((await colorOf(joined, 'full-3')) !== '#00ff00') return 'a change did not reach the guest';
    if (guest !== 'new') return has(host, 'host', FULL, 1);
    // Both keep it: the host has it back after a reload, and so has the guest.
    await host.reload();
    await host.waitForFunction(() => typeof window.__vrLobbyDiag === 'function');
    problem = (await has(host, 'host', FULL)) ?? (await together([host, joined])) ?? (await has(joined, 'guest', FULL, 5));
    if (problem !== null) return problem;
    await host.evaluate(() => window.__vrLobbyDiag().worldStore.clear());
    await host.waitForTimeout(4000);
    return (await has(joined, 'guest', 0, 10)) ?? has(host, 'host', 0, 1);
  });
}

/** Things dropped in the room: both pages load the usual engine, and see each thing come to rest on the floor, in one place. */
const DROPPED = 24;
const heights = (page) =>
  page.evaluate((count) => {
    const store = window.__vrLobbyDiag().worldStore;
    return { engine: store.physics.engine, at: Array.from({ length: count }, (_, i) => [...(store.get(`drop-${i}`)?.pos ?? [0, 99, 0])]) };
  }, DROPPED);
for (const [host, guest] of builds.flatMap((h) => builds.map((g) => [h, g])).filter((pair) => pair.includes('new'))) {
  await scenario(`things fall, host ${host}, guest ${guest}`, async (open, context) => {
    await context.addInitScript(ownDatabase);
    const pages = [await open(host, 'host'), await open(guest, 'guest')];
    const problem = await together(pages);
    if (problem !== null) return problem;
    await pages[0].evaluate((count) => {
      const store = window.__vrLobbyDiag().worldStore;
      for (let i = 0; i < count; i++) {
        store.spawn({ id: `drop-${i}`, pos: [(i % 6) * 0.5 - 1.25, 1 + (i % 3) * 0.3, Math.floor(i / 6) * 0.5 - 3], shape: { kind: 'box', size: [0.2, 0.2, 0.2] }, body: { type: 'dynamic' } });
      }
    }, DROPPED);
    await pages[0].waitForTimeout(8000);
    const [a, b] = await Promise.all(pages.map(heights));
    if (a.engine !== b.engine) return `the host runs ${a.engine}, the guest ${b.engine}`;
    if (host === 'new' && a.engine !== 'box3d') return `the engine is ${a.engine}`;
    for (const [who, { at }] of [['host', a], ['guest', b]]) {
      const off = at.filter(([, y]) => Math.abs(y - 0.1) > 0.02);
      if (off.length > 0) return `${off.length} things do not lie on the floor of the ${who}: ${JSON.stringify(off[0])}`;
    }
    const apart = Math.max(...a.at.map((pos, i) => Math.hypot(...pos.map((v, k) => v - b.at[i][k]))));
    console.log(`     ${a.engine}, the two pages at most ${(apart * 1000).toFixed(1)} mm apart`);
    return apart < 0.02 ? null : `a thing lies ${apart.toFixed(3)} m from where the friend sees it`;
  });
}

for (const host of builds) {
  for (const guest of builds) {
    await scenario(`host ${host}, guest ${guest}`, async (open) => together([await open(host, 'host'), await open(guest, 'guest')]));
  }
}
if (dirs.old) {
  for (const order of [['host', 'guest'], ['guest', 'host']]) {
    await scenario(`both on old, then ${order.join(' and then ')} updated in place`, async (open) => {
      live = 'old';
      const pages = { host: await open('live', 'host'), guest: await open('live', 'guest') };
      const all = [pages.host, pages.guest];
      let problem = await together(all);
      live = 'new';
      for (const role of order) {
        if (problem !== null) break;
        if (!(await pages[role].evaluate(() => window.__vrLobbyDiag().applyUpdate()))) return `the ${role}'s page did not take the update`;
        problem = await together(all);
      }
      return problem;
    });
  }
  await scenario('both on old, then the guest reloads onto new', async (open) => {
    live = 'old';
    const all = [await open('live', 'host'), await open('live', 'guest')];
    const problem = await together(all);
    if (problem !== null) return problem;
    live = 'new';
    await all[1].reload();
    await all[1].waitForFunction(() => typeof window.__vrLobbyDiag === 'function');
    return together(all);
  });
}

await browser.close();
server.close();
process.exit(failed ? 1 : 0);
