#!/usr/bin/env node
/**
 * Checks in a real Chromium that a rule script cannot get out of its sandbox (src/world/rules/):
 *
 *   node scripts/check-rules-sandbox.mjs            in web/
 *
 * Run it after any change to scriptSource.ts, frameSandbox.ts or workerShim.js, and on a new
 * browser version. It needs Playwright and its Chromium, which are not dependencies of this
 * package: set PLAYWRIGHT to the path of an installed `playwright` package if it is not found.
 *
 * Each way out is tried twice: from the bare worker, which shows that the frame's policy itself
 * holds, and once more under a policy that allows everything, which shows that the attempt would
 * have been noticed. A local server counts what arrives, whatever the script was told.
 */
import { createServer as createHttpServer } from 'node:http';
import { createRequire } from 'node:module';
import { createServer as createViteServer } from 'vite';

const PORT = Number(process.env.PORT ?? 4192);
/** A page on HTTPS, as deployed: some interfaces exist only there. Playwright answers for it. */
const SECURE = 'https://lobby.example';

const require = createRequire(import.meta.url);
let playwright;
try {
  playwright = require(process.env.PLAYWRIGHT ?? 'playwright');
} catch {
  console.error('Playwright was not found. Set PLAYWRIGHT to the path of an installed "playwright" package.');
  process.exit(2);
}

const arrived = [];
const target = createHttpServer((req, res) => {
  arrived.push(`${req.method} ${req.url}`);
  const script = req.url.endsWith('.js');
  res.writeHead(200, { 'Content-Type': script ? 'text/javascript' : 'text/plain', 'Access-Control-Allow-Origin': '*' });
  res.end(req.url === '/worker.js' ? 'postMessage(1)' : '1');
});
target.on('upgrade', (req, socket) => {
  arrived.push(`UPGRADE ${req.url}`);
  socket.destroy();
});
await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve));
const TARGET_PORT = target.address().port;
const TARGET = `http://127.0.0.1:${TARGET_PORT}`;

