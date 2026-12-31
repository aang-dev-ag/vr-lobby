#!/usr/bin/env node
/**
 * Zero-dependency headless Chromium WebXR performance gate for web/dist/.
 *
 *   node scripts/check-perf.mjs              # run VR benchmark gate against web/dist/
 *   node scripts/check-perf.mjs --json       # print machine-readable JSON summary
 *   node scripts/check-perf.mjs --self-test  # verify every budget ceiling triggers FAIL
 *
 * Exit codes: 0 = pass, 1 = performance ceiling failed, 2 = missing web/dist/, 3 = Chromium not found.
 *
 * Targets >72 FPS (<= 13.89 ms @ 72 Hz, <= 12.50 ms @ 80 Hz VRLink) on an RTX 3060 Laptop GPU
 * and >= 72 FPS standalone on Steam Frame (Adreno 750). Uses SwiftShader in headless Chromium, so
 * frame wall-clock times are NOT comparable to real GPU FPS; hardware-independent structural counts,
 * WebGL resource stability, sky baking, DOM churn, upload counts, and script CPU time per frame are
 * the enforced regression guards.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createReadStream, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(HERE, '..');
const DIST_DIR = join(WEB_DIR, 'dist');
const BUDGETS = JSON.parse(readFileSync(join(WEB_DIR, 'perf-budgets.json'), 'utf8'));
const FAKE_WEBXR = readFileSync(join(HERE, 'fake-webxr.js'), 'utf8');

export const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.glb': 'model/gltf-binary',
  '.bin': 'application/octet-stream',
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function measureIndexGzipBytes() {
  const assetsDir = join(DIST_DIR, 'assets');
  if (!existsSync(assetsDir)) return null;
  const entry = readdirSync(assetsDir).find((f) => f.startsWith('index-') && f.endsWith('.js'));
  if (!entry) return null;
  return gzipSync(readFileSync(join(assetsDir, entry))).byteLength;
}

/** Pure evaluator: checks every ceiling in perf-budgets.json against measured metrics. */
export function evaluatePerfMetrics(measured, budgets = BUDGETS) {
  const b = budgets.browserVr;
  const checks = [
    { name: 'bundle.indexGzipBytes', actual: measured.indexGzipBytes, ceiling: budgets.bundle.indexGzipBytesMax, unit: 'B', ok: measured.indexGzipBytes <= budgets.bundle.indexGzipBytesMax },
    { name: 'backdropBaked', actual: measured.backdropBaked ? 1 : 0, ceiling: 1, unit: 'bool', ok: measured.backdropBaked === true },
    { name: 'render.calls (peak)', actual: measured.peakDrawCalls, ceiling: b.maxDrawCalls, unit: '', ok: measured.peakDrawCalls <= b.maxDrawCalls },
    { name: 'render.triangles (peak)', actual: measured.peakTriangles, ceiling: b.maxTriangles, unit: '', ok: measured.peakTriangles <= b.maxTriangles },
    { name: 'memory.textures (peak)', actual: measured.peakTextures, ceiling: b.maxTextures, unit: '', ok: measured.peakTextures <= b.maxTextures },
    { name: 'memory.geometries (peak)', actual: measured.peakGeometries, ceiling: b.maxGeometries, unit: '', ok: measured.peakGeometries <= b.maxGeometries },
    { name: 'memory.textures (leak)', actual: measured.textureLeak, ceiling: b.maxTextureLeak, unit: '', ok: measured.textureLeak <= b.maxTextureLeak },
    { name: 'memory.geometries (leak)', actual: measured.geometryLeak, ceiling: b.maxGeometryLeak, unit: '', ok: measured.geometryLeak <= b.maxGeometryLeak },
    { name: 'dom.Nodes (delta)', actual: measured.domNodesDelta, ceiling: b.maxDomNodesDelta, unit: '', ok: measured.domNodesDelta <= b.maxDomNodesDelta },
    { name: 'dom.LayoutObjects (delta)', actual: measured.layoutObjectsDelta, ceiling: b.maxLayoutObjectsDelta, unit: '', ok: measured.layoutObjectsDelta <= b.maxLayoutObjectsDelta },
    { name: 'dom.LayoutCount (delta)', actual: measured.layoutCountDelta, ceiling: b.maxLayoutCountDelta, unit: '', ok: measured.layoutCountDelta <= b.maxLayoutCountDelta },
    { name: 'dom.RecalcStyleCount (delta)', actual: measured.recalcStyleCountDelta, ceiling: b.maxRecalcStyleCountDelta, unit: '', ok: measured.recalcStyleCountDelta <= b.maxRecalcStyleCountDelta },
    { name: 'gl.texUploadsPerSec', actual: measured.texUploadsPerSec, ceiling: b.maxTexUploadsPerSec, unit: '/s', ok: measured.texUploadsPerSec <= b.maxTexUploadsPerSec },
    { name: 'canvas.drawsPerSec', actual: measured.canvasDrawsPerSec, ceiling: b.maxCanvasDrawsPerSec, unit: '/s', ok: measured.canvasDrawsPerSec <= b.maxCanvasDrawsPerSec },
    { name: 'gl.shaderCompiles (steady)', actual: measured.steadyShaderCompiles, ceiling: b.maxSteadyShaderCompiles, unit: '', ok: measured.steadyShaderCompiles <= b.maxSteadyShaderCompiles },
    { name: 'js.scriptMsPerFrame', actual: measured.scriptMsPerFrame, ceiling: b.maxScriptMsPerFrame, unit: 'ms', ok: measured.scriptMsPerFrame <= b.maxScriptMsPerFrame },
    { name: 'errors.console', actual: measured.consoleErrors, ceiling: b.maxConsoleErrors, unit: '', ok: measured.consoleErrors <= b.maxConsoleErrors },
    { name: 'errors.page', actual: measured.pageErrors, ceiling: b.maxPageErrors, unit: '', ok: measured.pageErrors <= b.maxPageErrors },
  ];
  return { passed: checks.every((c) => c.ok), checks };
}

