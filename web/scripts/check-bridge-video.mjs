#!/usr/bin/env node
/**
 * Checks that a real Chromium decodes the video the Rust bridge forwards: over WebRTC from a
 * loopback address, and over `/v2/video/ws` with WebCodecs. The pictures are H.264 that ffmpeg
 * encodes here, several slices to a picture, sent by the bridge's stand-in for the Moonlight
 * sidecar (`moonlight_mock_sidecar`). With them over WebRTC comes sound as a Sunshine host sends
 * it, stereo Opus in packets of 5 ms: a tone on the left and nothing on the right, which is heard
 * as that only if the browser plays both channels.
 *
 *   node scripts/check-bridge-video.mjs
 *
 * Needs ffmpeg with libx264 and libopus, and Playwright as `check-bridge-page.mjs` does. The page is given the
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

/** The packets of an Ogg file, without the two that head an Opus stream. */
function oggPackets(file) {
  const packets = [];
  let parts = [];
  for (let at = 0; at + 27 <= file.length && file.toString('latin1', at, at + 4) === 'OggS'; ) {
    const segments = file[at + 26];
    let body = at + 27 + segments;
    for (let n = 0; n < segments; n++) {
      const length = file[at + 27 + n];
      parts.push(file.subarray(body, body + length));
      body += length;
      // A segment shorter than 255 bytes ends its packet.
      if (length < 255) {
        packets.push(Buffer.concat(parts));
        parts = [];
      }
    }
    at = body;
  }
  return packets.slice(2);
}

const ogg = join(dir, 'sound.ogg');
execFileSync('ffmpeg', [
  '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=2',
  '-af', 'pan=stereo|c0=c0|c1=0*c0', '-c:a', 'libopus', '-application', 'audio', '-b:a', '128k',
  '-frame_duration', '5', '-f', 'ogg', ogg,
]);
const sound = join(dir, 'sound.opus-packets');
const packets = oggPackets(readFileSync(ogg));
if (packets.length < 300) throw new Error(`ffmpeg made ${packets.length} packets of sound`);
writeFileSync(
  sound,
  Buffer.concat(
    packets.map((packet) => {
      const framed = Buffer.alloc(2 + packet.length);
      framed.writeUInt16BE(packet.length);
      packet.copy(framed, 2);
      return framed;
    }),
  ),
);
writeFileSync(
  join(dir, 'config.toml'),
  'schema_version = 1\n[[video.sources]]\nid = "screen"\nhost = "mock.local"\nfps = 60\n',
);
const bridge = spawn(bin('vr-lobby-bridge'), ['--config-dir', dir, 'serve', '--bind', '127.0.0.1:0'], {
  stdio: ['ignore', 'ignore', 'pipe'],
  env: { ...process.env, VR_LOBBY_BRIDGE_SIDECAR: bin('moonlight_mock_sidecar'), VR_LOBBY_MOCK_H264: stream, VR_LOBBY_MOCK_OPUS: sound },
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
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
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
      check(sources.sources[0].audio === true, 'and is said to have sound');

      // A page that does not ask for the sound is offered the picture alone, as before.
      send({ type: 'video.start', source_id: 'screen' });
      const plain = await next('offer', (f) => f.type === 'video.offer');
      check(!plain.sdp.includes('m=audio'), 'without asking, the offer has no sound');
      send({ type: 'video.stop', source_id: 'screen' });
      await next('idle', (f) => f.type === 'video.state' && f.state === 'idle');

      const started = performance.now();
      send({ type: 'video.start', source_id: 'screen', audio: true });
      const offer = await next('offer', (f) => f.type === 'video.offer');
      check(offer.sdp.includes('m=audio') && offer.sdp.includes('stereo=1'), 'the offer has stereo sound');
      const peer = new RTCPeerConnection();
      const audio = new AudioContext({ sampleRate: 48000 });
      const meters = [audio.createAnalyser(), audio.createAnalyser()];
      // Chromium gives a remote track's sound to an AudioContext only while an element plays it too.
      const sink = document.createElement('audio');
      sink.muted = true;
      sink.autoplay = true;
      document.body.append(sink);
      const video = document.createElement('video');
      video.muted = true;
      video.autoplay = true;
      document.body.append(video);
      peer.ontrack = (event) => {
        event.receiver.playoutDelayHint = 0;
        const stream = new MediaStream([event.track]);
        if (event.track.kind === 'video') {
          video.srcObject = stream;
          return;
        }
        sink.srcObject = stream;
        const split = audio.createChannelSplitter(2);
        audio.createMediaStreamSource(stream).connect(split);
        meters.forEach((meter, channel) => split.connect(meter, channel));
      };
      await peer.setRemoteDescription({ type: 'offer', sdp: offer.sdp });
      // As the lobby answers: Chromium plays Opus as mono unless its own description says stereo.
      const { stereoOpus } = await import('/src/audio/stereoSdp.ts');
      const answer = await peer.createAnswer();
      await peer.setLocalDescription({ type: 'answer', sdp: stereoOpus(answer.sdp) });
      send({ type: 'video.answer', source_id: 'screen', sdp: peer.localDescription.sdp });
      console.log(`the answer's Opus: ${/a=fmtp:\d+ .*useinbandfec.*/.exec(peer.localDescription.sdp)?.[0]}`);
      const inboundOf = async (kind) =>
        [...(await peer.getStats()).values()].find((s) => s.type === 'inbound-rtp' && s.kind === kind);
      const stats = () => inboundOf('video');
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

      await audio.resume();
      const heard = await inboundOf('audio');
      check(heard?.packetsReceived > 400, `${heard?.packetsReceived} packets of sound in 3 s, ${heard?.packetsLost} lost`);
      const loudness = () =>
        meters.map((meter) => {
          const samples = new Float32Array(meter.fftSize);
          meter.getFloatTimeDomainData(samples);
          return Math.sqrt(samples.reduce((sum, v) => sum + v * v, 0) / samples.length);
        });
      let [left, right] = [0, 0];
      for (const until = Date.now() + 5000; Date.now() < until && left < 0.01; await wait(100)) [left, right] = loudness();
      check(left > 0.01, `the tone is heard on the left (${left.toFixed(4)})`);
      check(right < left / 10, `and not on the right (${right.toFixed(4)}): both channels are played`);
      const jitter = await inboundOf('audio');
      console.log(
        `sound: ${jitter.concealedSamples ?? 0} of ${jitter.totalSamplesReceived ?? 0} samples made up, ` +
          `${(((jitter.jitterBufferDelay ?? 0) / (jitter.jitterBufferEmittedCount || 1)) * 1000).toFixed(0)} ms in the buffer`,
      );
      console.log(`decode ${((inbound.totalDecodeTime / inbound.framesDecoded) * 1000).toFixed(1)} ms a picture, ${inbound.decoderImplementation ?? 'decoder not named'}`);
      send({ type: 'video.stop', source_id: 'screen' });
      await next('idle', (f) => f.type === 'video.state' && f.state === 'idle');
      check(true, 'stop ends it');
      peer.close();
      await audio.close();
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
