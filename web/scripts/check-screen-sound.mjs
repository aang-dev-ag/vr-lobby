#!/usr/bin/env node
/**
 * Checks, in a real Chromium, that the sound of a shared screen reaches the friend beside the voice: two of
 * the lobby's own peer connections (src/net/webrtcPeer.ts) in one page, joined directly. The screen's sound
 * is a tone on the left only; the voice is the browser's stand-in microphone.
 *
 *   node scripts/check-screen-sound.mjs [--old <src of the build before, inside web/>]
 *
 * With --old (say `git archive <commit> web/src | tar -x -C .n1`, then `--old .n1/web/src`) it pairs this build
 * with that one in both roles. Needs Playwright and its Chromium, which are not dependencies of this package:
 * set PLAYWRIGHT to the path of an installed `playwright` or `playwright-core` package, and CHROME to a
 * Chromium if that package has none of its own.
 */
import { createRequire } from 'node:module';
import { createServer as createViteServer } from 'vite';

const PORT = Number(process.env.PORT ?? 5391);
const old = process.argv.includes('--old') ? process.argv[process.argv.indexOf('--old') + 1] : undefined;
const require = createRequire(import.meta.url);
let playwright;
try {
  playwright = require(process.env.PLAYWRIGHT ?? 'playwright');
} catch {
  console.error('Playwright was not found. Set PLAYWRIGHT to the path of an installed "playwright" package.');
  process.exit(2);
}