function runSelfTest() {
  const b = BUDGETS.browserVr;
  const clean = {
    indexGzipBytes: BUDGETS.bundle.indexGzipBytesMax,
    backdropBaked: true,
    peakDrawCalls: b.maxDrawCalls,
    peakTriangles: b.maxTriangles,
    peakTextures: b.maxTextures,
    peakGeometries: b.maxGeometries,
    textureLeak: b.maxTextureLeak,
    geometryLeak: b.maxGeometryLeak,
    domNodesDelta: b.maxDomNodesDelta,
    layoutObjectsDelta: b.maxLayoutObjectsDelta,
    layoutCountDelta: b.maxLayoutCountDelta,
    recalcStyleCountDelta: b.maxRecalcStyleCountDelta,
    texUploadsPerSec: b.maxTexUploadsPerSec,
    canvasDrawsPerSec: b.maxCanvasDrawsPerSec,
    steadyShaderCompiles: b.maxSteadyShaderCompiles,
    scriptMsPerFrame: b.maxScriptMsPerFrame,
    consoleErrors: b.maxConsoleErrors,
    pageErrors: b.maxPageErrors,
  };
  assert.equal(evaluatePerfMetrics(clean).passed, true, 'boundary values must pass');

  const violations = [
    ['indexGzipBytes', { indexGzipBytes: clean.indexGzipBytes + 1 }, 'bundle.indexGzipBytes'],
    ['backdropBaked', { backdropBaked: false }, 'backdropBaked'],
    ['peakDrawCalls', { peakDrawCalls: clean.peakDrawCalls + 1 }, 'render.calls (peak)'],
    ['peakTriangles', { peakTriangles: clean.peakTriangles + 1 }, 'render.triangles (peak)'],
    ['peakTextures', { peakTextures: clean.peakTextures + 1 }, 'memory.textures (peak)'],
    ['peakGeometries', { peakGeometries: clean.peakGeometries + 1 }, 'memory.geometries (peak)'],
    ['textureLeak', { textureLeak: clean.textureLeak + 1 }, 'memory.textures (leak)'],
    ['geometryLeak', { geometryLeak: clean.geometryLeak + 1 }, 'memory.geometries (leak)'],
    ['domNodesDelta', { domNodesDelta: clean.domNodesDelta + 1 }, 'dom.Nodes (delta)'],
    ['layoutObjectsDelta', { layoutObjectsDelta: clean.layoutObjectsDelta + 1 }, 'dom.LayoutObjects (delta)'],
    ['layoutCountDelta', { layoutCountDelta: clean.layoutCountDelta + 1 }, 'dom.LayoutCount (delta)'],
    ['recalcStyleCountDelta', { recalcStyleCountDelta: clean.recalcStyleCountDelta + 1 }, 'dom.RecalcStyleCount (delta)'],
    ['texUploadsPerSec', { texUploadsPerSec: clean.texUploadsPerSec + 0.1 }, 'gl.texUploadsPerSec'],
    ['canvasDrawsPerSec', { canvasDrawsPerSec: clean.canvasDrawsPerSec + 0.1 }, 'canvas.drawsPerSec'],
    ['steadyShaderCompiles', { steadyShaderCompiles: clean.steadyShaderCompiles + 1 }, 'gl.shaderCompiles (steady)'],
    ['scriptMsPerFrame', { scriptMsPerFrame: clean.scriptMsPerFrame + 0.1 }, 'js.scriptMsPerFrame'],
    ['consoleErrors', { consoleErrors: clean.consoleErrors + 1 }, 'errors.console'],
    ['pageErrors', { pageErrors: clean.pageErrors + 1 }, 'errors.page'],
  ];
  for (const [label, patch, expectedName] of violations) {
    const res = evaluatePerfMetrics({ ...clean, ...patch });
    assert.equal(res.passed, false, `violation ${label} must fail`);
    const failedNames = res.checks.filter((c) => !c.ok).map((c) => c.name);
    assert.deepEqual(failedNames, [expectedName], `violation ${label} must fail only ${expectedName}`);
  }
  console.log(`check-perf --self-test passed (${violations.length} ceilings verified)`);
}

