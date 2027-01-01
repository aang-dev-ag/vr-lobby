#!/usr/bin/env node
/**
 * Benchmark of the v2 avatar: the neural face driver and the realistic head (docs/research/07-avatar-v2-performance.md).
 *
 *   node scripts/bench-avatar.mjs                       # everything, on this machine's graphics card
 *   node scripts/bench-avatar.mjs --only render         # one part: environment, inference, stream, render, contention
 *   node scripts/bench-avatar.mjs --models <dir> --speech <speech.wav>
 *   node scripts/bench-avatar.mjs --json <file>         # also write every number as JSON
 *   node scripts/bench-avatar.mjs --software            # SwiftShader instead of the graphics card (structure only)
 *   node scripts/bench-avatar.mjs --shot <file.png> [--shapes jawOpen=0.7,...] [--yaw 30] [--avatars 2]
 *                                                       # a picture of the realistic head, and nothing else
 *
 * It builds the benchmark page (bench/avatar.html, src/perf/avatarBench.ts) into build/avatar-bench/, serves
 * it and drives it in Chromium over the DevTools protocol, as check-perf.mjs does. Unlike that gate it uses the
 * real graphics card and enforces nothing: it is for measuring, on a machine that has one.
 *
 * `--models`: a folder with local copies of the model's files (lam-int8.onnx, wav2arkit_cpu.onnx and
 * wav2arkit_cpu.onnx.data), served by this script. Without it the page downloads the published files (146 MB
 * and 404 MB), which is what a player's browser does: the first run then includes the download, and with
 * `--profile <dir>` a second run shows the load from the copy the browser kept.
 * `--speech`: 16-bit mono WAV of someone talking. Without it a made-up voice is used: timings hold, but how
 * late the mouth is cannot be read from it.
 * `--isolated`: serves the page cross-origin isolated, which lets the WASM backend use threads. The room's
 * own page on GitHub Pages is not isolated, so the default is what players get.
 *
 * Exit codes: 0 = done, 2 = build failed, 3 = Chromium not found.
 */
import { spawn } from 'node:child_process';
import { createReadStream, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CdpClient, MIME, findChromium, getPageTargetWsUrl, waitFor } from './check-perf.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(HERE, '..');
const OUT_DIR = join(WEB_DIR, 'build', 'avatar-bench');

function option(name) {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
}
const flag = (name) => process.argv.includes(name);

async function buildPage() {
  const { build } = await import('vite');
  await build({
    root: WEB_DIR,
    base: './',
    configFile: false,
    logLevel: 'warn',
    define: { __BUILD_ID__: JSON.stringify('bench'), __CHANGES__: '[]' },
    build: {
      outDir: OUT_DIR,
      emptyOutDir: true,
      target: 'es2022',
      assetsInlineLimit: 0,
      rolldownOptions: { input: join(WEB_DIR, 'bench', 'avatar.html') },
    },
  });
}

const MODEL_FILES = ['lam-int8.onnx', 'wav2arkit_cpu.onnx', 'wav2arkit_cpu.onnx.data'];

/** The two builds as the page is given them when they come from a local folder: not checked, not kept. */
function localModels(origin) {
  const file = (name) => ({ url: `${origin}/local/${name}`, bytes: 0, sha256: '', cacheName: name });
  return {
    int8: { id: 'int8', graph: file('lam-int8.onnx') },
    fp32: { id: 'fp32', graph: file('wav2arkit_cpu.onnx'), weights: { path: 'wav2arkit_cpu.onnx.data', ...file('wav2arkit_cpu.onnx.data') } },
  };
}

function serve({ models, speech, isolated, port }) {
  const extra = new Map();
  if (models) for (const name of MODEL_FILES) extra.set(`/local/${name}`, resolve(models, name));
  if (speech) extra.set('/local/speech.wav', resolve(speech));
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    // The page lies in bench/ and asks for the room's files (the head, the worklets) beside itself: they are a level up.
    const inOut = (path) => normalize(join(OUT_DIR, path.replace(/^\/+/, '')));
    const file = extra.get(pathname) ?? (existsSync(inOut(pathname)) ? inOut(pathname) : inOut(pathname.replace(/^\/bench\//, '/')));
    if ((!extra.has(pathname) && !file.startsWith(OUT_DIR)) || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[extname(file)] ?? (extname(file) === '.mjs' ? MIME['.js'] : extname(file) === '.wav' ? 'audio/wav' : 'application/octet-stream'),
      'Content-Length': statSync(file).size,
      'Cache-Control': 'no-store',
      ...(isolated ? { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'credentialless' } : {}),
    });
    createReadStream(file).pipe(res);
  });
  return new Promise((done, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', () => done(server));
  });
}