const vite = await createViteServer({ server: { port: PORT, strictPort: true }, logLevel: 'error' });
let browser;
try {
  await vite.listen();
  browser = await playwright.chromium.launch({
    ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chromium' }),
    args: ['--mute-audio', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
  });
  const context = await browser.newContext({ permissions: ['microphone'] });
  const page = await context.newPage();
  page.on('console', (message) => {
    if (message.text().startsWith('ok:')) console.log(message.text());
  });
  page.on('pageerror', (error) => console.error(`page error: ${error.message}`));
  await page.goto(`http://localhost:${PORT}/`);
  await page.evaluate(async (oldSrc) => {
    const current = (await import('/src/net/webrtcPeer.ts')).WebRTCPeer;
    const before = oldSrc ? (await import(`/${oldSrc}/net/webrtcPeer.ts`)).WebRTCPeer : null;
    const { ScreenSoundSend } = await import('/src/audio/screenSoundSend.ts');
    const check = (ok, what) => {
      if (!ok) throw new Error(`failed: ${what}`);
      console.log(`ok: ${what}`);
    };
    const wait = (ms) => new Promise((done) => setTimeout(done, ms));
    const until = async (what, test, ms = 15_000) => {
      for (const end = Date.now() + ms; Date.now() < end; await wait(50)) if (await test()) return;
      throw new Error(`failed: ${what}`);
    };

    const audio = new AudioContext({ sampleRate: 48000 });
    await audio.resume();
    const leftTone = () => {
      const tone = audio.createOscillator();
      const merge = audio.createChannelMerger(2);
      const out = audio.createMediaStreamDestination();
      tone.connect(merge, 0, 0);
      merge.connect(out);
      tone.start();
      return out.stream.getAudioTracks()[0];
    };
    /** Loudness of each channel of a received track. */
    const meter = (track) => {
      const stream = new MediaStream([track]);
      const sink = Object.assign(new Audio(), { muted: true, srcObject: stream });
      void sink.play();
      const split = audio.createChannelSplitter(2);
      audio.createMediaStreamSource(stream).connect(split);
      const sides = [0, 1].map((side) => {
        const analyser = audio.createAnalyser();
        split.connect(analyser, side);
        return analyser;
      });
      return () =>
        sides.map((analyser) => {
          const samples = new Float32Array(analyser.fftSize);
          analyser.getFloatTimeDomainData(samples);
          return Math.sqrt(samples.reduce((sum, v) => sum + v * v, 0) / samples.length);
        });
    };
    const mic = (await navigator.mediaDevices.getUserMedia({ audio: true })).getAudioTracks()[0];
    const picture = document.createElement('canvas');
    picture.getContext('2d').fillRect(0, 0, 10, 10);
    const video = picture.captureStream(10).getVideoTracks()[0];
    const screen = (sound) => ({ id: 'w', track: video, forwarded: true, label: 'PC', width: 300, height: 150, placement: { pos: [0, 1.5, 0], yaw: 0, pitch: 0, size: 2 }, ...(sound ? { sound } : {}) });

    /** Two peers joined directly, each of the build given. */
    const pair = async (Host, Guest) => {
      const heard = { host: { voice: [], screens: [] }, guest: { voice: [], screens: [] } };
      const peers = {};
      const link = (from, to) => ({
        kind: 'local',
        role: from,
        inviteUrl: '',
        start: async () => {},
        close: () => {},
        send: async (msg) => void queueMicrotask(() => void peers[to].handleSignalingMessage(structuredClone(msg))),
      });
      for (const [role, other, peerId, Peer] of [['host', 'guest', 0, Host], ['guest', 'host', 1, Guest]]) {
        peers[role] = new Peer({
          role,
          peerId,
          displayName: role,
          signaling: link(role, other),
          iceServers: [],
          callbacks: {
            onRemoteVoiceTrack: (track) => heard[role].voice.push(track),
            onRemoteScreens: (list) => (heard[role].screens = list),
          },
        });
        peers[role].attachLocalVoiceTrack(mic.clone());
      }
      await peers.guest.onSignalingConnected();
      await peers.host.onSignalingConnected();
      await until('the peers connect', () => peers.host.connectionState === 'connected' && peers.guest.connectionState === 'connected');
      await wait(500);
      return { ...peers, heard, close: () => (peers.host.close(), peers.guest.close()) };
    };
    const audioSections = (peer) => (peer.pc.localDescription.sdp.match(/^m=audio/gm) ?? []).length;
    const soundOf = (heard) => heard.screens[0]?.sound;

    for (const [sharer, viewer] of [['host', 'guest'], ['guest', 'host']]) {
      const link = await pair(current, current);
      await link[sharer].setScreens([screen(leftTone())]);
      await until(`the ${viewer} gets the screen with its sound`, () => soundOf(link.heard[viewer]));
      const sound = soundOf(link.heard[viewer]);
      check(link.heard[viewer].voice.length === 1 && link.heard[viewer].voice[0] !== sound, `${sharer} shares: the voice is still the voice, the screen's sound a track of its own`);
      const read = meter(sound);
      let [left, right] = [0, 0];
      await until('the tone arrives', () => ([left, right] = read())[0] > 0.1);
      check(right < left / 10, `on the left only (${left.toFixed(3)} / ${right.toFixed(3)}): it arrived in stereo`);
      const stats = await link[viewer].getTelemetry();
      check(stats.audioRxPackets > 0, 'the voice is counted');
      await link[sharer].setScreens([screen()]);
      await until('stopping takes the sound away', () => link.heard[viewer].screens.length === 1 && !soundOf(link.heard[viewer]));
      await link[sharer].setScreens([screen(leftTone())]);
      await until('the sound comes back', () => soundOf(link.heard[viewer]));
      check(audioSections(link[sharer]) === 2, 'and again uses the same audio section');
      link.close();
    }

    // What is sent for this PC's screen goes quiet while the lobby is talking.
    {
      let talking = false;
      const send = new ScreenSoundSend(async () => audio, () => {}, () => talking);
      send.set(new Map([['w', leftTone()]]));
      await until('the gated track is made', () => send.track('w'));
      const read = meter(send.track('w'));
      let level = 0;
      await until('it carries the sound', () => (level = read()[0]) > 0.1);
      talking = true;
      await until('it is cut while somebody is heard', () => read()[0] < level / 50);
      talking = false;
      await until('and comes back after', () => read()[0] > level / 2);
      check(true, 'the sound of this PC is cut while the lobby talks, and comes back');
      send.set(new Map());
    }

    if (before) {
      for (const [role, Host, Guest] of [['host', current, before], ['guest', before, current]]) {
        const link = await pair(Host, Guest);
        const other = role === 'host' ? 'guest' : 'host';
        await link[role].setScreens([screen(leftTone())]);
        await until('the older friend sees the screen', () => link.heard[other].screens[0]?.stream);
        await wait(1000);
        check(audioSections(link[role]) === 1 && link.heard[other].voice.length === 1, `this build shares as ${role}: an older friend gets the picture and the voice, no second audio`);
        await link[other].setScreens([screen()]);
        await until('the older build shares too', () => link.heard[role].screens[0]?.stream);
        check(link.heard[role].voice.length === 1, 'and the older build’s screen is seen, its voice still the voice');
        link.close();
      }
    }
    await audio.close();
  }, old);
  console.log('the screen sound check passed');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await browser?.close();
  await vite.close();
}