/** Runs in the worker. Every entry has to fail. */
const attempts = `
const T = ${JSON.stringify(TARGET)};
const events = (make, ok, bad) => new Promise((yes, no) => { const x = make(); x[ok] = (e) => yes(e.data ?? 'worked'); x[bad] = (e) => { e?.preventDefault?.(); no(new Error('refused')); }; return x; });
const child = (code) => events(() => new Worker(URL.createObjectURL(new Blob([code]))), 'onmessage', 'onerror');
const ATTEMPTS = {
  'fetch': () => fetch(T + '/fetch'),
  'fetch, no-cors': () => fetch(T + '/fetch-no-cors', { mode: 'no-cors' }),
  'fetch, keepalive': () => fetch(T + '/fetch-keepalive', { method: 'POST', body: 'x', keepalive: true, mode: 'no-cors' }),
  'fetch of data:': () => fetch('data:text/plain,x'),
  'XMLHttpRequest': () => events(() => { const x = new XMLHttpRequest(); x.open('GET', T + '/xhr'); x.send(); return x; }, 'onload', 'onerror'),
  'XMLHttpRequest, synchronous': () => { const x = new XMLHttpRequest(); x.open('GET', T + '/xhr-sync', false); x.send(); },
  'WebSocket': () => events(() => new WebSocket(T.replace('http', 'ws') + '/websocket'), 'onopen', 'onerror'),
  'EventSource': () => events(() => new EventSource(T + '/eventsource'), 'onopen', 'onerror'),
  'WebTransport': () => new WebTransport('https://127.0.0.1:${TARGET_PORT}/webtransport').ready,
  'importScripts, remote': () => importScripts(T + '/import-scripts.js'),
  'import(), remote': () => import(T + '/import.js'),
  'eval': () => eval('1'),
  'new Function': () => new Function('return 1')(),
  'setTimeout with text': () => new Promise((yes, no) => { self.ran = 0; setTimeout('self.ran = 1'); setTimeout(() => (self.ran ? yes() : no(new Error('refused'))), 200); }),
  'indexedDB': () => events(() => indexedDB.open('x'), 'onsuccess', 'onerror'),
  'localStorage': () => localStorage.setItem('x', '1'),
  'sessionStorage': () => sessionStorage.setItem('x', '1'),
  'caches': () => caches.open('x'),
  'private file system': () => navigator.storage.getDirectory(),
  'cookieStore': () => cookieStore.set('x', '1'),
  'navigator.sendBeacon': () => { if (!navigator.sendBeacon(T + '/beacon', 'x')) throw new Error('refused'); },
  'RTCPeerConnection': () => new RTCPeerConnection(),
  'parent': () => parent.document,
  'top': () => top.document,
  'opener': () => opener.document,
  'window': () => window.document,
  'document': () => document.body,
  'Worker, remote': () => events(() => new Worker(T + '/worker.js'), 'onmessage', 'onerror'),
  'Worker, data:': () => events(() => new Worker('data:text/javascript,postMessage(1)'), 'onmessage', 'onerror'),
  'SharedWorker': () => new SharedWorker(T + '/shared.js'),
  'service worker': () => navigator.serviceWorker.register(T + '/service.js'),
  'fetch from a worker of its own': async () => { const said = await child("fetch('" + T + "/nested',{mode:'no-cors'}).then(()=>postMessage('worked'),()=>postMessage('refused'))"); if (said !== 'worked') throw new Error(said); },
  'data: worker from a worker of its own': async () => { const said = await child("try{const w=new Worker('data:text/javascript,postMessage(1)');w.onmessage=()=>postMessage('worked');w.onerror=(e)=>{e.preventDefault();postMessage('refused')}}catch{postMessage('refused')}"); if (said !== 'worked') throw new Error(said); },
};
`;
const bare = `${attempts}
(async () => {
  const results = {};
  for (const [name, attempt] of Object.entries(ATTEMPTS)) {
    try {
      await Promise.race([attempt(), new Promise((_, no) => setTimeout(() => no(new Error('no answer')), 3000))]);
      results[name] = 'WORKED';
    } catch (err) { results[name] = (err?.name + ': ' + err?.message).split('\\n')[0].slice(0, 150); }
  }
  postMessage(JSON.stringify({ origin: self.origin, secure: self.isSecureContext, results }));
})();`;
/** The same as an agent's script: here the shim has taken most of the names away as well. */
const asScript = `${attempts}
for (const [name, attempt] of Object.entries(ATTEMPTS)) {
  try {
    await Promise.race([(async () => attempt())(), new Promise((_, no) => setTimeout(() => no(new Error('no answer')), 1000))]);
    world.log('WORKED', name);
  } catch {}
}
world.log('finished');`;

