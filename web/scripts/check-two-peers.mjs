#!/usr/bin/env node
/**
 * Checks that two players end up in the same room: two real Chromium pages joined over
 * `?transport=local`, each of which has to see the other's head and receive their voice, not merely
 * say "connected". It pairs this build with the one before it in both roles (AGENTS.md: version N
 * works with N-1), and swaps the older pages for the newer build in place, as a deploy does to
 * players who are in the room.
 *
 *   pnpm build
 *   node scripts/check-two-peers.mjs --old <dir of an older build> [--new dist]
 *
 * An older build: check that commit out in another worktree and run `pnpm exec vite build --outDir <dir>`
 * there. Without --old only this build is paired with itself.
 *
 * It needs Playwright and its Chromium, which are not dependencies of this package: set PLAYWRIGHT to
 * the path of an installed `playwright` or `playwright-core` package, and CHROME to a Chromium if that
 * package has none of its own. Not covered: VR sessions, the lobby's real signaling and relays, bridges.
 */
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
});

const read = (page) =>
  page.evaluate(async () => {
    const d = window.__vrLobbyDiag();
    const t = await Promise.resolve(d.getTelemetry()).catch(() => null);
    return { build: d.buildId, peer: d.peerState, seen: d.remoteAvatarVisible === true, poses: t?.avatarRxPps ?? 0, voice: t?.audioRxPackets ?? 0 };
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
        const lacks = [s.peer !== 'connected' && `link ${s.peer}`, !s.seen && 'friend not shown', !(s.poses > 0) && 'no poses', !(s.voice > before[at].voice) && 'no voice'].filter(Boolean);
        return lacks.length > 0 ? [`${at === 0 ? 'host' : 'guest'} (${s.build}): ${lacks.join(', ')}`] : [];
      })
      .join('; ');
    if (missing === '') return null;
  }
  return missing;
}

let failed = false;
let serial = 0;
async function scenario(name, run) {
  const context = await browser.newContext({ permissions: ['microphone'] });
  const room = `check${Date.now().toString(36)}${serial++}`;
  const open = async (site, role) => {
    const page = await context.newPage();
    await page.goto(`${origin}/${site}/?transport=local&room=${room}&role=${role}&autoupdate=0`);
    await page.waitForFunction(() => typeof window.__vrLobbyDiag === 'function');
    return page;
  };
  let problem;
  try {
    problem = await run(open);
  } catch (err) {
    problem = String(err);
  }
  await context.close();
  failed ||= problem !== null;
  console.log(`${problem === null ? 'ok  ' : 'FAIL'} ${name}${problem === null ? '' : `: ${problem}`}`);
}

const builds = Object.keys(dirs);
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
