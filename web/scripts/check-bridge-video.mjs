#!/usr/bin/env node
/**
 * Checks that a real Chromium decodes the video the Rust bridge forwards: over WebRTC from a
 * loopback address, and over `/v2/video/ws` with WebCodecs. The pictures are H.264 that ffmpeg
 * encodes here, several slices to a picture, sent by the bridge's stand-in for the Moonlight
 * sidecar (`moonlight_mock_sidecar`).
 *
 *   node scripts/check-bridge-video.mjs
 *
 * Needs ffmpeg with libx264, and Playwright as `check-bridge-page.mjs` does. The page is given the
 * microphone first, as the lobby has it: the browser then chooses its WebRTC addresses differently.
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';

const PORT = Number(process.env.PORT ?? 5173);
const workspace = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bridge');
const exe = process.platform === 'win32' ? '.exe' : '';

const require = createRequire(import.meta.url);
let playwright;
try {
  playwright = require(process.env.PLAYWRIGHT ?? 'playwright');
} catch {
  console.error('Playwright was not found. Set PLAYWRIGHT to the path of an installed "playwright" package.');
  process.exit(2);
}

execFileSync('cargo', ['build', '-q', '-p', 'vr-lobby-bridge', '--features', 'mock-agent', '--bins'], {
  cwd: workspace,
  stdio: 'inherit',
});
const bin = (name) => join(process.env.CARGO_TARGET_DIR ?? join(workspace, 'target'), 'debug', `${name}${exe}`);

const dir = mkdtempSync(join(tmpdir(), 'bridge-video-'));
const stream = join(dir, 'screen.h264');
execFileSync('ffmpeg', [
  '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=60', '-t', '2',
  '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-profile:v', 'high', '-tune', 'zerolatency',
  '-x264-params', 'keyint=60:slices=4', '-f', 'h264', stream,
]);
writeFileSync(
  join(dir, 'config.toml'),
  'schema_version = 1\n[[video.sources]]\nid = "screen"\nhost = "mock.local"\nfps = 60\n',
);
const bridge = spawn(bin('vr-lobby-bridge'), ['--config-dir', dir, 'serve', '--bind', '127.0.0.1:0'], {
  stdio: ['ignore', 'ignore', 'pipe'],
  env: { ...process.env, VR_LOBBY_BRIDGE_SIDECAR: bin('moonlight_mock_sidecar'), VR_LOBBY_MOCK_H264: stream },
});
let log = '';
const port = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`the bridge did not start:\n${log}`)), 20_000);
  bridge.stderr.on('data', (chunk) => {
    log += chunk;
    const found = /http:\/\/127\.0\.0\.1:(\d+)\/mcp/.exec(log);
    if (found) {
      clearTimeout(timer);
      resolve(Number(found[1]));
    }
  });
  bridge.on('exit', (code) => reject(new Error(`the bridge ended with ${code}:\n${log}`)));
});
const token = readFileSync(join(dir, 'token'), 'utf8').trim();

const vite = await createViteServer({ server: { port: PORT, strictPort: true }, logLevel: 'error' });
let browser;
try {
  await vite.listen();
  browser = await playwright.chromium.launch({
    channel: 'chromium',
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  });
  const context = await browser.newContext({ permissions: ['microphone'] });
  const page = await context.newPage();
  page.on('console', (message) => console.log(message.text()));
  await page.goto(`http://localhost:${PORT}/`);
  await page.evaluate(
    async ({ base, token }) => {
      const check = (ok, what) => {
        if (!ok) throw new Error(`failed: ${what}`);
        console.log(`ok: ${what}`);
      };
      const wait = (ms) => new Promise((done) => setTimeout(done, ms));
      await navigator.mediaDevices.getUserMedia({ audio: true });

      // --- WebRTC ---
      const socket = new WebSocket(`${base}/v2/page`, ['token', token]);
      const frames = [];
      socket.onmessage = (event) => {
        const frame = JSON.parse(event.data);
        if (frame.type === 'sys.op') {
          socket.send(JSON.stringify({ type: 'sys.result', id: frame.id, ok: true, result: {} }));
          return;
        }
        frames.push(frame);
      };
      const next = async (what, wanted) => {
        const until = Date.now() + 15_000;
        for (;;) {
          const at = frames.findIndex(wanted);
          if (at >= 0) return frames.splice(0, at + 1).at(-1);
          if (Date.now() > until) throw new Error(`no ${what}`);
          await wait(20);
        }
      };
      const send = (frame) => socket.send(JSON.stringify(frame));
      await new Promise((done, fail) => {
        socket.onopen = done;
        socket.onerror = () => fail(new Error('the socket did not open'));
      });
      send({ type: 'sys.hello', protocol_version: 2, client_kind: 'web' });
      const welcome = await next('welcome', (f) => f.type === 'sys.welcome');
      check(welcome.capabilities.includes('video_webrtc'), 'the welcome names video');
      const sources = await next('sources', (f) => f.type === 'video.sources');
      check(sources.sources[0].id === 'screen', 'the source is listed');

      const started = performance.now();
      send({ type: 'video.start', source_id: 'screen' });
      const offer = await next('offer', (f) => f.type === 'video.offer');
      const peer = new RTCPeerConnection();
      const video = document.createElement('video');
      video.muted = true;
      video.autoplay = true;
      document.body.append(video);
      peer.ontrack = (event) => {
        event.receiver.playoutDelayHint = 0;
        video.srcObject = new MediaStream([event.track]);
      };
      await peer.setRemoteDescription({ type: 'offer', sdp: offer.sdp });
      await peer.setLocalDescription(await peer.createAnswer());
      send({ type: 'video.answer', source_id: 'screen', sdp: peer.localDescription.sdp });
      const stats = async () => [...(await peer.getStats()).values()].find((s) => s.type === 'inbound-rtp');
      let inbound;
      for (const until = Date.now() + 15_000; Date.now() < until; await wait(100)) {
        inbound = await stats();
        if (inbound?.framesDecoded > 0) break;
      }
      check(inbound?.framesDecoded > 0, `the first picture is decoded after ${Math.round(performance.now() - started)} ms (ICE ${peer.iceConnectionState})`);
      const before = inbound.framesDecoded;
      await wait(3000);
      inbound = await stats();
      const decoded = inbound.framesDecoded - before;
      check(decoded > 150, `${decoded} pictures in 3 s at 60 per second`);
      check((inbound.framesDropped ?? 0) <= 3, `${inbound.framesDropped ?? 0} dropped`);
      check(video.videoWidth === 1920 && video.videoHeight === 1080, `the video is ${video.videoWidth}×${video.videoHeight}`);
      console.log(`decode ${((inbound.totalDecodeTime / inbound.framesDecoded) * 1000).toFixed(1)} ms a picture, ${inbound.decoderImplementation ?? 'decoder not named'}`);
      send({ type: 'video.stop', source_id: 'screen' });
      await next('idle', (f) => f.type === 'video.state' && f.state === 'idle');
      check(true, 'stop ends it');
      peer.close();
      socket.close();

      // --- WebCodecs ---
      const pictures = new WebSocket(`${base}/v2/video/ws?source=screen`, ['token', token]);
      pictures.binaryType = 'arraybuffer';
      let shown = 0;
      let failure = null;
      let width = 0;
      const decoder = new VideoDecoder({
        output: (frame) => {
          width = frame.displayWidth;
          shown += 1;
          frame.close();
        },
        error: (error) => {
          failure = error.message;
        },
      });
      let configured = false;
      pictures.onmessage = (event) => {
        if (typeof event.data === 'string') {
          const config = JSON.parse(event.data);
          if (config.type === 'config') {
            decoder.configure({ codec: config.codec, optimizeForLatency: true });
            configured = true;
          }
          return;
        }
        const head = new DataView(event.data, 0, 9);
        if (!configured) return;
        decoder.decode(
          new EncodedVideoChunk({
            type: head.getUint8(8) ? 'key' : 'delta',
            timestamp: Number(head.getBigUint64(0)),
            data: event.data.slice(9),
          }),
        );
      };
      for (const until = Date.now() + 15_000; Date.now() < until && shown < 120 && !failure; ) await wait(50);
      check(!failure && shown >= 120, `WebCodecs decodes ${shown} pictures of width ${width}${failure ? ` (${failure})` : ''}`);
      pictures.close();
    },
    { base: `ws://127.0.0.1:${port}`, token },
  );
  console.log('the video check passed');
} catch (error) {
  console.error(error.message);
  console.error(log);
  process.exitCode = 1;
} finally {
  await browser?.close();
  await vite.close();
  bridge.kill();
  await new Promise((done) => (bridge.exitCode === null ? bridge.once('exit', done) : done()));
  rmSync(dir, { recursive: true, force: true });
}
