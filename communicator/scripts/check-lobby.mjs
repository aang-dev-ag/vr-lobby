#!/usr/bin/env node
/**
 * Checks the communicator's connection against the real web client over the real signaling relays: joining the web's
 * lobby, leaving and coming back, the friend reloading their page, and the same with the headset's own lobby.
 * The page has to report the headset's player as in the room (`remoteAvatarVisible`), not merely "connected".
 *
 *   (cd web && pnpm dev --port 5179)          # needs web/public/tailcat (scripts/build-tailcat-wasm.sh)
 *   (cd communicator && cargo build -p comm-lobby --examples)
 *   node communicator/scripts/check-lobby.mjs http://127.0.0.1:5179/
 *
 * Needs Playwright with its Chromium (PLAYWRIGHT = the path of an installed package, CHROME = another browser).
 */
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT ?? 'playwright');
const url = process.argv[2] ?? 'http://127.0.0.1:5179/';
const bin = process.env.PROBE ?? join(dirname(fileURLToPath(import.meta.url)), '../target/debug/examples/comm-probe');
const browser = await chromium.launch({
  headless: true,
  ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}),
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--disable-features=WebRtcHideLocalIpsWithMdns'],
});
const context = await browser.newContext({ permissions: ['microphone'] });
const page = await context.newPage();
const t0 = Date.now();
const at = () => ((Date.now() - t0) / 1000).toFixed(1);
let out = '';
let failed = false;
const probe = (args) => {
  const child = spawn(bin, args, { env: { ...process.env, RUST_LOG: 'info,str0m=warn,tailcat=warn' } });
  for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { out += d; });
  return child;
};
const read = () => page.evaluate(() => { const d = window.__vrLobbyDiag?.(); return d ? { peer: d.peerState, seen: d.remoteAvatarVisible === true } : null; });
async function until(what, want, seconds = 60) {
  for (let i = 0; i < seconds * 2; i++) {
    const s = await read().catch(() => null);
    if (s && want(s)) { console.log(at(), 'ok:', what); return true; }
    await page.waitForTimeout(500);
  }
  console.log(at(), 'FAILED:', what, JSON.stringify(await read()));
  failed = true;
  return false;
}
const together = (s) => s.peer === 'connected' && s.seen;

// 1. The web hosts; the headset joins, leaves, and comes back.
await page.goto(`${url}?autoupdate=0`);
await page.getByRole('button', { name: /create lobby/i }).click();
let invite;
while (!invite) { invite = await page.evaluate(() => (location.hash.match(/invite=(tc[^&]+)/) || [])[1]); await page.waitForTimeout(100); }
let p = probe(['join', decodeURIComponent(invite), '15']);
await until('headset joins the web lobby', together);
await new Promise((done) => p.on('exit', done));
await until('web notices the headset left', (s) => !s.seen, 30);
p = probe(['join', decodeURIComponent(invite), '30']);
await until('headset comes back', together);
// 2. The friend reloads their page while the headset stays.
await page.reload();
await page.getByRole('button', { name: /join lobby|create lobby/i }).first().click();
await until('friend back after a reload (headset is guest)', together);
p.kill();
await page.goto('about:blank');

// 3. The headset hosts; the friend reloads.
const store = join(mkdtempSync(join(tmpdir(), 'comm-lobby-')), 'lobby.json');
out = '';
p = probe(['host', store, '60']);
let mine;
while (!mine) { mine = out.match(/Invite\("(tc[^"]+)"\)/)?.[1]; await page.waitForTimeout(100); }
await page.goto(`${url}?autoupdate=0#invite=${mine}`);
await page.getByRole('button', { name: /join lobby/i }).click();
await until('web joins the headset lobby', together);
await page.reload();
await page.getByRole('button', { name: /join lobby/i }).click();
await until('friend back after a reload (headset is host)', together);
p.kill();
await browser.close();
process.exit(failed ? 1 : 0);
