#!/usr/bin/env node
/**
 * Checks, in a real Chromium, that the sound of a shared screen reaches the friend beside the voice: two of
 * the lobby's own peer connections (src/net/webrtcPeer.ts) in one page, joined directly. The screen's sound
 * is a tone on the left only; the voice is the browser's stand-in microphone. Then both share the sound of
 * their own PC at once, each PC played here by a graph that captures the desktop's tone and, unless the lobby is
 * kept apart, whatever the lobby plays; no tone may come back to where it was made.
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
    const { ScreenSounds } = await import('/src/audio/screenSounds.ts');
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
      const hearing = () => ({ talking, friendPeak: 0, friendClean: undefined, host: false });
      const send = new ScreenSoundSend(async () => audio, () => {}, hearing);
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

    // Both share the sound of their own PC at once.
    {
      /** How much of a tone of `hz` a track carries. */
      const toneMeter = (track) => {
        const stream = new MediaStream([track]);
        void Object.assign(new Audio(), { muted: true, srcObject: stream }).play();
        const analyser = audio.createAnalyser();
        analyser.fftSize = 4096;
        audio.createMediaStreamSource(stream).connect(analyser);
        const samples = new Float32Array(analyser.fftSize);
        return (hz) => {
          analyser.getFloatTimeDomainData(samples);
          let [re, im] = [0, 0];
          samples.forEach((v, i) => {
            const at = (2 * Math.PI * hz * i) / audio.sampleRate;
            re += v * Math.cos(at);
            im += v * Math.sin(at);
          });
          return (2 * Math.hypot(re, im)) / samples.length;
        };
      };
      const HZ = { host: 440, guest: 1320 };
      /** One player's PC and lobby. `apart`: the lobby is on a device the PC's capture does not hold. */
      const pc = (role, apart) => {
        const desktop = audio.createOscillator();
        desktop.frequency.value = HZ[role];
        const volume = audio.createGain();
        volume.gain.value = 0;
        const delay = audio.createDelay(1);
        delay.delayTime.value = 0.15;
        const capture = audio.createMediaStreamDestination();
        const speaker = audio.createGain();
        desktop.connect(volume).connect(delay).connect(capture);
        if (!apart) speaker.connect(delay);
        desktop.start();
        // The lobby's audio, playing into this PC's device instead of the page's.
        const context = new Proxy(audio, {
          get: (target, key) => {
            if (key === 'destination') return speaker;
            const value = Reflect.get(target, key);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
        return { capture: capture.stream.getAudioTracks()[0], context, plays: (on) => (volume.gain.value = on ? 0.3 : 0) };
      };
      /** Both sides wired as localScreenControls does; `gate: false` sends the capture as it is. */
      const both = async ({ hostApart = false, guestApart = false, gate = true } = {}) => {
        const link = await pair(current, current);
        const sides = {};
        for (const [role, apart] of [['host', hostApart], ['guest', guestApart]]) {
          const own = pc(role, apart);
          let friends = new Map();
          const set = () => sounds.set([['w', own.capture, apart ? 'here' : 'pc']], friends);
          const share = () => void link[role].setScreens([{ ...screen(), ...(gate ? sounds.toSend('w') : { sound: own.capture }) }]);
          const sounds = new ScreenSounds(async () => own.context, share, () => false, () => role === 'host');
          sides[role] = { ...own, set, share, sounds, read: null, hear: (list) => {
            friends = new Map(list.flatMap((s) => (s.sound ? [[s.id, { track: s.sound, clean: s.soundClean }]] : [])));
            set();
          } };
          sides[role].set();
          sides[role].share();
        }
        await until('both get the other’s screen sound', () => soundOf(link.heard.host) && soundOf(link.heard.guest));
        for (const role of ['host', 'guest']) {
          sides[role].hear(link.heard[role].screens);
          sides[role].read = toneMeter(soundOf(link.heard[role]));
        }
        await wait(500);
        return {
          ...sides,
          /** The loudest each tone gets in what each receives, over a while. */
          async listen(ms = 2000) {
            const most = { host: { own: 0, friend: 0 }, guest: { own: 0, friend: 0 } };
            for (const end = Date.now() + ms; Date.now() < end; await wait(50)) {
              for (const [role, other] of [['host', 'guest'], ['guest', 'host']]) {
                most[role].own = Math.max(most[role].own, sides[role].read(HZ[role]));
                most[role].friend = Math.max(most[role].friend, sides[role].read(HZ[other]));
              }
            }
            return most;
          },
          close() {
            for (const side of Object.values(sides)) side.sounds.set([], new Map());
            link.close();
          },
        };
      };
      const HEARD = 0.05;
      const NONE = 0.01;
      const shown = (most) => `host gets ${most.host.friend.toFixed(3)} of the guest’s and ${most.host.own.toFixed(3)} of its own, guest ${most.guest.friend.toFixed(3)} and ${most.guest.own.toFixed(3)}`;

      let run = await both({ gate: false });
      run.host.plays(true);
      run.guest.plays(true);
      await wait(2500);
      let most = await run.listen();
      check(most.host.own > HEARD && most.guest.own > HEARD, `with nothing done about it, each gets their own sound back (${shown(most)})`);
      run.close();

      run = await both();
      run.host.plays(true);
      run.guest.plays(true);
      await wait(2500);
      most = await run.listen(3000);
      check(most.host.own < NONE && most.guest.own < NONE, `both sharing on one device: neither gets their own back (${shown(most)})`);
      check(most.guest.friend > HEARD && most.host.friend < NONE, 'and one side is heard at a time: both sounded at once, so the host’s');
      run.host.plays(false);
      await wait(3000);
      most = await run.listen();
      check(most.host.friend > HEARD && most.host.own < NONE && most.guest.own < NONE, `the guest’s is heard once the host’s is quiet (${shown(most)})`);
      run.host.plays(true);
      await wait(1000);
      most = await run.listen();
      check(most.host.friend > HEARD && most.guest.friend < NONE && most.guest.own < NONE, `and keeps the floor when the host’s starts again (${shown(most)})`);
      run.close();

      run = await both({ hostApart: true, guestApart: true });
      run.host.plays(true);
      run.guest.plays(true);
      await wait(1500);
      most = await run.listen();
      check(most.host.friend > HEARD && most.guest.friend > HEARD && most.host.own < NONE && most.guest.own < NONE, `both lobbies apart from the capture: both heard, nothing comes back (${shown(most)})`);
      run.close();

      run = await both({ hostApart: true });
      run.host.plays(true);
      run.guest.plays(true);
      await wait(2500);
      most = await run.listen();
      check(most.guest.friend > HEARD && most.host.own < NONE && most.guest.own < NONE, `one apart, one not: the one apart is heard, nothing comes back (${shown(most)})`);
      run.host.plays(false);
      await wait(3000);
      most = await run.listen();
      check(most.host.friend > HEARD && most.host.own < NONE, `and the other once it is quiet (${shown(most)})`);
      run.close();
    }

    if (before) {
      for (const [role, Host, Guest] of [['host', current, before], ['guest', before, current]]) {
        const link = await pair(Host, Guest);
        const other = role === 'host' ? 'guest' : 'host';
        await link[role].setScreens([{ ...screen(leftTone()), soundClean: false }]);
        await until('the older friend sees the screen', () => link.heard[other].screens[0]?.stream);
        await wait(1000);
        check(link.heard[other].voice.length === 1, `this build shares as ${role}: an older friend gets the picture and the voice`);
        if (soundOf(link.heard[other])) {
          // A build that takes screen sound: it ignores `sound_clean` and says none.
          await link[other].setScreens([screen(leftTone())]);
          await until('the older build’s sound arrives', () => soundOf(link.heard[role]));
          check(link.heard[role].screens[0].soundClean === undefined && link.heard[role].voice.length === 1, 'both carry screen sound, the older one saying nothing of what it holds');
        } else {
          check(audioSections(link[role]) === 1, 'and no second audio');
          await link[other].setScreens([screen()]);
          await until('the older build shares too', () => link.heard[role].screens[0]?.stream);
          check(link.heard[role].voice.length === 1, 'and the older build’s screen is seen, its voice still the voice');
        }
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
