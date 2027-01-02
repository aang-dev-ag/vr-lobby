#!/usr/bin/env node
/**
 * Checks sharing files (protocol/files.md) in two real Chromium pages joined over `?transport=local`, each with a
 * database and files of its own: a file dropped on one page, the question on the other, the download, and a file that
 * arrives as it was; a reload of each side in the middle of a large one; over slow lines (slow-link.mjs) the speed,
 * and that poses keep arriving while a file goes. With an older build: nobody is stuck, and after both pages were
 * updated in place, files can be shared.
 *
 *   pnpm build
 *   node scripts/check-file-share.mjs [--dist dist] [--old <dir of an older build>] [--only <part of a name>] [--shots <folder>]
 *
 * Playwright as for check-room-cycles.mjs (PLAYWRIGHT, CHROME). Not covered: a headset, the browser's own list of
 * files, real signaling, two computers.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { slowLink } from './slow-link.mjs';

const args = process.argv.slice(2);
const arg = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const dirs = { new: resolve(arg('--dist') ?? join(dirname(fileURLToPath(import.meta.url)), '..', 'dist')) };
if (arg('--old')) dirs.old = resolve(arg('--old'));
const shots = arg('--shots') && resolve(arg('--shots'));
const require = createRequire(import.meta.url);
let chromium;
try {
  ({ chromium } = require(process.env.PLAYWRIGHT ?? 'playwright'));
} catch {
  console.error('Playwright was not found. Set PLAYWRIGHT to the path of an installed "playwright" package.');
  process.exit(2);
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.wasm': 'application/wasm', '.mp3': 'audio/mpeg' };
/** `/new/` is this build; `/live/` is whichever is published now, with the other's files still there. */
let live = 'new';
const server = createServer(async (req, res) => {
  const [, site, ...rest] = decodeURIComponent(new URL(req.url, 'http://localhost').pathname).split('/');
  for (const name of site === 'live' ? [live, ...Object.keys(dirs).filter((d) => d !== live)] : [site]) {
    const path = dirs[name] && normalize(join(dirs[name], rest.join('/') || 'index.html'));
    if (!path?.startsWith(dirs[name])) continue;
    try {
      const body = await readFile(path);
      res.writeHead(200, { 'Content-Type': TYPES[extname(path)] ?? 'application/octet-stream', 'Cache-Control': 'no-store' });
      return void res.end(body);
    } catch {
      // The next build may have it.
    }
  }
  res.writeHead(404);
  res.end();
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const origin = `http://127.0.0.1:${server.address().port}`;

/** Before the page's own scripts: a database, a cache and a store channel per role, as two browsers have. */
function ownDatabase() {
  const role = new URLSearchParams(location.search).get('role') ?? 'solo';
  const { open } = CacheStorage.prototype;
  CacheStorage.prototype.open = function (cache) {
    return open.call(this, `${cache}-${role}`);
  };
  const openDb = IDBFactory.prototype.open;
  IDBFactory.prototype.open = function (name, ...rest) {
    return openDb.call(this, `${name}-${role}`, ...rest);
  };
  window.BroadcastChannel = class extends window.BroadcastChannel {
    constructor(name) {
      super(name === 'vr-lobby.store' ? `${name}-${role}` : name);
    }
  };
}

const browser = await chromium.launch({
  headless: true,
  ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}),
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--disable-features=WebRtcHideLocalIpsWithMdns'],
});

let failed = false;
let serial = 0;
const MB = 1024 * 1024;