function scanPlaywrightCacheDir(baseDir, prefix, relCandidates) {
  if (!baseDir || !existsSync(baseDir)) return null;
  let dirs;
  try {
    dirs = readdirSync(baseDir)
      .filter((d) => d.startsWith(prefix))
      .sort((a, b) => Number(b.slice(prefix.length)) - Number(a.slice(prefix.length)));
  } catch {
    return null;
  }
  for (const dir of dirs) {
    for (const rel of relCandidates) {
      const candidate = join(baseDir, dir, rel);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function whichBinary(name) {
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const out = execFileSync(cmd, [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const first = out.split(/\r?\n/).find((line) => line.trim().length > 0);
    return first && existsSync(first.trim()) ? first.trim() : null;
  } catch {
    return null;
  }
}

export function findChromium() {
  if (process.env.CHROME && existsSync(process.env.CHROME)) return process.env.CHROME;

  const cacheDirs = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    join(homedir(), 'Library', 'Caches', 'ms-playwright'),
    join(homedir(), '.cache', 'ms-playwright'),
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'ms-playwright') : null,
  ].filter(Boolean);

  const fullCandidates = [
    'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    'chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
    'chrome-linux64/chrome',
    'chrome-linux/chrome',
    'chrome-win64/chrome.exe',
    'chrome-win/chrome.exe',
  ];
  const shellCandidates = [
    'chrome-headless-shell-mac-arm64/chrome-headless-shell',
    'chrome-headless-shell-mac/chrome-headless-shell',
    'chrome-headless-shell-linux64/chrome-headless-shell',
    'chrome-headless-shell-win64/chrome-headless-shell.exe',
  ];

  for (const dir of cacheDirs) {
    const found = scanPlaywrightCacheDir(dir, 'chromium-', fullCandidates);
    if (found) return found;
  }
  for (const dir of cacheDirs) {
    const found = scanPlaywrightCacheDir(dir, 'chromium_headless_shell-', shellCandidates);
    if (found) return found;
  }

  for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
    const found = whichBinary(name);
    if (found) return found;
  }
  const fixedPaths = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ];
  for (const p of fixedPaths) {
    if (existsSync(p)) return p;
  }

  const require = createRequire(import.meta.url);
  for (const id of [process.env.PLAYWRIGHT, 'playwright', 'playwright-core'].filter(Boolean)) {
    try {
      const pw = require(id);
      const exe = pw?.chromium?.executablePath?.();
      if (exe && existsSync(exe)) return exe;
    } catch {
      // Optional fallback when Playwright is installed outside node_modules.
    }
  }
  return null;
}

