#!/usr/bin/env node
/**
 * Checks, in a real Chromium, that the sound of a shared screen reaches the friend in stereo beside the
 * voice: two of the lobby's own peer connections (src/net/webrtcPeer.ts) in one page, joined directly. The
 * screen's sound is a tone on the left and nothing on the right; the voice is the browser's stand-in
 * microphone. What arrives is played through the lobby's screen speakers (src/audio/screenAudio.ts).
 *
 * It then checks the two things an older build depends on: a friend who speaks protocol version 1 is sent
 * no second audio track, and one who says version 2 later is sent it then.
 *
 *   node scripts/check-screen-sound.mjs
 *
 * Needs Playwright and its Chromium, which are not dependencies of this package: set PLAYWRIGHT to the path
 * of an installed `playwright` package if it is not found.
 */
import { createRequire } from 'node:module';
import { createServer as createViteServer } from 'vite';

const PORT = Number(process.env.PORT ?? 5173);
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
    channel: 'chromium',
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
  });
  const context = await browser.newContext({ permissions: ['microphone'] });
  const page = await context.newPage();
  page.on('console', (message) => {
    if (/^(ok|sound|note):/.test(message.text())) console.log(message.text());
  });
  page.on('pageerror', (error) => console.error(`page error: ${error.message}`));
  await page.goto(`http://localhost:${PORT}/`);
  await page.evaluate(async () => {
    const { WebRTCPeer } = await import('/src/net/webrtcPeer.ts');
    const { ScreenSpeakers } = await import('/src/audio/screenAudio.ts');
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
    /** A stereo track: a tone on the left, silence on the right. */
    const leftTone = () => {
      const tone = audio.createOscillator();
      tone.frequency.value = 440;
      const level = audio.createGain();
      level.gain.value = 0.5;
      const merge = audio.createChannelMerger(2);
      const out = audio.createMediaStreamDestination();
      out.channelCount = 2;
      tone.connect(level).connect(merge, 0, 0);
      merge.connect(out);
      tone.start();
      return out.stream.getAudioTracks()[0];
    };
    const mic = (await navigator.mediaDevices.getUserMedia({ audio: true })).getAudioTracks()[0];

    /** Two peers joined directly. `guestVersion` is what the guest's hello says, when it is not ours. */
    const pair = async ({ guestVersion, holdGuestHello = false } = {}) => {
      const heard = { host: { voice: [], screen: [] }, guest: { voice: [], screen: [] } };
      const peers = {};
      const held = [];
      const link = (from, to) => ({
        kind: 'local',
        role: from,
        inviteUrl: '',
        start: async () => {},
        close: () => {},
        send: async (msg) => {
          let sent = structuredClone(msg);
          if (from === 'guest' && sent.type === 'hello') {
            if (guestVersion !== undefined) sent = { ...sent, version: guestVersion };
            if (holdGuestHello) return void held.push(sent);
          }
          queueMicrotask(() => void peers[to].handleSignalingMessage(sent));
        },
      });
      for (const [role, other, peerId] of [['host', 'guest', 0], ['guest', 'host', 1]]) {
        peers[role] = new WebRTCPeer({
          role,
          peerId,
          displayName: role,
          signaling: link(role, other),
          iceServers: [],
          callbacks: {
            onRemoteVoiceTrack: (track) => heard[role].voice.push(track),
            onRemoteScreenAudioTrack: (track) => heard[role].screen.push(track),
          },
        });
      }
      return {
        ...peers,
        heard,
        releaseHello: () => held.splice(0).forEach((msg) => void peers.host.handleSignalingMessage(msg)),
        connect: async () => {
          await peers.guest.onSignalingConnected();
          await peers.host.onSignalingConnected();
          await until('the peers connect', () => peers.host.connectionState === 'connected' && peers.guest.connectionState === 'connected');
        },
        close: () => {
          peers.host.close();
          peers.guest.close();
        },
      };
    };
    const audioSections = (peer) => (peer.pc.localDescription.sdp.match(/^m=audio/gm) ?? []).length;

    // --- Both speak version 2: the host shares, before and after the connection is up. ---
    {
      const link = await pair();
      link.host.attachLocalVoiceTrack(mic);
      link.guest.attachLocalVoiceTrack(mic);
      await link.host.setScreenAudioTrack(leftTone());
      await link.connect();
      check(link.host.version === 2 && link.guest.version === 2, 'two builds of today run at version 2');
      await until('the guest gets the screen sound', () => link.heard.guest.screen.length > 0);
      check(link.heard.guest.voice.length === 1, 'the voice is still one track, and still the voice');
      check(link.heard.host.screen.length === 0, 'the host gets no screen sound: the guest shares none');
      const sound = link.heard.guest.screen.at(-1);
      check(sound !== link.heard.guest.voice[0], 'the screen sound is a track of its own');

      // Played as the lobby plays it, with a meter on each of the two speakers.
      const speakers = new ScreenSpeakers(async () => audio);
      speakers.setLevel(1);
      await speakers.attach(sound);
      // What goes into each speaker, before it is placed in the room.
      const meters = [audio.createAnalyser(), audio.createAnalyser()];
      const split = speakers.playing.nodes[2];
      meters.forEach((meter, channel) => split.connect(meter, channel));
      const loudness = () =>
        meters.map((meter) => {
          const samples = new Float32Array(meter.fftSize);
          meter.getFloatTimeDomainData(samples);
          return Math.sqrt(samples.reduce((sum, v) => sum + v * v, 0) / samples.length);
        });
      let [left, right] = [0, 0];
      for (const end = Date.now() + 8000; Date.now() < end && left < 0.05; await wait(100)) [left, right] = loudness();
      check(left > 0.05, `the tone comes from the left speaker (${left.toFixed(4)})`);
      check(right < left / 10, `and not from the right one (${right.toFixed(4)}): it arrived in stereo`);

      const stats = await link.guest.getTelemetry();
      check(stats.screenAudioRxPackets > 0 && stats.audioRxPackets > 0, `counted apart: ${stats.audioRxPackets} packets of voice, ${stats.screenAudioRxPackets} of screen sound`);
      const out = [...(await link.host.pc.getStats()).values()].filter((s) => s.type === 'outbound-rtp' && s.kind === 'audio');
      console.log(`sound: host sends ${out.map((s) => `mid ${s.mid} ${Math.round(s.targetBitrate / 1000)}k`).join(', ')}`);

      // Stopping makes it go quiet for the friend, and starting again brings it back on the same track.
      await link.host.setScreenAudioTrack(null);
      await until('the guest is told the sound stopped', () => link.heard.guest.screen.at(-1) === null);
      check(true, 'stopping the sound tells the friend');
      await link.host.setScreenAudioTrack(leftTone());
      await until('the sound comes back', () => link.heard.guest.screen.at(-1) !== null);
      check(audioSections(link.host) === 2, 'starting again uses the same audio section');
      // The guest can share too.
      await link.guest.setScreenAudioTrack(leftTone());
      await until('the host gets the guest\'s screen sound', () => link.heard.host.screen.at(-1));
      check(link.heard.host.voice.length === 1, 'the guest\'s screen sound reaches the host beside the voice');
      speakers.dispose();
      link.close();
    }

    // --- The friend speaks version 1: nothing they would misread is sent. ---
    {
      const link = await pair({ guestVersion: 1 });
      link.host.attachLocalVoiceTrack(mic);
      link.guest.attachLocalVoiceTrack(mic);
      await link.host.setScreenAudioTrack(leftTone());
      await link.connect();
      await wait(1000);
      check(link.host.version === 1, 'with a friend of version 1 the connection runs at version 1');
      check(audioSections(link.host) === 1, 'and has one audio section, the voice');
      check(link.heard.guest.screen.length === 0 && link.heard.guest.voice.length === 1, 'so the friend hears the voice and no second track');
      check(!link.host.pc.localDescription.sdp.includes('stereo=1'), 'and the voice is not asked for in stereo');
      link.close();
    }

    // --- The friend's hello comes after the connection is up: the sound is offered then. ---
    {
      const link = await pair({ holdGuestHello: true });
      link.host.attachLocalVoiceTrack(mic);
      await link.host.setScreenAudioTrack(leftTone());
      await link.connect();
      check(audioSections(link.host) === 1, 'until the friend has said their version, only the voice is offered');
      link.releaseHello();
      await until('the sound is offered once the hello came', () => link.heard.guest.screen.at(-1));
      check(link.heard.guest.voice.length === 1, 'the screen sound follows the hello');
      link.close();
    }
    await audio.close();
  });
  console.log('the screen sound check passed');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await browser?.close();
  await vite.close();
}
