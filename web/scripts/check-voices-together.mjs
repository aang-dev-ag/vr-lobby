#!/usr/bin/env node
/**
 * Checks that both players hear an agent's voice, at the same moment (web/src/agents/voices/voiceCue.ts), in two real
 * Chromium pages joined over `?transport=local`: a short line, lines one after another, one held and let go, and one
 * longer than a voice on the wire may be; over a slow line too; and with a friend on an older
 * build, where both hear it, each as soon as they can.
 *
 *   pnpm build
 *   node scripts/check-voices-together.mjs [--dist dist] [--old <dir of an older build>] [--only <part of a name>]
 *
 * It notes when each page starts a sound, by the computer's clock. Playwright as for check-file-share.mjs (PLAYWRIGHT,
 * CHROME). Not covered: how long a headset takes to play a sound, a voice server, real signaling, two computers.
 */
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
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT ?? 'playwright');
/**
 * Further apart than this they are not together. It is as much as it is because a page drawn without a graphics card
 * is busy for most of this between two frames, and acts on a word only then; the time of a frame is printed.
 */
const TOGETHER_MS = 110;

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.wasm': 'application/wasm', '.mp3': 'audio/mpeg' };
const server = createServer(async (req, res) => {
  const [, site, ...rest] = decodeURIComponent(new URL(req.url, 'http://localhost').pathname).split('/');
  const path = dirs[site] && normalize(join(dirs[site], rest.join('/') || 'index.html'));
  try {
    if (!path?.startsWith(dirs[site])) throw new Error('not here');
    const body = await readFile(path);
    res.writeHead(200, { 'Content-Type': TYPES[extname(path)] ?? 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end();
  }
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const origin = `http://127.0.0.1:${server.address().port}`;

/** Before the page's own scripts: storage per role, as two browsers have, and a note of every long sound that starts. */
function prepare() {
  const role = new URLSearchParams(location.search).get('role') ?? 'solo';
  const openDb = IDBFactory.prototype.open;
  IDBFactory.prototype.open = function (name, ...rest) {
    return openDb.call(this, `${name}-${role}`, ...rest);
  };
  window.__starts = [];
  const { start } = AudioBufferSourceNode.prototype;
  AudioBufferSourceNode.prototype.start = function (when = 0, offset = 0, ...rest) {
    const wait = Math.max(0, when - this.context.currentTime) * 1000;
    // The voices here are mono at 48 kHz and at least a second long; the room's own sounds are shorter.
    if (this.buffer?.duration >= 1) window.__starts.push({ at: performance.timeOrigin + performance.now() + wait, offset, seconds: this.buffer.duration });
    return start.call(this, when, offset, ...rest);
  };
}

/** In the page: says so many seconds of a tone with a pause every second, as the body `voice-test`. */
async function speak(seconds) {
  const rate = 48_000;
  const pcm = new Int16Array(seconds * rate);
  for (let i = 0; i < pcm.length; i++) pcm[i] = i % rate > 0.9 * rate ? 0 : 3000 * Math.sin(i / 20);
  const wav = new Uint8Array(44 + pcm.byteLength);
  const view = new DataView(wav.buffer);
  for (const [at, text] of [[0, 'RIFF'], [8, 'WAVEfmt '], [36, 'data']]) for (let i = 0; i < text.length; i++) wav[at + i] = text.charCodeAt(i);
  for (const [at, n] of [[4, wav.length - 8], [16, 16], [24, rate], [28, rate * 2], [40, pcm.byteLength]]) view.setUint32(at, n, true);
  for (const [at, n] of [[20, 1], [22, 1], [32, 2], [34, 16]]) view.setUint16(at, n, true);
  wav.set(new Uint8Array(pcm.buffer), 44);
  let text = '';
  for (let i = 0; i < wav.length; i += 8192) text += String.fromCharCode(...wav.subarray(i, i + 8192));
  return window.__vrLobbyDiag().world.voice.speak({ by: 'voice-test', audio_b64: btoa(text) });
}

const browser = await chromium.launch({
  headless: true,
  ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}),
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--disable-features=WebRtcHideLocalIpsWithMdns'],
});
let failed = false;

async function scenario(name, { guest: guestSite = 'new', link }, run) {
  if (arg('--only') && !name.includes(arg('--only'))) return;
  const context = await browser.newContext({ permissions: ['microphone'] });
  await context.addInitScript(prepare);
  const line = link ? await slowLink(context, link) : null;
  const room = `voices${Math.random().toString(36).slice(2)}`;
  const problems = [];
  let said = '';
  try {
    const open = async (role, site) => {
      const page = await context.newPage();
      page.on('pageerror', (err) => problems.push(`${role}: ${err.message}`));
      await page.goto(`${origin}/${site}/?transport=local&room=${room}&role=${role}&autoupdate=0&mic=0`);
      await page.waitForFunction(() => typeof window.__vrLobbyDiag === 'function', null, { timeout: 60_000 });
      await page.evaluate(() => document.getElementById('btn-agent-voices').classList.contains('active') || document.getElementById('btn-agent-voices').click());
      return page;
    };
    const host = await open('host', 'new');
    const guest = await open('guest', guestSite);
    for (const page of [host, guest]) await page.waitForFunction(() => window.__vrLobbyDiag().world.voice.friendListens, null, { timeout: 60_000 });
    const puppet = await host.evaluate(() => {
      const { actors } = window.__vrLobbyDiag().world;
      const body = actors.spawn({ name: 'Tester', pos: [1, 1.5, 0], agent: true });
      actors.keeper.bodyOf = () => body;
      return body;
    });
    const heard = async (count, timeout = 60_000) => {
      for (const page of [host, guest]) await page.waitForFunction((n) => window.__starts.length >= n, count, { timeout }).catch(() => undefined);
      const all = await Promise.all([host, guest].map((page) => page.evaluate(() => window.__starts)));
      if (all.some((starts) => starts.length !== count)) throw new Error(`wanted ${count} sounds on both, there were ${all.map((s) => s.length).join(' and ')}`);
      return all[0].map((mine, i) => ({ apart: Math.round(all[1][i].at - mine.at), offsets: [mine.offset, all[1][i].offset] }));
    };
    said = await run({ host, guest, puppet, heard });
    const frame = await guest.evaluate(() => new Promise((done) => {
      const times = [];
      const next = (at) => (times.push(at) > 10 ? done((times.at(-1) - times[0]) / (times.length - 1)) : requestAnimationFrame(next));
      requestAnimationFrame(next);
    }));
    said += `; a frame took ${Math.round(frame)} ms`;
  } catch (err) {
    problems.push(String(err?.message ?? err).split('\n')[0]);
  }
  await context.close();
  await line?.close();
  failed ||= problems.length > 0;
  console.log(`${problems.length ? 'FAIL' : 'ok  '} ${name}${said ? ` (${said})` : ''}${problems.map((p) => `\n       ${p}`).join('')}`);
}

const together = (starts) => {
  const text = `the friend's ${starts.map((s) => s.apart).join(', ')} ms after`;
  if (starts.some((s) => Math.abs(s.apart) > TOGETHER_MS)) throw new Error(text);
  return text;
};
const lines = async ({ host, heard }) => {
  for (const seconds of [1, 2, 3]) await host.evaluate(speak, seconds);
  return together(await heard(3));
};

await scenario('three lines one after another', {}, lines);
await scenario('held in the middle and let go', {}, async ({ host, guest, puppet, heard }) => {
  await host.evaluate(speak, 4);
  await heard(1);
  await host.waitForTimeout(700);
  for (const page of [guest, host]) {
    await page.evaluate(([id, own]) => window.__vrLobbyDiag().world.voice.pause(id, own), [puppet, page === host]);
    await host.waitForTimeout(500);
  }
  const starts = await heard(2);
  if (Math.abs(starts[1].offsets[0] - starts[1].offsets[1]) > 0.06) throw new Error(`they went on from ${starts[1].offsets.join(' and ')}`);
  return together(starts);
});
await scenario('longer than one voice on the wire may be', {}, async ({ host, heard }) => {
  await host.evaluate(speak, 24);
  return together(await heard(2));
});
await scenario('over a line of 1 MB/s with 60 ms each way', { link: { bytesPerSec: 1024 * 1024, delayMs: 60, queueBytes: 256 * 1024 } }, lines);
if (dirs.old) {
  const each = async ({ host, heard }) => {
    await host.evaluate(speak, 2);
    return `the friend's ${(await heard(1))[0].apart} ms after`;
  };
  await scenario('the friend has the build before', { guest: 'old' }, each);
}
await browser.close();
server.close();
process.exit(failed ? 1 : 0);