export class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', (err) => reject(err.error ?? new Error('CDP WebSocket error')), { once: true });
    });
    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id !== undefined) {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(`CDP ${entry.method}: ${msg.error.message}`));
        else entry.resolve(msg.result);
        return;
      }
      const handlers = this.listeners.get(msg.method);
      if (handlers) for (const fn of handlers) fn(msg.params);
    });
  }

  on(method, fn) {
    let list = this.listeners.get(method);
    if (!list) {
      list = [];
      this.listeners.set(method, list);
    }
    list.push(fn);
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { method, resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression, { userGesture = false, awaitPromise = false } = {}) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise,
      userGesture,
    });
    if (res.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description ?? res.exceptionDetails.text;
      throw new Error(`Page evaluation failed: ${desc}`);
    }
    return res.result?.value;
  }

  async metrics() {
    const { metrics } = await this.send('Performance.getMetrics');
    const out = {};
    for (const m of metrics) out[m.name] = m.value;
    return out;
  }

  close() {
    for (const entry of this.pending.values()) entry.reject(new Error('CDP connection closed'));
    this.pending.clear();
    try {
      this.ws.close();
    } catch {
      // Already closed.
    }
  }
}

const PROBE_SCRIPT = `(() => {
  if (location.protocol === 'http:' && !sessionStorage.getItem('__perfSeeded')) {
    sessionStorage.setItem('__perfSeeded', '1');
    localStorage.setItem('vr-lobby.backdrop', 'synthwave');
    localStorage.setItem('vr-lobby.pinnedPanels', JSON.stringify(['menu', 'agent', 'clipboard']));
  }
  const probe = (window.__perfProbe = { texUploads: 0, canvasDraws: 0, shaderCompiles: 0 });
  if (typeof WebGL2RenderingContext !== 'undefined') {
    const origTexImage2D = WebGL2RenderingContext.prototype.texImage2D;
    WebGL2RenderingContext.prototype.texImage2D = function (...args) {
      probe.texUploads++;
      return origTexImage2D.apply(this, args);
    };
    const origTexSubImage2D = WebGL2RenderingContext.prototype.texSubImage2D;
    WebGL2RenderingContext.prototype.texSubImage2D = function (...args) {
      probe.texUploads++;
      return origTexSubImage2D.apply(this, args);
    };
    const origCompileShader2 = WebGL2RenderingContext.prototype.compileShader;
    WebGL2RenderingContext.prototype.compileShader = function (...args) {
      probe.shaderCompiles++;
      return origCompileShader2.apply(this, args);
    };
  }
  if (typeof WebGLRenderingContext !== 'undefined') {
    const origCompileShader1 = WebGLRenderingContext.prototype.compileShader;
    WebGLRenderingContext.prototype.compileShader = function (...args) {
      probe.shaderCompiles++;
      return origCompileShader1.apply(this, args);
    };
  }
  if (typeof CanvasRenderingContext2D !== 'undefined') {
    const origDrawImage = CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage = function (...args) {
      probe.canvasDraws++;
      return origDrawImage.apply(this, args);
    };
  }
})();`;

