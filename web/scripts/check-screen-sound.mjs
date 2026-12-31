#!/usr/bin/env node
/**
 * Checks, in a real Chromium, that the sound of a shared screen reaches the friend beside the voice: two of
 * the lobby's own peer connections (src/net/webrtcPeer.ts) in one page, joined directly. The screen's sound
 * is a tone on the left only; the voice is the browser's stand-in microphone. Then each player gets a PC: a
 * graph whose capture holds a marker tone for what its programs play and everything its lobby plays, which is
 * the friend's screen sound, a marker for the friend's voice and one for a sound of the room. One shares, then
 * both, for 30 s each: no marker may come back to the page that made it, the sharer's sound has no break while
 * nothing else sounds, and taking over or turning sound off and on leaves the picture running. All sound stays
 * inside the browser, which is started muted.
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
            onRemoteScreens: (list) => {
              heard[role].screens = list;
              heard[role].onScreens?.(list);
            },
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

    // For a friend whose page is older, what is sent for this PC's screen goes quiet while the lobby is talking.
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
      check(true, 'for an older friend, the sound of this PC is cut while the lobby talks, and comes back');
      send.set(new Map());
    }

    // Two PCs, each with a lobby that plays on the device its capture holds.
    {
      /** How much of a tone of `hz` a node carries now. */
      const toneMeter = (node) => {
        const analyser = audio.createAnalyser();
        analyser.fftSize = 4096;
        node.connect(analyser);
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
      /** A marker tone that is silent until it is turned on. */
      const marker = (hz, to) => {
        const tone = audio.createOscillator();
        tone.frequency.value = hz;
        const volume = audio.createGain();
        volume.gain.value = 0;
        tone.connect(volume).connect(to);
        tone.start();
        return (on) => (volume.gain.value = on ? 0.3 : 0);
      };
      // What each PC's own programs play, what each player says, and a sound of the room that both lobbies play.
      const HZ = { host: 440, guest: 1320 };
      const VOICE = { host: 700, guest: 2100 };
      const ROOM = 3000;
      const OTHER = { host: 'guest', guest: 'host' };
      /**
       * One player's PC. Its capture holds, 150 ms late, what its programs play and everything its lobby plays:
       * the friend's screen sound (`speaker`), the friend's voice and the room's sounds (`lobby`).
       */
      const pc = (role) => {
        const delay = audio.createDelay(1);
        delay.delayTime.value = 0.15;
        const capture = audio.createMediaStreamDestination();
        delay.connect(capture);
        const speaker = audio.createGain();
        const lobby = audio.createGain();
        speaker.connect(delay);
        lobby.connect(delay);
        // The lobby's audio, playing into this PC's device instead of the page's.
        const context = new Proxy(audio, {
          get: (target, key) => {
            if (key === 'destination') return speaker;
            const value = Reflect.get(target, key);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
        return {
          capture: capture.stream.getAudioTracks()[0],
          context,
          speaker,
          /** What this player hears of screens' sound. */
          hears: toneMeter(speaker),
          plays: marker(HZ[role], delay),
          friendTalks: marker(VOICE[OTHER[role]], lobby),
          roomSounds: marker(ROOM, lobby),
          /** This page knows that the room sounds, or that its own microphone is heard. */
          room: false,
        };
      };
      const memory = () => {
        const store = { at: 0, read: () => store.at, write: (at) => void (store.at = at) };
        return store;
      };
      /** Both sides wired as localScreenControls does; `raw` sends the capture as it is and plays all that comes. */
      const both = async ({ raw = false, sharers = ['host', 'guest'] } = {}) => {
        const link = await pair(current, current);
        // The picture moves, so that frames go on arriving.
        const moving = setInterval(() => picture.getContext('2d').fillRect(Math.random() * 200, Math.random() * 100, 10, 10), 50);
        const sides = {};
        for (const role of ['host', 'guest']) {
          const own = pc(role);
          const ours = sharers.includes(role) ? [['w', own.capture, 'pc']] : [];
          let on = true;
          let friends = new Map();
          const side = (sides[role] = { ...own, role, negotiated: 0 });
          link[role].pc.addEventListener('signalingstatechange', () => side.negotiated++);
          if (raw) {
            side.share = () => void link[role].setScreens([{ ...screen(), sound: own.capture }]);
            const played = new Map();
            side.hear = (list) => {
              for (const s of list) {
                if (!s.sound || played.has(s.sound)) continue;
                const stream = new MediaStream([s.sound]);
                void Object.assign(new Audio(), { muted: true, srcObject: stream }).play();
                played.set(s.sound, audio.createMediaStreamSource(stream).connect(own.speaker));
              }
            };
          } else {
            const set = () => sounds.set(on ? ours : [], friends);
            const sounds = new ScreenSounds({
              context: async () => own.context,
              ready: () => side.share(),
              talking: () => false,
              host: () => role === 'host',
              path: () => link[role].echoPath(),
              store: memory(),
              roomPlaying: () => side.room,
            });
            Object.assign(side, {
              sounds,
              share() {
                sounds.share(['w']);
                void link[role].setScreens([{ ...screen(), ...sounds.toSend('w') }], sounds.claim);
              },
              hear(list) {
                friends = new Map(list.flatMap((s) => (s.sound ? [[s.id, { track: s.sound, clean: s.soundClean }]] : [])));
                set();
                sounds.hear(link[role].friendPcSound);
              },
              /** The player turns their screen's sound on or off. */
              turn(to) {
                on = to;
                set();
                if (to) sounds.take();
                side.share();
              },
              take: () => sounds.take(),
            });
            set();
          }
          link.heard[role].onScreens = (list) => side.hear(list);
          side.share();
        }
        await until('each gets the other’s screen', () => link.heard.host.screens[0]?.stream && link.heard.guest.screens[0]?.stream);
        for (const role of ['host', 'guest']) sides[role].hear(link.heard[role].screens);
        await wait(1000);
        /** Video frames each side has received. */
        const frames = async () => {
          const count = {};
          for (const role of ['host', 'guest']) {
            count[role] = 0;
            (await link[role].pc.getStats()).forEach((r) => {
              if (r.type === 'inbound-rtp' && r.kind === 'video') count[role] += r.framesReceived ?? 0;
            });
          }
          return count;
        };
        return {
          ...sides,
          link,
          frames,
          /**
           * What each hears over a while: the loudest and the quietest of each marker. `during` runs beside it.
           */
          async listen(ms, during = async () => {}) {
            const tones = { own: (role) => HZ[role], friend: (role) => HZ[OTHER[role]], voice: (role) => VOICE[role], room: () => ROOM };
            const seen = {};
            for (const role of ['host', 'guest']) seen[role] = Object.fromEntries(Object.keys(tones).map((k) => [k, { most: 0, least: Infinity }]));
            let done = false;
            const acting = during().finally(() => (done = true));
            for (const end = Date.now() + ms; Date.now() < end || !done; await wait(40)) {
              for (const role of ['host', 'guest']) {
                for (const [name, hz] of Object.entries(tones)) {
                  const level = sides[role].hears(hz(role));
                  const of = seen[role][name];
                  of.most = Math.max(of.most, level);
                  of.least = Math.min(of.least, level);
                }
              }
            }
            await acting;
            return seen;
          },
          close() {
            clearInterval(moving);
            for (const side of Object.values(sides)) side.sounds?.set([], new Map());
            link.close();
          },
        };
      };
      const HEARD = 0.05;
      const NONE = 0.01;
      const shown = (seen) =>
        ['host', 'guest'].map((role) => `${role} hears ${Object.entries(seen[role]).map(([k, v]) => `${k} ${v.most.toFixed(3)}`).join(', ')}`).join('; ');
      /** The players talk in turn and a sound of the room plays, each page knowing of its own voice and of the room. */
      const roomLife = (run, ms) => async () => {
        const acts = [
          async () => {
            // The guest speaks: the host's lobby plays it, and the guest's page knows its microphone is heard.
            run.guest.room = true;
            run.host.friendTalks(true);
            await wait(900);
            run.host.friendTalks(false);
            run.guest.room = false;
          },
          async () => {
            run.host.room = true;
            run.guest.friendTalks(true);
            await wait(900);
            run.guest.friendTalks(false);
            run.host.room = false;
          },
          async () => {
            // Both lobbies play it at about the same time.
            run.host.room = run.guest.room = true;
            run.host.roomSounds(true);
            run.guest.roomSounds(true);
            await wait(700);
            run.host.roomSounds(false);
            run.guest.roomSounds(false);
            run.host.room = run.guest.room = false;
          },
        ];
        for (const end = Date.now() + ms; Date.now() < end; ) {
          for (const act of acts) {
            await act();
            await wait(1600);
          }
        }
      };
      /** Nothing a page made comes back to it: not its PC's sound, not its player's voice, not the room's sounds. */
      const nothingBack = (seen, what) => {
        const back = ['host', 'guest'].flatMap((role) => ['own', 'voice', 'room'].map((k) => seen[role][k].most));
        check(Math.max(...back) < NONE, `${what}: nothing comes back to the page that made it (${shown(seen)})`);
      };

      let run = await both({ raw: true });
      run.host.plays(true);
      run.guest.plays(true);
      await wait(2500);
      let seen = await run.listen(2000);
      check(seen.host.own.most > HEARD && seen.guest.own.most > HEARD, `with nothing done about it, each gets their own sound back (${shown(seen)})`);
      run.close();

      // One shares their PC's sound, for 30 s, with voices and room sounds in between.
      run = await both({ sharers: ['host'] });
      run.host.plays(true);
      await wait(1500);
      seen = await run.listen(8000);
      check(seen.guest.friend.least > HEARD, `one shares: the friend hears their PC without a break while nothing else sounds (never below ${seen.guest.friend.least.toFixed(3)})`);
      seen = await run.listen(30_000, roomLife(run, 30_000));
      nothingBack(seen, 'one shares, 30 s of talk and room sounds');
      check(seen.guest.friend.most > HEARD && seen.guest.friend.least < NONE, 'and the PC is heard between them, silent while the room sounds');
      check(seen.host.friend.most < NONE, 'the sharer plays nothing of screens');

      // The other turns theirs on too, and off, and on: the picture goes on and nothing is negotiated.
      run.close();
      run = await both();
      run.host.plays(true);
      run.guest.plays(true);
      await wait(1500);
      seen = await run.listen(3000);
      check(seen.guest.friend.most > HEARD && seen.host.friend.most < NONE, `both have sound on from the start: the host’s PC is the one heard (${shown(seen)})`);
      check(run.host.sounds.pcSound.line.startsWith('Your PC’s sound is live') && run.guest.sounds.pcSound.take, 'and each menu says so, the guest’s with how to take it');
      const before = await run.frames();
      const negotiated = { host: run.host.negotiated, guest: run.guest.negotiated };
      let worstGap = 0;
      const watching = (async () => {
        let last = await run.frames();
        let at = { host: Date.now(), guest: Date.now() };
        for (const end = Date.now() + 14_000; Date.now() < end; await wait(100)) {
          const now = await run.frames();
          for (const role of ['host', 'guest']) {
            if (now[role] > last[role]) at[role] = Date.now();
            worstGap = Math.max(worstGap, Date.now() - at[role]);
          }
          last = now;
        }
      })();
      run.guest.take();
      await wait(1500);
      seen = await run.listen(2000);
      check(seen.host.friend.most > HEARD && seen.guest.friend.most < NONE, `the guest takes it: now the guest’s PC is heard, and only that (${shown(seen)})`);
      nothingBack(seen, 'after the take-over');
      run.host.take();
      await wait(1500);
      seen = await run.listen(2000);
      check(seen.guest.friend.most > HEARD && seen.host.friend.most < NONE, 'the host takes it back');
      run.host.turn(false);
      await wait(1500);
      seen = await run.listen(2000);
      check(seen.host.friend.most > HEARD && seen.guest.friend.most < NONE, 'the host turns sound off: the guest’s, which waited, is heard without a press');
      run.host.turn(true);
      await wait(1500);
      seen = await run.listen(2000);
      check(seen.guest.friend.most > HEARD && seen.host.friend.most < NONE, 'and on again: the host’s is heard, having chosen last');
      await watching;
      const after = await run.frames();
      check(after.host > before.host + 50 && after.guest > before.guest + 50 && worstGap < 1000, `through two take-overs and off and on, the picture went on (longest wait for a frame ${worstGap} ms)`);
      check(run.host.negotiated === negotiated.host && run.guest.negotiated === negotiated.guest, 'and nothing was negotiated');
      check(audioSections(run.link.host) === 3 && audioSections(run.link.guest) === 3, 'the connection has the voice and one sound section each way, no more');

      // Both on, 30 s, with voices and room sounds.
      seen = await run.listen(30_000, roomLife(run, 30_000));
      nothingBack(seen, 'both have sound on, 30 s of talk and room sounds');
      check(seen.guest.friend.most > HEARD && seen.host.friend.most < NONE, 'and one PC was heard throughout');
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
          // A build that takes screen sound, and says nothing of whose PC is heard.
          await link[other].setScreens([screen(leftTone())]);
          await until('the older build’s sound arrives', () => soundOf(link.heard[role]));
          check(link[role].friendPcSound === null && link.heard[role].voice.length === 1, 'both carry screen sound, the older one saying nothing of whose PC is heard');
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
