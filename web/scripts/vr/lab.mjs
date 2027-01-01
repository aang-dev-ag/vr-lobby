/** Starts the built page in Chromium with the emulated headset and its virtual player (player.js), for check-vr.mjs. */
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.wasm': 'application/wasm', '.mp3': 'audio/mpeg' };

export function findPlaywright() {
  try {
    return require(process.env.PLAYWRIGHT ?? 'playwright').chromium;
  } catch {
    return null;
  }
}

async function serve(root) {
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
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return server;
}

/** Two tabs of one origin share their storage, as two players' browsers do not: a database and a channel for each. */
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

/**
 * `gpu`: this computer's graphics card in a window of its own, in place of software rendering; the times are then
 * those of this computer. `size`: of the picture, in pixels each way.
 */
export async function openLab(chromium, { root, gpu, size }) {
  const server = await serve(root);
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({
    headless: !gpu,
    ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}),
    args: [
      ...(gpu ? ['--ignore-gpu-blocklist'] : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader']),
      '--disable-blink-features=WebXR', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required',
      '--disable-features=WebRtcHideLocalIpsWithMdns', '--disable-renderer-backgrounding', '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows',
    ],
  });
  const errors = [];

  const ready = (page) => page.waitForFunction(() => typeof window.__vrLobbyDiag === 'function' && document.getElementById('btn-enter-vr')?.disabled === false, null, { timeout: 60_000 });
  const enter = async (page) => {
    await page.evaluate(() => document.getElementById('btn-enter-vr').click());
    await page.waitForFunction(() => window.__vrLobbyDiag().inVR, null, { timeout: 30_000 });
    await page.evaluate(() => window.__player.frames(20));
  };

  return {
    errors,
    /** A browser of its own, so that nothing is left of the scenario before. */
    async browserContext() {
      const context = await browser.newContext({ viewport: { width: size, height: size } });
      await context.addInitScript(ownDatabase);
      await context.addInitScript({ path: join(HERE, '..', 'fake-webxr.js') });
      await context.addInitScript({ path: join(HERE, 'player.js') });
      return context;
    },
    async open(context, { query = '', vr = true } = {}) {
      const page = await context.newPage();
      page.on('pageerror', (err) => errors.push(err.stack ?? String(err)));
      await page.goto(`${origin}/?autoupdate=0${query}`);
      await ready(page);
      if (vr) await enter(page);
      return page;
    },
    async reload(page) {
      await page.reload();
      await ready(page);
      await enter(page);
    },
    async close() {
      await browser.close();
      server.close();
    },
  };
}