/** Each on pages of its own, all at the same time but for those that measure. */
async function scenario(name, run, link) {
  if (arg('--only') && !name.includes(arg('--only'))) return;
  const context = await browser.newContext({ permissions: ['microphone'], acceptDownloads: true, ...(shots ? { deviceScaleFactor: 2, viewport: { width: 1280, height: 720 } } : {}) });
  await context.addInitScript(ownDatabase);
  const line = link ? await slowLink(context, link) : null;
  const room = `files${Date.now().toString(36)}${serial++}`;
  const errors = [];
  const ready = (page) => page.waitForFunction(() => typeof window.__vrLobbyDiag === 'function', null, { timeout: 60_000 });
  const open = async (role, site = 'new') => {
    const page = await context.newPage();
    page.on('pageerror', (err) => errors.push(`${role}: page error: ${err.message}`));
    page.on('console', (msg) => /\[files/.test(msg.text()) && console.log(`    (${role}) ${msg.text().slice(0, 300)}`));
    await page.goto(`${origin}/${site}/?transport=local&room=${room}&role=${role}&autoupdate=0`);
    await ready(page);
    return page;
  };
  let said = '';
  try {
    said = (await run({ open, ready, line })) ?? '';
  } catch (err) {
    errors.push(String(err?.message ?? err).split('\n')[0]);
  }
  await context.close();
  await line?.close();
  failed ||= errors.length > 0;
  console.log(`${errors.length === 0 ? 'ok  ' : 'FAIL'} ${name}${said ? ` (${said})` : ''}${errors.map((e) => `\n       ${e}`).join('')}`);
}

/** In the page: its part that shares files. */
const PART = 'window.__vrLobbyDiag().roomCheck.fileShare.part';
const until = (page, what, timeout = 30_000) =>
  page.waitForFunction(`${PART} && (${what})(${PART}.files)`, null, { timeout, polling: 100 }).catch(async () => {
    throw new Error(`waited in vain for ${what}; there is ${JSON.stringify(await page.evaluate(`${PART}?.files.list().map(({ name, state, problem, received }) => ({ name, state, problem, received }))`))}`);
  });
const reachable = (...pages) => Promise.all(pages.map((page) => until(page, '(f) => f.reachable')));

/** Drops a file of so many bytes on the page, as from the player's desktop; gives its hash. */
const drop = (page, name, size) =>
  page.evaluate(
    async ([called, length]) => {
      const bytes = new Uint8Array(length);
      for (let i = 0; i < length; i += 65_536) crypto.getRandomValues(bytes.subarray(i, i + 65_536));
      const data = new DataTransfer();
      data.items.add(new File([bytes], called));
      document.body.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data }));
      return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
    },
    [name, size],
  );
const accept = async (page) => {
  await until(page, "(f) => f.list().some((s) => s.direction === 'in' && s.state === 'offered')");
  await page.evaluate(`${PART}.files.accept(${PART}.files.list().find((s) => s.state === 'offered').id)`);
};
const DONE = "(f) => f.list().at(-1)?.state === 'done'";
const saved = async (waiting) => createHash('sha256').update(await readFile(await (await waiting).path())).digest('hex');
const picture = async (page, name) => shots && (await page.waitForTimeout(1500), await page.screenshot({ path: join(shots, `${name}.png`) }));
const same = (is, was) => {
  if (is !== was) throw new Error('the file did not arrive as it was');
};

const QUIET_MS = 8000;

/** How long the friend's poses stayed away at most while a file of this size went, and how fast it was. */
async function measured({ open, line }, size, maxGapMs, minBytesPerSec) {
  const host = await open('host');
  const guest = await open('guest');
  await reachable(host, guest);
  await drop(host, 'film.bin', size);
  const waiting = guest.waitForEvent('download', { timeout: 120_000 });
  await until(guest, "(f) => f.list().length > 0");
  /** The longest wait for a pose since the last look, and when it ended. */
  const wait = () =>
    guest.evaluate(() =>
      window.__link.poses
        .splice(0)
        .map((at, i, all) => ({ ms: at - (all[i - 1] ?? at), until: performance.timeOrigin + at }))
        .reduce((a, b) => (b.ms > a.ms ? b : a), { ms: 0, until: 0 }),
    );
  const longest = async () => (await wait()).ms;
  for (const page of [host, guest]) {
    await page.evaluate(() => {
      window.__frames = [];
      const next = () => (window.__frames.push(performance.timeOrigin + performance.now()), requestAnimationFrame(next));
      next();
    });
  }
  // Poses are sent once a frame, and this machine draws without a graphics card: what it stalls by itself is not the file's doing.
  await longest();
  await guest.waitForTimeout(QUIET_MS);
  const quiet = await longest();
  const from = Date.now();
  await accept(guest);
  await waiting;
  const seconds = (Date.now() - from) / 1000;
  const { ms: gap, until: ended } = await wait();
  // What stood still then: a page, this relay, or the connection after it lost packets.
  const began = ended - gap;
  const during = (at) => at > began - 300 && at < ended;
  const frame = (page) =>
    page.evaluate(
      ([a, b]) => Math.round(Math.max(0, ...window.__frames.map((at, i, all) => (at > a && (all[i - 1] ?? at) < b ? at - (all[i - 1] ?? at) : 0)))),
      [began, ended],
    );
  const then = `${((began - from) / 1000).toFixed(1)} s in, longest frames ${await frame(host)} and ${await frame(guest)} ms, relay late by ${Math.round(Math.max(0, ...line.late.filter(([at]) => during(at)).map(([, ms]) => ms)))} ms, ${line.drops.filter(during).length} of ${line.drops.filter((at) => at > from).length} lost packets`;
  const text = `${Math.round(size / seconds / 1024)} KiB/s, poses at most ${Math.round(gap)} ms apart, ${Math.round(quiet)} ms without it; ${then}`;
  if (gap - quiet > maxGapMs || size / seconds < minBytesPerSec) throw new Error(text);
  return text;
}

