#!/usr/bin/env node
/**
 * Checks speech from end to end in a real Chromium: the page's recorder (src/audio/clipRecorder.ts)
 * with a recording as its microphone, the listen client (src/audio/listenStream.ts), and a running
 * Rust bridge with its speech server.
 *
 *   TOKEN=<pairing token> node scripts/check-listen.mjs speech.wav [ws://127.0.0.1:47810/v1/listen]
 *
 * The WAV is 16-bit mono PCM. It needs Playwright and its Chromium, which are not dependencies of
 * this package: set PLAYWRIGHT to the path of an installed `playwright` package if it is not found.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { createServer as createViteServer } from 'vite';

/** A dev server's port, which the bridge lets in without being told. */
const PORT = Number(process.env.PORT ?? 5173);

const [file, url = 'ws://127.0.0.1:47810/v1/listen'] = process.argv.slice(2);
const token = process.env.TOKEN;
if (!file || !token) {
  console.error('usage: TOKEN=<pairing token> node scripts/check-listen.mjs speech.wav [url]');
  process.exit(2);
}
const wav = readFileSync(file);
const seconds = (wav.length - 44) / (wav.readUInt32LE(28) || 32_000);

const require = createRequire(import.meta.url);
let playwright;
try {
  playwright = require(process.env.PLAYWRIGHT ?? 'playwright');
} catch {
  console.error('Playwright was not found. Set PLAYWRIGHT to the path of an installed "playwright" package.');
  process.exit(2);
}

const vite = await createViteServer({ server: { port: PORT, strictPort: true }, logLevel: 'error' });
await vite.listen();
let browser;
try {
  browser = await playwright.chromium.launch({
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${resolve(file)}%noloop`,
      '--autoplay-policy=no-user-gesture-required',
    ],
  });
  const context = await browser.newContext({ permissions: ['microphone'] });
  const page = await context.newPage();
  page.on('console', (message) => console.log(message.text()));
  await page.goto(`http://localhost:${PORT}/`);
  const text = await page.evaluate(
    async ({ url, token, seconds }) => {
      const { recordClip } = await import('/src/audio/clipRecorder.ts');
      const { ListenStream } = await import('/src/audio/listenStream.ts');
      const media = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
      const started = performance.now();
      const at = () => `${((performance.now() - started) / 1000).toFixed(2)}s`;
      let partials = 0;
      const stream = new ListenStream({
        url,
        token,
        onText: (text) => {
          partials++;
          console.log(`${at()} … ${text}`);
        },
      });
      const clip = await recordClip(media.getAudioTracks()[0], new AudioContext(), {
        onSamples: (samples) => stream.push(samples),
        maxSeconds: Infinity,
      });
      await new Promise((done) => setTimeout(done, (seconds + 0.5) * 1000));
      await clip.stop();
      const ended = performance.now();
      const text = await stream.finish();
      console.log(`${partials} texts; the final one ${((performance.now() - ended) / 1000).toFixed(2)}s after the recording`);
      return text;
    },
    { url, token, seconds },
  );
  console.log(`final: ${text}`);
  process.exitCode = text ? 0 : 1;
} finally {
  await browser?.close();
  await vite.close();
}