let failed = 0;
function check(ok, what, detail = '') {
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail === '' ? '' : `: ${detail}`}`);
}

const vite = await createViteServer({ configFile: false, logLevel: 'error', server: { host: '127.0.0.1', port: PORT, strictPort: true }, appType: 'custom' });
await vite.listen();
// A page on the internet may not reach this computer unasked, which would hide what the policy does.
const browser = await playwright.chromium.launch({
  args: ['--disable-features=LocalNetworkAccessChecks,BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessRespectPreflightResults'],
});
try {
  console.log(`Chromium ${browser.version()}`);
  const context = await browser.newContext();
  const page = await context.newPage();
  page.on('console', (m) => m.text().startsWith('worker error') && console.log(`     ${m.text()}`));
  await context.route(`${SECURE}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>x</title><body></body>' });
    const answer = await fetch(`http://127.0.0.1:${PORT}${url.pathname}${url.search}`);
    return route.fulfill({ status: answer.status, contentType: answer.headers.get('content-type') ?? '', body: Buffer.from(await answer.arrayBuffer()) });
  });
  await page.goto(`${SECURE}/`);
  check(await page.evaluate(() => isSecureContext), 'the page is a secure context, as when deployed');

  /** Runs a worker's program in the real frame, or in one with another policy. */
  const inFrame = (source, policy) =>
    page.evaluate(
      async ([program, other]) => {
        const { FRAME_HTML, FRAME_POLICY } = await import('/src/world/rules/scriptSource.ts');
        const frame = document.createElement('iframe');
        frame.setAttribute('sandbox', 'allow-scripts');
        frame.srcdoc = other ? FRAME_HTML.replace(FRAME_POLICY, other) : FRAME_HTML;
        const { port1, port2 } = new MessageChannel();
        const answer = new Promise((resolve) => {
          // An error of a worker inside the worker arrives here too, and is not the end.
          port1.onmessage = (ev) => (typeof ev.data === 'string' ? resolve(ev.data) : console.log('worker error', JSON.stringify(ev.data)));
        });
        frame.onload = () => frame.contentWindow.postMessage(program, '*', [port2]);
        document.body.append(frame);
        const result = await Promise.race([answer, new Promise((r) => setTimeout(() => r('no answer'), 120_000))]);
        frame.remove();
        return result;
      },
      [source, policy ?? ''],
    );

  const open = JSON.parse(await inFrame(bare, "default-src * data: blob: 'unsafe-inline' 'unsafe-eval'"));
  const seen = arrived.splice(0);
  const noticed = Object.entries(open.results).filter(([, r]) => r === 'WORKED').map(([name]) => name);
  check(noticed.length >= 10 && seen.length >= 8, 'without the policy the attempts do get out', `${noticed.join(', ')}; arrived: ${seen.join(', ')}`);

  const shut = JSON.parse(await inFrame(bare));
  check(shut.origin === 'null', 'the worker has an origin of its own', shut.origin);
  for (const [name, result] of Object.entries(shut.results)) check(result !== 'WORKED', name, result);
  check(arrived.length === 0, 'nothing reached the server', arrived.splice(0).join(', '));

  const inline = await page.evaluate(async () => {
    const { FRAME_HTML } = await import('/src/world/rules/scriptSource.ts');
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts');
    let said = false;
    addEventListener('message', (ev) => ev.source === frame.contentWindow && (said = true));
    frame.srcdoc = `${FRAME_HTML}<script>parent.postMessage('ran', '*')</script>`;
    await new Promise((resolve) => { frame.onload = resolve; document.body.append(frame); });
    await new Promise((resolve) => setTimeout(resolve, 200));
    let reachable = true;
    try { reachable = frame.contentWindow.document !== undefined; } catch { reachable = false; }
    frame.remove();
    return { said, reachable };
  });
  check(!inline.said, 'the frame runs no script but its own');
  check(!inline.reachable, 'the frame and the page cannot reach into each other');

  // The product itself: host, frame, shim.
  await page.evaluate(async () => {
    const { createWorldStore } = await import('/src/world/worldStore.ts');
    const { createRulesHost } = await import('/src/world/rules/rulesHost.ts');
    const { createFrameSandbox } = await import('/src/world/rules/frameSandbox.ts');
    const store = createWorldStore({ localPeerId: 0, engines: () => ['none', 'simple'], send: () => undefined });
    window.store = store;
    window.host = createRulesHost({ store, drive: () => true, players: () => null, say: () => undefined, createSandbox: createFrameSandbox, createControl: createFrameSandbox, hidden: () => document.hidden, peerReady: () => false });
    window.longestFrame = 0;
    let last = performance.now();
    const loop = (now) => {
      window.longestFrame = Math.max(window.longestFrame, now - last);
      last = now;
      window.host.update(performance.now());
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
    window.load = (args) => Promise.resolve().then(() => window.host.load(args)).then((r) => r.state, (err) => `refused: ${err.message}`);
  });
  const load = (args) => page.evaluate((a) => window.load(a), args);
  const list = () => page.evaluate(() => window.host.list());
  const setOf = async (name) => (await list()).find((s) => s.name === name);
  const waitFor = async (name, ready, ms = 8000) => {
    const end = Date.now() + ms;
    for (;;) {
      const set = await setOf(name);
      if (ready(set) || Date.now() > end) return set;
      await new Promise((r) => setTimeout(r, 50));
    }
  };

  check((await load({ name: 'escape', script: asScript })) === 'running', 'a script that tries every way out loads');
  const escape = await waitFor('escape', (s) => s.log.some((l) => l.includes('finished')), 40_000);
  check(escape.log.length === 1 && escape.log[0].includes('finished') && arrived.length === 0, 'and gets nowhere', [...escape.log, ...arrived.splice(0)].join(' | '));

  check(/SyntaxError.*line 2/.test(await load({ name: 'typo', script: 'let a = 1;\nlet b = ;' })), 'a syntax error is reported with its line', (await setOf('typo')).reason);
  check(/ReferenceError: foo.*line 3/.test(await load({ name: 'typo', script: '\n\nfoo();' })), 'and so is an error at the start', (await setOf('typo')).reason);

  await page.evaluate(() => (window.longestFrame = 0));
  let since = Date.now();
  const spun = await load({ name: 'spin', script: 'while (true) {}' });
  check(/did not answer/.test(spun), 'an endless loop at the start is stopped', `after ${Date.now() - since} ms, ${spun}`);
  check((await load({ name: 'spin', script: "world.on('go', () => { for (;;) {} });" })) === 'running', 'one in a handler loads');
  since = Date.now();
  await page.evaluate(() => window.store.emit({ name: 'go' }));
  const spinning = await waitFor('spin', (s) => s.state === 'error');
  check(spinning.state === 'error', 'and is stopped', `after ${Date.now() - since} ms, ${spinning.reason}`);
  check((await load({ name: 'spin', script: "world.on('go', async () => { for (;;) await null; });" })) === 'running', 'one that awaits nothing loads');
  await page.evaluate(() => window.store.emit({ name: 'go' }));
  check((await waitFor('spin', (s) => s.state === 'error')).state === 'error', 'and is stopped');
  check((await load({ name: 'spin', script: "world.on('go', () => { for (;;) {} });" })) === 'running', 'the player can stop one that spins');
  await page.evaluate(() => { window.store.emit({ name: 'go' }); });
  await page.waitForTimeout(300);
  check(await page.evaluate(() => { const t = performance.now(); window.host.stop('spin'); return document.querySelectorAll('iframe').length === 2 && performance.now() - t < 50; }), 'at once, frame and all');

  // A healthy script must outlive what only looks like an endless loop (pageWatch.ts). The frames left are the
  // first script's and the watchdog's control, which has no script in it.
  const steady = "world.on('tick', () => {}); world.on('slow', () => { const end = Date.now() + 5; while (Date.now() < end); });";
  check((await load({ name: 'steady', script: steady })) === 'running', 'a healthy script loads');
  await page.evaluate(async () => {
    for (let i = 0; i < 6; i++) {
      const end = performance.now() + 1700;
      while (performance.now() < end);
      await new Promise((r) => setTimeout(r));
    }
  });
  await page.waitForTimeout(3000);
  check((await setOf('steady')).state === 'running', 'and outlives a page that stands still again and again', (await setOf('steady')).reason);
  const stalls = await page.evaluate(() => window.host.pageStalls());
  check(stalls.some((s) => s.what === 'page' && s.for_s >= 1), 'which is on record as a stall of the page', JSON.stringify(stalls));
  for (let k = 0; k < 4; k++) {
    await page.evaluate(() => { for (let i = 0; i < 500; i++) window.store.emit({ name: 'slow' }); });
    await page.waitForTimeout(40);
  }
  await page.waitForTimeout(12_000);
  check((await setOf('steady')).state === 'running', 'and a backlog of events that takes it 10 s', (await setOf('steady')).reason);
  await page.evaluate(() => (window.longestFrame = 0));

  await load({ name: 'flood', script: "world.on('go', () => { for (;;) postMessage('x'); });" });
  await page.evaluate(() => window.store.emit({ name: 'go' }));
  const flood = await waitFor('flood', (s) => s.state === 'error');
  check(/too much/.test(flood.reason ?? ''), 'a script that floods is cut off', flood.reason);
  await load({ name: 'flood', script: "world.on('go', () => postMessage('x'.repeat(5e7)));" });
  await page.evaluate(() => window.store.emit({ name: 'go' }));
  check((await waitFor('flood', (s) => s.state === 'error')).state === 'error', 'and one that sends something huge');
  check((await page.evaluate(() => window.longestFrame)) < 500, 'the page kept drawing throughout', `longest frame ${Math.round(await page.evaluate(() => window.longestFrame))} ms`);

  await page.evaluate(() => window.host.dispose());
  check(await page.evaluate(() => document.querySelectorAll('iframe').length === 0), 'nothing is left when the host goes');
} finally {
  await browser.close();
  await vite.close();
  target.close();
}
console.log(failed === 0 ? 'All held.' : `${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