function startStaticServer() {
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const file = normalize(join(DIST_DIR, rel));
    if (!file.startsWith(DIST_DIR) || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[extname(file)] ?? 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    createReadStream(file).pipe(res);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function launchChromium(chromePath, userDataDir) {
  const isHeadlessShell = /headless[-_]shell/i.test(basename(chromePath));
  const args = [
    isHeadlessShell ? '--headless' : '--headless=new',
    '--remote-debugging-port=0',
    '--no-sandbox',
    '--disable-gpu-sandbox',
    '--disable-dev-shm-usage',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
    '--disable-blink-features=WebXR',
    '--use-fake-device-for-media-stream',
    '--use-fake-ui-for-media-stream',
    '--autoplay-policy=no-user-gesture-required',
    '--window-size=1280,720',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ];
  const proc = spawn(chromePath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  const wsEndpoint = await new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for Chromium DevTools:\n${stderr}`)), 20_000);
    proc.stderr.on('data', (chunk) => {
      stderr += String(chunk);
      const match = /DevTools listening on (ws:\/\/127\.0\.0\.1:(\d+)\/[^\s]+)/.exec(stderr);
      if (match) {
        clearTimeout(timer);
        resolve({ wsUrl: match[1], port: Number(match[2]) });
      }
    });
    proc.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.once('exit', (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`Chromium exited before ready (code=${code}, signal=${signal}):\n${stderr}`));
    });
  });
  return { proc, ...wsEndpoint };
}

export async function getPageTargetWsUrl(port) {
  const listRes = await fetch(`http://127.0.0.1:${port}/json/list`);
  const targets = await listRes.json();
  const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (page) return page.webSocketDebuggerUrl;
  const created = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' });
  const target = await created.json();
  if (!target.webSocketDebuggerUrl) throw new Error('Could not obtain CDP page WebSocket URL');
  return target.webSocketDebuggerUrl;
}

export async function waitFor(fn, label, timeoutMs = 45_000, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = await fn();
    if (val) return val;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
    await sleep(intervalMs);
  }
}

function readDiagScript() {
  return `(() => {
    const d = window.__vrLobbyDiag?.();
    if (!d) return null;
    return {
      inVR: d.inVR,
      xrFramesRendered: d.xrFramesRendered,
      backdrop: d.backdrop,
      backdropBaked: d.backdropBaked,
      graphics: d.graphics,
      calls: d.render?.calls ?? 0,
      triangles: d.render?.triangles ?? 0,
      textures: d.world?.assets?.memory?.textures ?? 0,
      geometries: d.world?.assets?.memory?.geometries ?? 0,
      screens: (d.screens ?? []).map((s) => s.id),
      probe: { ...(window.__perfProbe ?? { texUploads: 0, canvasDraws: 0, shaderCompiles: 0 }) },
    };
  })()`;
}

function printReport(measured, result, chromePath, elapsedMs, framesMeasured) {
  const t = BUDGETS.target;
  console.log(`\nVR Performance Gate — target >${t.minFps} FPS (<= ${t.frameBudget72HzMs} ms @ 72 Hz, <= ${t.frameBudget80HzMs} ms @ 80 Hz)`);
  console.log(`Reference GPU: ${t.referenceHardware}`);
  console.log(`Browser: ${chromePath}`);
  console.log(`Scenario: ${measured.backdrop} (baked=${measured.backdropBaked}), pinned=[${measured.screens.join(',')}], hands=on`);
  console.log(`Window: ${framesMeasured} VR frames over ${(elapsedMs / 1000).toFixed(2)} s (SwiftShader: timing != GPU FPS)`);
  console.log('');
  const nameW = 28;
  console.log(`${'Metric'.padEnd(nameW)} ${'Measured'.padStart(12)} ${'Ceiling'.padStart(12)}  Status`);
  console.log(`${'-'.repeat(nameW)} ${'-'.repeat(12)} ${'-'.repeat(12)}  ------`);
  for (const c of result.checks) {
    const fmt = (v) => (c.unit === 'bool' ? (v ? 'true' : 'false') : Number.isInteger(v) ? `${v}${c.unit}` : `${v.toFixed(2)}${c.unit}`);
    console.log(`${c.name.padEnd(nameW)} ${fmt(c.actual).padStart(12)} ${fmt(c.ceiling).padStart(12)}  ${c.ok ? 'PASS' : 'FAIL'}`);
  }
  console.log('');
}

async function runGate({ json }) {
  if (!existsSync(join(DIST_DIR, 'index.html'))) {
    console.error(`Missing ${join(DIST_DIR, 'index.html')}: run "pnpm build" first.`);
    process.exit(2);
  }
  const indexGzipBytes = measureIndexGzipBytes();
  if (indexGzipBytes === null) {
    console.error('Missing web/dist/assets/index-*.js: run "pnpm build" first.');
    process.exit(2);
  }
  const chromePath = findChromium();
  if (!chromePath) {
    console.error('No Chromium/Chrome binary found. Set CHROME or install Playwright Chromium to run check:perf.');
    process.exit(3);
  }

  const userDataDir = mkdtempSync(join(tmpdir(), 'vr-lobby-perf-'));
  const server = await startStaticServer();
  const origin = `http://127.0.0.1:${server.address().port}`;
  let proc = null;
  let cdp = null;
  const cleanup = () => {
    cdp?.close();
    cdp = null;
    if (proc && !proc.killed) proc.kill('SIGKILL');
    proc = null;
    server.close();
    try {
      rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // Best-effort temp dir cleanup.
    }
  };
  const onSignal = (sig) => {
    cleanup();
    process.exit(sig === 'SIGINT' ? 130 : 143);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    const launched = await launchChromium(chromePath, userDataDir);
    proc = launched.proc;
    const wsUrl = await getPageTargetWsUrl(launched.port);
    cdp = new CdpClient(wsUrl);
    await cdp.ready;

    const consoleErrors = [];
    const pageErrors = [];
    cdp.on('Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error') consoleErrors.push(p.args?.map((a) => a.value ?? a.description).join(' ') ?? 'console.error');
    });
    cdp.on('Log.entryAdded', (p) => {
      if (p.entry?.level === 'error') consoleErrors.push(p.entry.text ?? 'log.error');
    });
    cdp.on('Runtime.exceptionThrown', (p) => {
      pageErrors.push(p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text ?? 'exception');
    });

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    await cdp.send('Performance.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: FAKE_WEBXR });
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: PROBE_SCRIPT });

    await cdp.send('Page.navigate', { url: `${origin}/?autoupdate=0` });
    await waitFor(
      () => cdp.eval(`Boolean(document.getElementById('btn-enter-vr') && !document.getElementById('btn-enter-vr').disabled && typeof window.__vrLobbyDiag === 'function')`),
      'page boot and Enter VR button',
    );
    await cdp.eval(`document.getElementById('btn-enter-vr').click()`, { userGesture: true });
    await waitFor(() => cdp.eval(`window.__vrLobbyDiag().inVR === true`), 'VR session start');
    await cdp.eval(`window.__xr.hands(true)`);

    const b = BUDGETS.browserVr;
    await waitFor(async () => {
      const d = await cdp.eval(readDiagScript());
      if (!d) return false;
      return d.xrFramesRendered >= b.warmupFrames && (d.backdropBaked === true || d.xrFramesRendered >= b.backdropBakeMaxFrames);
    }, 'VR warmup and backdrop bake', 60_000, 200);

    const t0 = performance.now();
    const metricsStart = await cdp.metrics();
    const diagStart = await cdp.eval(readDiagScript());

    let peakDrawCalls = diagStart.calls;
    let peakTriangles = diagStart.triangles;
    let peakTextures = diagStart.textures;
    let peakGeometries = diagStart.geometries;
    let diagEnd = diagStart;

    for (;;) {
      await sleep(200);
      diagEnd = await cdp.eval(readDiagScript());
      peakDrawCalls = Math.max(peakDrawCalls, diagEnd.calls);
      peakTriangles = Math.max(peakTriangles, diagEnd.triangles);
      peakTextures = Math.max(peakTextures, diagEnd.textures);
      peakGeometries = Math.max(peakGeometries, diagEnd.geometries);
      const frames = diagEnd.xrFramesRendered - diagStart.xrFramesRendered;
      const elapsed = performance.now() - t0;
      if (frames >= b.measureMinFrames && elapsed >= b.measureMinMs) break;
      if (elapsed > 60_000) throw new Error(`Timed out collecting ${b.measureMinFrames} VR frames (got ${frames})`);
    }

    const elapsedMs = performance.now() - t0;
    const elapsedSec = elapsedMs / 1000;
    const metricsEnd = await cdp.metrics();
    const framesMeasured = diagEnd.xrFramesRendered - diagStart.xrFramesRendered;
    const metricDelta = (name) => (metricsEnd[name] ?? 0) - (metricsStart[name] ?? 0);

    assert.equal(diagEnd.inVR, true, 'expected active VR session during perf measurement');
    assert.equal(diagEnd.graphics, 'full', 'expected full desktop graphics profile in headless check');
    assert.equal(diagEnd.backdrop, 'synthwave', 'expected seeded synthwave backdrop');
    assert.ok(diagEnd.screens.length >= 3, `expected >=3 seeded pinned panels, got ${diagEnd.screens.length}`);

    const measured = {
      indexGzipBytes,
      backdrop: diagEnd.backdrop,
      backdropBaked: diagEnd.backdropBaked,
      screens: diagEnd.screens,
      peakDrawCalls,
      peakTriangles,
      peakTextures,
      peakGeometries,
      textureLeak: diagEnd.textures - diagStart.textures,
      geometryLeak: diagEnd.geometries - diagStart.geometries,
      domNodesDelta: metricDelta('Nodes'),
      layoutObjectsDelta: metricDelta('LayoutObjects'),
      layoutCountDelta: metricDelta('LayoutCount'),
      recalcStyleCountDelta: metricDelta('RecalcStyleCount'),
      texUploadsPerSec: (diagEnd.probe.texUploads - diagStart.probe.texUploads) / elapsedSec,
      canvasDrawsPerSec: (diagEnd.probe.canvasDraws - diagStart.probe.canvasDraws) / elapsedSec,
      steadyShaderCompiles: diagEnd.probe.shaderCompiles - diagStart.probe.shaderCompiles,
      scriptMsPerFrame: (metricDelta('ScriptDuration') * 1000) / Math.max(1, framesMeasured),
      consoleErrors: consoleErrors.length,
      pageErrors: pageErrors.length,
    };
    const result = evaluatePerfMetrics(measured, BUDGETS);
    if (json) {
      console.log(JSON.stringify({ chromePath, framesMeasured, elapsedMs, measured, ...result }, null, 2));
    } else {
      printReport(measured, result, chromePath, elapsedMs, framesMeasured);
      if (consoleErrors.length > 0) console.error('Console errors:', consoleErrors);
      if (pageErrors.length > 0) console.error('Page errors:', pageErrors);
    }
    if (!result.passed) process.exitCode = 1;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    cleanup();
  }
}

const isMain = process.argv[1] && normalize(process.argv[1]) === normalize(fileURLToPath(import.meta.url));
if (isMain) {
  if (process.argv.includes('--self-test')) runSelfTest();
  else await runGate({ json: process.argv.includes('--json') });
}