async function launch(chromePath, userDataDir, software) {
  const shell = /headless[-_]shell/i.test(basename(chromePath));
  const args = [
    shell ? '--headless' : '--headless=new',
    '--remote-debugging-port=0',
    '--no-sandbox',
    '--disable-gpu-sandbox',
    ...(software
      ? ['--use-angle=swiftshader', '--enable-unsafe-swiftshader']
      : ['--enable-gpu', '--use-angle=d3d11', '--ignore-gpu-blocklist', '--enable-unsafe-webgpu', '--enable-features=WebGPU', '--force-high-performance-gpu']),
    // The page's frames are not held to the display: the benchmark times what a frame costs.
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--autoplay-policy=no-user-gesture-required',
    '--enable-precise-memory-info',
    '--window-size=1280,720',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ];
  const proc = spawn(chromePath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  const port = await new Promise((done, fail) => {
    let stderr = '';
    const timer = setTimeout(() => fail(new Error(`Timed out waiting for Chromium DevTools:\n${stderr}`)), 20_000);
    proc.stderr.on('data', (chunk) => {
      stderr += String(chunk);
      const match = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(stderr);
      if (match) {
        clearTimeout(timer);
        done(Number(match[1]));
      }
    });
    proc.once('exit', (code) => {
      clearTimeout(timer);
      fail(new Error(`Chromium exited before it was ready (code ${code}):\n${stderr}`));
    });
  });
  return { proc, port };
}

const ms = (v) => (v === undefined || v === null ? '-' : `${v.toFixed(v < 10 ? 2 : 1)} ms`);
function table(title, head, rows) {
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
  console.log(`\n${title}`);
  console.log(head.map((h, i) => h.padEnd(widths[i])).join('  '));
  console.log(widths.map((w) => '-'.repeat(w)).join('  '));
  for (const row of rows) console.log(row.map((c, i) => String(c).padEnd(widths[i])).join('  '));
}

async function main() {
  const only = option('--only')?.split(',');
  const wants = (part) => !only || only.includes(part);
  const chromePath = findChromium();
  if (!chromePath) {
    console.error('No Chromium/Chrome binary found. Set CHROME or install Playwright Chromium.');
    process.exit(3);
  }
  try {
    await buildPage();
  } catch (err) {
    console.error('The benchmark page did not build:', err);
    process.exit(2);
  }
  const models = option('--models');
  const speech = option('--speech');
  // What a browser keeps belongs to an address, port included: a kept profile needs the same one every run.
  const server = await serve({ models, speech, isolated: flag('--isolated'), port: option('--profile') ? Number(option('--port') ?? 47817) : 0 });
  const origin = `http://127.0.0.1:${server.address().port}`;
  // A profile kept between runs would keep the downloaded model too: `--profile <dir>` does that.
  const profile = option('--profile');
  const userDataDir = profile ? resolve(profile) : mkdtempSync(join(tmpdir(), 'vr-lobby-avatar-bench-'));
  let proc = null;
  let cdp = null;
  const results = { when: new Date().toISOString(), chromePath, software: flag('--software'), isolated: flag('--isolated'), models: models ? 'local' : 'published', speech: speech ? 'given' : 'made up' };
  try {
    const launched = await launch(chromePath, userDataDir, flag('--software'));
    proc = launched.proc;
    cdp = new CdpClient(await getPageTargetWsUrl(launched.port));
    await cdp.ready;
    const problems = [];
    cdp.on('Runtime.exceptionThrown', (p) => problems.push(p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text ?? 'exception'));
    cdp.on('Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error' || p.type === 'warning') problems.push(p.args?.map((a) => a.value ?? a.description).join(' '));
    });
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.navigate', { url: `${origin}/bench/avatar.html` });
    await waitFor(() => cdp.eval(`typeof window.__avatarBench === 'object'`), 'the benchmark page');
    // A part that does not come back (a backend that hangs) fails after five minutes instead of holding up the rest.
    const call = (name, options) => {
      let timer;
      const late = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`${name} did not finish in 5 minutes`)), 300_000)));
      const run = cdp.eval(`window.__avatarBench.${name}(${JSON.stringify(options ?? {})})`, { awaitPromise: true, userGesture: true });
      return Promise.race([run, late]).finally(() => clearTimeout(timer));
    };
    const local = models ? localModels(origin) : null;
    // Each backend with the build made for it, and crosswise: what the other build costs there.
    // `--builds wasm:int8,webgpu:fp32` runs only those.
    const builds = option('--builds')
      ? option('--builds').split(',').map((pair) => pair.split(':'))
      : [['webgpu', 'fp32'], ['wasm', 'int8'], ['webgpu', 'int8'], ['wasm', 'fp32']];
    const speechUrl = speech ? `${origin}/local/speech.wav` : undefined;

    const shot = option('--shot');
    if (shot) {
      // `--shapes jawOpen=0.7,mouthSmileLeft=1`: a still face with these shapes; without it the acted one.
      const shapes = option('--shapes') ? Object.fromEntries(option('--shapes').split(',').filter(Boolean).map((pair) => [pair.split('=')[0], Number(pair.split('=')[1])])) : undefined;
      const look = { head: option('--head') ?? 'realistic', avatars: Number(option('--avatars') ?? 1), seconds: 600, eyePx: 512, shapes, yawDeg: Number(option('--yaw') ?? 0) };
      await cdp.eval(`void (window.__shot = window.__avatarBench.render(${JSON.stringify(look)}))`);
      await new Promise((r) => setTimeout(r, Number(option('--wait') ?? 2500)));
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
      writeFileSync(resolve(shot), Buffer.from(data, 'base64'));
      console.log(`wrote ${resolve(shot)}`);
      // `--eval <expression>`: what the page makes of it, to look into the scene (`__avatarBenchScene`).
      if (option('--eval')) console.log(JSON.stringify(await cdp.eval(option('--eval'), { awaitPromise: true }), null, 1));
      if (problems.length) console.log('page said:', problems);
      return;
    }

    results.environment = await call('environment');
    console.log('Environment:', JSON.stringify(results.environment, null, 2));

    if (wants('inference')) {
      results.inference = [];
      const rows = [];
      for (const [backend, build] of builds) {
        try {
          const r = await call('inference', { backend, ...(local ? { model: local[build] } : { build }) });
          results.inference.push({ backend, build, ...r });
          rows.push([backend, build, r.ready.cached ? 'kept' : 'download', ms(r.ready.fetchMs), ms(r.ready.sessionMs), ms(r.ready.warmupMs), r.ready.threads || '-', ...r.windows.map((w) => `${ms(w.p50)} / ${ms(w.p90)}`)]);
        } catch (err) {
          results.inference.push({ backend, build, error: String(err.message ?? err) });
          rows.push([backend, build, 'FAILED', String(err.message ?? err).slice(0, 90)]);
        }
      }
      table('Model alone (p50 / p90 of 20 runs per window length)', ['backend', 'build', 'files', 'fetch', 'session', 'warm-up', 'threads', '0.5 s', '0.75 s', '1.0 s', '1.5 s', '2.0 s'], rows);
    }

    if (wants('render')) {
      results.render = [];
      const rows = [];
      for (const [head, avatars] of [['bust', 0], ['bust', 1], ['realistic', 1], ['bust', 2], ['realistic', 2]]) {
        const r = await call('render', { head, avatars });
        results.render.push(r);
        rows.push([avatars === 0 ? 'empty stage' : `${avatars} x ${head}`, r.calls, r.triangles, r.textures, r.geometries, r.programs, ms(r.updateMs.p50), ms(r.drawMs.p50), r.gpuMs.n ? `${ms(r.gpuMs.p50)} / ${ms(r.gpuMs.p99)}` : 'n/a', ms(r.frameMs.p50)]);
      }
      table(`Drawing, two eyes of ${results.render[0].eyePx} px with 4x MSAA`, ['scene', 'calls', 'triangles', 'textures', 'geometries', 'programs', 'update (page)', 'draw (page)', 'GPU p50 / p99', 'frame'], rows);
    }

    if (wants('stream')) {
      results.stream = [];
      const rows = [];
      const cases = [{ label: 'v1 only', neural: false }];
      for (const backend of ['webgpu', 'wasm']) {
        for (const hopMs of [67, 100, 200]) cases.push({ label: `${backend}, hop ${hopMs} ms`, neural: true, backend, tuning: { hopMs } });
      }
      cases.push({ label: 'webgpu, hop 100 ms, look-ahead 0', neural: true, backend: 'webgpu', tuning: { hopMs: 100, lookaheadMs: 0 } });
      cases.push({ label: 'webgpu, hop 100 ms, look-ahead 200', neural: true, backend: 'webgpu', tuning: { hopMs: 100, lookaheadMs: 200 } });
      for (const c of cases) {
        try {
          const model = local && c.backend ? { model: local[c.backend === 'webgpu' ? 'fp32' : 'int8'] } : {};
          const r = await call('stream', { neural: c.neural, backend: c.backend, tuning: c.tuning, ...model, speechUrl, seconds: 18 });
          results.stream.push({ label: c.label, ...r });
          rows.push([c.label, r.mode, `${Math.round(r.neuralShare * 100)}%`, ms(r.inferMs.p50), ms(r.inferMs.p90), ms(r.delayMs.p50), `${r.mouthLag.lagMs} ms (r ${r.mouthLag.r})`, `${ms(r.updateMs.p50)} / ${ms(r.updateMs.p99)}`]);
        } catch (err) {
          results.stream.push({ label: c.label, error: String(err.message ?? err) });
          rows.push([c.label, 'FAILED', String(err.message ?? err).slice(0, 90)]);
        }
      }
      table('Whole driver on speech', ['case', 'mode', 'model shown', 'run p50', 'run p90', 'read behind', 'mouth after voice', 'update on page p50 / p99'], rows);
    }

    if (wants('contention')) {
      results.contention = [];
      const rows = [];
      const draw = { head: 'realistic', avatars: 1 };
      for (const c of [
        { label: 'v1 only', neural: false },
        { label: 'neural on webgpu', neural: true, backend: 'webgpu' },
        { label: 'neural on wasm', neural: true, backend: 'wasm' },
      ]) {
        try {
          const model = local && c.backend ? { model: local[c.backend === 'webgpu' ? 'fp32' : 'int8'] } : {};
          const r = await call('stream', { neural: c.neural, backend: c.backend, ...model, speechUrl, seconds: 18, draw });
          results.contention.push({ label: c.label, ...r });
          rows.push([c.label, `${ms(r.frameMs.p50)} / ${ms(r.frameMs.p99)} / ${ms(r.frameMs.max)}`, r.gpuMs.n ? `${ms(r.gpuMs.p50)} / ${ms(r.gpuMs.p99)}` : 'n/a', `${ms(r.drawMs.p50)} / ${ms(r.drawMs.p99)}`, ms(r.inferMs.p50), ms(r.delayMs.p50)]);
        } catch (err) {
          results.contention.push({ label: c.label, error: String(err.message ?? err) });
          rows.push([c.label, 'FAILED', String(err.message ?? err).slice(0, 90)]);
        }
      }
      table('Drawing one realistic head while the model runs', ['case', 'frame p50 / p99 / max', 'GPU p50 / p99', 'draw (page) p50 / p99', 'run p50', 'read behind'], rows);
    }

    results.after = await call('environment');
    results.problems = problems;
    if (problems.length) console.log('\nThe page said:', problems.slice(0, 12));
    const json = option('--json');
    if (json) {
      writeFileSync(resolve(json), `${JSON.stringify(results, null, 2)}\n`);
      console.log(`\nwrote ${resolve(json)}`);
    }
  } finally {
    cdp?.close();
    if (proc && !proc.killed) proc.kill('SIGKILL');
    server.close();
    if (!profile) {
      try {
        rmSync(userDataDir, { recursive: true, force: true });
      } catch {
        // Best-effort temp dir cleanup.
      }
    }
  }
}

await main();