await Promise.all([
  scenario('a file is offered, asked about and arrives, both ways', async ({ open }) => {
    const host = await open('host');
    const guest = await open('guest');
    await reachable(host, guest);
    for (const [from, to, size] of [[host, guest, shots ? 300_000 : 3 * MB + 5], [guest, host, 1000]]) {
      const waiting = to.waitForEvent('download', { timeout: 60_000 });
      const was = await drop(from, 'Holiday.jpg', size);
      await until(to, "(f) => f.list().some((s) => s.state === 'offered')");
      await picture(to, `asked-${size}`);
      await accept(to);
      same(await saved(waiting), was);
      await until(from, DONE);
      await picture(from, `has-it-${size}`);
    }
  }),
  scenario('an agent offers a text, which arrives in its name, and takes another back', async ({ open }) => {
    const host = await open('host');
    const guest = await open('guest');
    await reachable(host, guest);
    const ops = 'window.__vrLobbyDiag().roomCheck.fileShare.ops';
    const offer = (name) => host.evaluate(`${ops}.file_offer({ name: '${name}', blob: new Blob(['# Plan']), about: 'For tonight', agent: 'Billy' })`);
    const { id } = await offer('other.md');
    await until(guest, '(f) => f.list().length === 1');
    await host.evaluate(`${ops}.file_offers({ take_back: '${id}' })`);
    await until(guest, '(f) => f.list().length === 0');
    await offer('plan.md');
    await until(guest, "(f) => f.list()[0]?.about === 'From Billy: For tonight'");
    await picture(guest, 'agent-asks');
    const waiting = guest.waitForEvent('download', { timeout: 60_000 });
    await accept(guest);
    same(await saved(waiting), createHash('sha256').update('# Plan').digest('hex'));
    await until(host, DONE);
    const { files } = await host.evaluate(`${ops}.file_offers({})`);
    if (files.at(-1)?.state !== 'done') throw new Error(`the agent is told ${JSON.stringify(files)}`);
  }),
  scenario('a file offered to nobody waits, and the friend is asked when they come', async ({ open, ready }) => {
    const host = await open('host');
    await until(host, '() => true');
    const was = await drop(host, 'later.bin', 5000);
    await until(host, '(f) => f.list().length === 1');
    await host.reload();
    await ready(host);
    const guest = await open('guest');
    const waiting = guest.waitForEvent('download');
    await accept(guest);
    same(await saved(waiting), was);
  }),
  scenario(
    'it goes on after each of the two reloads',
    async ({ open, ready }) => {
      const host = await open('host');
      const guest = await open('guest');
      await reachable(host, guest);
      const was = await drop(host, 'large.bin', 16 * MB);
      await accept(guest);
      let before = 0;
      for (const [page, mb] of [[guest, 4], [host, 9]]) {
        await until(guest, `(f) => f.list()[0].received > ${mb * MB}`);
        await page.reload();
        await ready(page);
        await until(guest, `(f) => f.reachable && f.list()[0].received > ${(mb - 1) * MB}`);
        before = Math.max(before, mb);
      }
      const waiting = guest.waitForEvent('download', { timeout: 60_000 });
      same(await saved(waiting), was);
      await until(host, DONE);
    },
    { bytesPerSec: 2 * MB, delayMs: 20, queueBytes: 256 * 1024 },
  ),
  ...(dirs.old
    ? [
        scenario('an older page is told of, and both can share once they were updated in place', async ({ open }) => {
          live = 'old';
          const host = await open('host', 'live');
          const guest = await open('guest', 'live');
          live = 'new';
          const update = (page) => page.evaluate(() => window.__vrLobbyDiag().applyUpdate());
          const together = (page) => page.waitForFunction(() => window.__vrLobbyDiag().peerState === 'connected', null, { timeout: 30_000 });
          await Promise.all([together(host), together(guest)]);
          await update(host);
          await until(host, '(f) => f !== null');
          await host.waitForTimeout(2000);
          if (await host.evaluate(`${PART}.files.reachable`)) throw new Error('an old page is taken to share files');
          await update(guest);
          await reachable(host, guest);
          const waiting = guest.waitForEvent('download');
          const was = await drop(host, 'a.bin', 2 * MB);
          await accept(guest);
          same(await saved(waiting), was);
        }),
      ]
    : []),
]);
// Alone, since they measure.
await scenario('8 Mbit/s', (pages) => measured(pages, 10 * MB, 700, 250 * 1024), { bytesPerSec: 1_000_000 });
// What overflows this line at once froze the poses for 1 to 3 s.
await scenario('3.2 Mbit/s', (pages) => measured(pages, 5 * MB, 700, 100 * 1024), { bytesPerSec: 400_000 });
await scenario('768 kbit/s', (pages) => measured(pages, MB, 1500, 40 * 1024), { bytesPerSec: 96_000 });

await browser.close();
server.close();
if (failed) process.exit(1);
console.log('\nSharing files: all passed.');
