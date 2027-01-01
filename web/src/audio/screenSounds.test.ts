import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { playEarcon } from './earcon.ts';
import { CUT_MAX_MS, DUCK_DOWN_S, DUCK_GAIN, DUCK_UP_S, echoTailMs, LOOK_MS, QUIET_MS, TAIL_MS, type AtStore } from './pcSound.ts';
import { AUDIBLE, ScreenSounds, type ForwardedSound, type FriendSound } from './screenSounds.ts';
import { roomPlaying, roomPlaysWhile } from '../ui/roomPlaying.ts';
import type { PcSoundClaim } from '../protocol/controlMessages.ts';

/** A track by name, and how loud it is taken to be where it is measured. */
const track = (name: string): MediaStreamTrack => ({ name, readyState: 'live' }) as unknown as MediaStreamTrack;

function setup(host = false) {
  /** How loud each track is, by name. */
  const loud = new Map<string, number>();
  /** Every fade of a gain that silences, in order: [to, how fast]. */
  const fades: Array<[number, number]> = [];
  const param = (fadeTo?: (to: number, tau: number) => void) => ({
    value: 1,
    cancelScheduledValues: () => {},
    setTargetAtTime: (to: number, _at: number, tau: number) => {
      fadeTo?.(to, tau);
    },
  });
  const node = () => ({ connect: () => {}, disconnect: () => {}, context: { currentTime: 0 }, channelCount: 2, channelCountMode: 'max' });
  const context = {
    destination: {},
    currentTime: 0,
    createMediaStreamSource: (stream: { of: MediaStreamTrack }) => ({ ...node(), of: stream.of }),
    // The first gain made for a played sound is the one that silences it; the speakers' own come after.
    createGain: () => {
      const gain = {
        ...node(),
        gain: param((to, tau) => {
          if (tau === DUCK_DOWN_S || tau === DUCK_UP_S) fades.push([to, tau]);
        }),
      };
      return gain;
    },
    createChannelSplitter: node,
    createMediaStreamDestination: () => ({ ...node(), stream: { getAudioTracks: () => [{ stop: () => {}, sent: true }] } }),
    createAnalyser: () => {
      const meter = { ...node(), fftSize: 0, of: null as { name: string } | null, getFloatTimeDomainData: (into: Float32Array) => void into.fill(loud.get(meter.of?.name ?? '') ?? 0) };
      return meter;
    },
    createPanner: () => ({ ...node(), positionX: param(), positionY: param(), positionZ: param() }),
  };
  // A meter is told what it measures by the source that is connected to it.
  const source = context.createMediaStreamSource;
  context.createMediaStreamSource = (stream) => {
    const made = source(stream);
    made.connect = ((to: { of?: unknown }) => {
      if ('getFloatTimeDomainData' in to) to.of = stream.of;
    }) as never;
    return made;
  };
  const store: AtStore & { at: number } = { at: 0, read: () => store.at, write: (at) => void (store.at = at) };
  const ready = vi.fn();
  const room = { plays: false, talking: false, path: null as { rttMs: number | null; bufferMs: number | null; sentBytes?: number | null; gotBytes?: number | null } | null };
  const sounds = new ScreenSounds({
    context: async () => context as unknown as AudioContext,
    ready,
    talking: () => room.talking,
    host: () => host,
    path: async () => room.path,
    store,
    build: 'this1',
    roomPlaying: () => (room.plays ? 'the room' : roomPlaying()),
  });
  const friends = (list: Array<[string, string, boolean?]>): Map<string, FriendSound> =>
    new Map(list.map(([id, name, clean]) => [id, { track: track(name), ...(clean === undefined ? {} : { clean }) }]));
  const settle = async (): Promise<void> => {
    await vi.advanceTimersByTimeAsync(0);
  };
  return { sounds, loud, fades, ready, room, store, friends, settle };
}

const theirs = (want: boolean, at = 0): PcSoundClaim => ({ want, at });

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal(
    'MediaStream',
    class {
      readonly of: unknown;
      constructor(tracks: unknown[]) {
        this.of = tracks[0];
      }
    },
  );
  vi.stubGlobal('document', { createElement: () => ({ play: async () => {}, pause: () => {} }) });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('one PC’s sound in the room at a time', () => {
  const ours: ForwardedSound[] = [
    ['a', track('pc-a'), 'pc'],
    ['b', track('pc-b'), 'pc'],
    ['laptop', track('laptop'), 'here'],
  ];

  it('sends a PC’s sound once, with the first screen the friend sees, and another computer’s with its own', async () => {
    const t = setup();
    t.sounds.set(ours, new Map());
    t.sounds.share(['a', 'b', 'laptop']);
    await t.settle();
    expect(t.sounds.claim.want).toBe(true);
    expect(t.sounds.toSend('a')).toMatchObject({ soundClean: false });
    expect(t.sounds.toSend('b')).toBeNull();
    expect(t.sounds.toSend('laptop')).toEqual({ sound: ours[2][1], soundClean: true });
    // The first is closed: the sound goes with the next.
    t.sounds.set(ours.slice(1), new Map());
    t.sounds.share(['b', 'laptop']);
    await t.settle();
    expect(t.sounds.toSend('b')).toMatchObject({ soundClean: false });
    // Only another computer's is shared: this PC has no sound to give.
    t.sounds.share(['laptop']);
    expect(t.sounds.claim.want).toBe(false);
    expect(t.sounds.toSend('b')).toBeNull();
    // It is this PC's own that is not played here again; the other computer's is.
    expect(t.sounds.hears('local', 'laptop')).toBe(true);
    expect(t.sounds.hears('local', 'b')).toBe(false);
  });

  it('either sends this PC’s sound or plays the friend’s, never both, whatever their page says', async () => {
    for (const said of [null, theirs(true, 0), theirs(true, 5), theirs(false, 5)]) {
      for (const host of [false, true]) {
        const t = setup(host);
        t.sounds.set(ours, t.friends([['x', 'friend-pc', false], ['y', 'friend-pc-again'], ['z', 'friend-laptop', true]]));
        t.sounds.share(['a']);
        t.sounds.hear(said);
        await t.settle();
        const sends = t.sounds.toSend('a') !== null;
        const plays = t.sounds.hears('remote', 'x') || t.sounds.hears('remote', 'y');
        expect(sends && plays).toBe(false);
        expect(sends || plays).toBe(true);
        // Another computer's screen is no capture of a PC: it is heard either way.
        expect(t.sounds.hears('remote', 'z')).toBe(true);
        // A page that sends its PC's sound with every screen is heard once.
        expect(t.sounds.hears('remote', 'x') && t.sounds.hears('remote', 'y')).toBe(false);
      }
    }
  });

  it('gives way to a friend who chose later, takes it back on "Take", and has it again when they leave', async () => {
    const t = setup(true);
    t.sounds.set(ours, t.friends([['x', 'friend-pc', false]]));
    t.sounds.share(['a']);
    t.sounds.hear(theirs(false));
    await t.settle();
    expect(t.sounds.pcSound).toEqual({ line: 'Your PC’s sound is live: your friend hears it.', take: false });
    t.ready.mockClear();
    t.sounds.hear(theirs(true, 1));
    expect(t.sounds.toSend('a')).toBeNull();
    expect(t.sounds.hears('remote', 'x')).toBe(true);
    expect(t.sounds.pcSound).toEqual({ line: 'Your friend’s PC sound is live. Yours waits: press Take.', take: true });
    // The friend is told at once that this one no longer sends.
    expect(t.ready).toHaveBeenCalled();
    t.sounds.take();
    await t.settle();
    expect(t.sounds.claim).toMatchObject({ want: true, at: 2 });
    expect(t.store.at).toBe(2);
    expect(t.sounds.toSend('a')).not.toBeNull();
    expect(t.sounds.hears('remote', 'x')).toBe(false);
    t.sounds.hear(theirs(true, 3));
    expect(t.sounds.toSend('a')).toBeNull();
    // The friend is gone.
    t.sounds.set(ours, new Map());
    t.sounds.hear(null);
    await t.settle();
    expect(t.sounds.toSend('a')).not.toBeNull();
    t.sounds.set([], new Map());
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('both PCs heard at once, when neither’s sound has the lobby in it', () => {
  const ours: ForwardedSound[] = [
    ['a', track('pc-a'), 'pc'],
    ['laptop', track('laptop'), 'here'],
  ];
  const capture = { track: track('browser'), clean: true };

  it('sends the browser’s capture in place of the bridge’s, as sound without the lobby in it', async () => {
    const t = setup();
    t.sounds.set(ours, new Map());
    t.sounds.share(['w-menu', 'laptop', 'a']);
    t.sounds.capture(capture);
    await t.settle();
    // With a window of the PC, not with a panel of the wrist menu or another computer's screen.
    expect(t.sounds.toSend('a')).toMatchObject({ soundClean: true });
    expect(t.sounds.toSend('w-menu')).toBeNull();
    expect(t.sounds.toSend('laptop')).toEqual({ sound: ours[1][1], soundClean: true });
    expect(t.sounds.claim).toMatchObject({ want: true, clean: true });
    // It is never played here again: the PC plays it itself.
    expect(t.sounds.hears('local', 'a')).toBe(false);
    // The capture stops: the bridge's is the PC's sound again.
    t.sounds.capture(null);
    await t.settle();
    expect(t.sounds.toSend('a')).toMatchObject({ soundClean: false });
    expect(t.sounds.claim.clean).toBeUndefined();
  });

  it('sends and plays at once when the friend’s has none of the lobby in it either, whoever chose last', async () => {
    for (const host of [false, true]) {
      for (const at of [0, 5]) {
        const t = setup(host);
        t.sounds.set(ours, t.friends([['x', 'friend-pc', true]]));
        t.sounds.share(['a']);
        t.sounds.capture(capture);
        t.sounds.hear({ want: true, at, clean: true });
        await t.settle();
        expect(t.sounds.toSend('a')).toMatchObject({ soundClean: true });
        expect(t.sounds.hears('remote', 'x')).toBe(true);
        expect(t.sounds.pcSound).toEqual({ line: 'Both PCs are heard at once: your friend hears yours, and you hear theirs.', take: false });
        expect(t.sounds.state.of).toBe('both');
      }
    }
  });

  it('keeps to one PC at a time while the friend’s sound is a capture of all their PC plays', async () => {
    for (const said of [null, theirs(true, 0), theirs(true, 5), theirs(false, 5)]) {
      for (const host of [false, true]) {
        const t = setup(host);
        t.sounds.set(ours, t.friends([['x', 'friend-pc', false]]));
        t.sounds.share(['a']);
        t.sounds.capture(capture);
        t.sounds.hear(said);
        await t.settle();
        const sends = t.sounds.toSend('a') !== null;
        const plays = t.sounds.hears('remote', 'x');
        expect(sends && plays).toBe(false);
        expect(sends || plays).toBe(true);
      }
    }
  });

  it('never plays a capture of all the friend’s PC while it sends, even from a page that says its sound is without the lobby', async () => {
    const t = setup();
    t.sounds.set(ours, t.friends([['x', 'friend-pc', false]]));
    t.sounds.share(['a']);
    t.sounds.capture(capture);
    t.sounds.hear({ want: true, at: 9, clean: true });
    await t.settle();
    expect(t.sounds.toSend('a')).not.toBeNull();
    expect(t.sounds.hears('remote', 'x')).toBe(false);
  });

  it('takes a capture the browser cannot keep the lobby out of for the PC’s sound as before', async () => {
    const t = setup(true);
    t.sounds.set([], t.friends([['x', 'friend-pc', true]]));
    t.sounds.share(['c1']);
    t.sounds.capture({ track: track('browser'), clean: false });
    t.sounds.hear({ want: true, at: 3, clean: true });
    await t.settle();
    expect(t.sounds.claim).toMatchObject({ want: true });
    expect(t.sounds.claim.clean).toBeUndefined();
    // The friend chose later and is the one heard: this one's waits.
    expect(t.sounds.toSend('c1')).toBeNull();
    expect(t.sounds.state.of).toBe('theirs');
  });

  it('does not cut sound without the lobby in it for a friend whose page is older', async () => {
    const t = setup(true);
    t.sounds.set([], new Map());
    t.sounds.share(['c1']);
    t.sounds.capture(capture);
    t.sounds.hear(null);
    t.room.talking = true;
    await t.settle();
    await vi.advanceTimersByTimeAsync(200);
    expect(t.sounds.toSend('c1')).toMatchObject({ soundClean: true });
    expect(t.sounds.state.sentCut).toBe(false);
  });
});

describe('what a page knows of the PC sound, for saying why it is not heard', () => {
  it('says of the one who sends whether the capture sounds and whether the connection carries it', async () => {
    const t = setup(true);
    t.room.path = { rttMs: 40, bufferMs: 60, sentBytes: 1000, gotBytes: 0 };
    t.sounds.set([['a', track('pc-a'), 'pc']], new Map());
    t.sounds.share(['a']);
    t.sounds.hear({ want: false, at: 0, build: 'that2', heard: false });
    await t.settle();
    // Nothing plays on this PC: after a few seconds the line says so, instead of "your friend hears it".
    expect(t.sounds.pcSound?.line).toBe('Your PC’s sound is live: your friend hears it.');
    await vi.advanceTimersByTimeAsync(QUIET_MS + LOOK_MS);
    expect(t.sounds.pcSound?.line).toBe('Your PC is the one heard, but nothing sounds from it now.');
    expect(t.sounds.state).toMatchObject({ of: 'mine', ours: 'sent', theirs: 'none', friendHeard: false, build: 'this1', friendBuild: 'that2' });
    // The bytes did not grow between two looks at the connection: it carries nothing.
    expect(t.sounds.state.sentFlows).toBe(false);
    expect(t.sounds.report.join(' ')).toContain('The connection carries none of it.');
    // Something plays, and the connection carries it; the friend's page still says it hears nothing.
    t.loud.set('pc-a', 0.4);
    t.room.path = { rttMs: 40, bufferMs: 60, sentBytes: 9000, gotBytes: 0 };
    await vi.advanceTimersByTimeAsync(2100);
    expect(t.sounds.state).toMatchObject({ sentQuietMs: 0, sentFlows: true });
    expect(t.sounds.pcSound?.line).toBe('Your PC is the one heard, but your friend’s page says nothing of it sounds there.');
    t.sounds.hear({ want: false, at: 0, build: 'that2', heard: true });
    expect(t.sounds.pcSound?.line).toBe('Your PC’s sound is live: your friend hears it.');
    // The friend shares their PC's sound too, having chosen earlier: theirs waits, and is not missed here.
    t.sounds.take();
    t.sounds.hear({ want: true, at: 0, build: 'that2', heard: true });
    expect(t.sounds.report).toContain('Your friend’s PC sound waits, and is not sent here while yours is the one heard.');
    expect(t.sounds.report).toContain('Your friend’s page says it arrives there and sounds.');
    expect(t.sounds.report.at(-1)).toBe('This page is build this1; your friend’s is build that2.');
    t.sounds.set([], new Map());
    expect(vi.getTimerCount()).toBe(0);
  });

  it('tells the friend’s page whether their PC is heard here, and says when it is not', async () => {
    const t = setup();
    t.sounds.set([], t.friends([['x', 'friend-pc', false]]));
    t.sounds.hear(theirs(true, 1));
    await t.settle();
    expect(t.sounds.claim).toEqual({ want: false, at: 0, build: 'this1', heard: false });
    // It arrives and nothing sounds from it.
    await vi.advanceTimersByTimeAsync(QUIET_MS + LOOK_MS);
    expect(t.sounds.pcSound?.line).toBe('Your friend’s PC is the one heard, but nothing sounds from it now.');
    t.ready.mockClear();
    t.loud.set('friend-pc', 0.3);
    await vi.advanceTimersByTimeAsync(LOOK_MS);
    // Their page is told at once that it is heard, and once.
    expect(t.sounds.claim.heard).toBe(true);
    expect(t.ready).toHaveBeenCalledTimes(1);
    expect(t.sounds.pcSound?.line).toBe('Your friend’s PC sound is live.');
    expect(t.sounds.report).toContain('It plays as loud as it is.');
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.ready).toHaveBeenCalledTimes(1);
    t.room.plays = true;
    await vi.advanceTimersByTimeAsync(LOOK_MS);
    expect(t.sounds.report).toContain('It is turned down now, while the room is heard.');
    t.room.plays = false;
    // It goes silent: said after a few seconds, not at every gap in what plays.
    t.loud.set('friend-pc', 0);
    await vi.advanceTimersByTimeAsync(QUIET_MS - 2 * LOOK_MS);
    expect(t.sounds.claim.heard).toBe(true);
    await vi.advanceTimersByTimeAsync(3 * LOOK_MS);
    expect(t.sounds.claim.heard).toBe(false);
    expect(t.ready).toHaveBeenCalledTimes(2);
    // Their page says it shares its PC's sound and none arrives.
    t.sounds.set([], new Map());
    expect(t.sounds.pcSound?.line).toBe('Your friend’s PC is the one heard, but no sound of it arrives here.');
    expect(t.sounds.report).toContain('Your friend’s page says it shares its PC’s sound, but none arrives here.');
  });
});

describe('the friend’s PC sound, which holds what their lobby plays', () => {
  /** This page plays the friend's PC sound and has another computer's screen of each side. */
  async function listening() {
    const t = setup();
    t.sounds.set([['laptop', track('laptop'), 'here'], ['private', track('private'), 'here']], t.friends([['x', 'friend-pc', false], ['z', 'friend-laptop', true]]));
    t.sounds.share(['laptop']);
    t.sounds.hear(theirs(true, 1));
    // Something plays on the friend's PC.
    t.loud.set('friend-pc', 0.5);
    await t.settle();
    await vi.advanceTimersByTimeAsync(LOOK_MS);
    expect(t.fades).toEqual([]);
    const tail = echoTailMs(t.room.path);
    /** What `sounding` does to the friend's PC sound: low while it lasts and for the way back after. */
    const check = async (start: () => void, stop: () => void, lasts = 0): Promise<void> => {
      t.fades.length = 0;
      start();
      await vi.advanceTimersByTimeAsync(LOOK_MS);
      expect(t.fades).toEqual([[DUCK_GAIN, DUCK_DOWN_S]]);
      await vi.advanceTimersByTimeAsync(400);
      stop();
      await vi.advanceTimersByTimeAsync(lasts + tail - 2 * LOOK_MS);
      expect(t.fades).toEqual([[DUCK_GAIN, DUCK_DOWN_S]]);
      await vi.advanceTimersByTimeAsync(3 * LOOK_MS);
      expect(t.fades).toEqual([[DUCK_GAIN, DUCK_DOWN_S], [1, DUCK_UP_S]]);
    };
    return { ...t, check, tail };
  }

  it('is heard without a break while nothing else sounds', async () => {
    const t = await listening();
    t.loud.set('friend-pc', 0.5);
    t.loud.set('private', 0.5);
    await vi.advanceTimersByTimeAsync(10_000);
    // Their PC's own loudness silences nothing, nor does a screen of ours that their lobby does not play.
    expect(t.fades).toEqual([]);
    expect(t.sounds.pcSound?.line).toBe('Your friend’s PC sound is live.');
  });

  it('is low while this player talks, an agent speaks or a single sound of the world plays, and says which', async () => {
    const t = await listening();
    // Each of them says so for as long as it lasts (world/roomVoices, world/assets/worldSounds).
    for (const what of ['your voice', 'an agent’s voice', 'a sound of the room']) {
      let on = false;
      const stop = roomPlaysWhile(what, () => on);
      await t.check(() => (on = true), () => (on = false));
      on = true;
      await vi.advanceTimersByTimeAsync(LOOK_MS);
      expect(t.sounds.pcSound?.line).toBe(`Your friend’s PC sound is live, and quieter while ${what} is heard.`);
      stop();
      await vi.advanceTimersByTimeAsync(t.tail + 2 * LOOK_MS);
    }
  });

  it('comes back after ten seconds of a sound that does not end, and stays', async () => {
    const t = await listening();
    t.fades.length = 0;
    t.room.plays = true;
    await vi.advanceTimersByTimeAsync(CUT_MAX_MS - LOOK_MS);
    expect(t.fades).toEqual([[DUCK_GAIN, DUCK_DOWN_S]]);
    await vi.advanceTimersByTimeAsync(3 * LOOK_MS);
    expect(t.fades).toEqual([[DUCK_GAIN, DUCK_DOWN_S], [1, DUCK_UP_S]]);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(t.fades).toHaveLength(2);
    expect(t.sounds.pcSound?.line).toBe('Your friend’s PC sound is live.');
  });

  it('is low for a chime', async () => {
    const t = await listening();
    const osc = () => ({ type: '', frequency: { setValueAtTime: () => {} }, connect: () => {}, start: () => {}, stop: () => {} });
    const gain = () => ({ gain: { setValueAtTime: () => {}, linearRampToValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} }, connect: () => {} });
    const ctx = { state: 'running', currentTime: 0, destination: {}, createOscillator: osc, createGain: gain } as unknown as AudioContext;
    t.fades.length = 0;
    playEarcon(ctx, 'start');
    await vi.advanceTimersByTimeAsync(LOOK_MS);
    expect(t.fades).toEqual([[DUCK_GAIN, DUCK_DOWN_S]]);
    await vi.advanceTimersByTimeAsync(310 + t.tail + LOOK_MS);
    expect(t.fades).toEqual([[DUCK_GAIN, DUCK_DOWN_S], [1, DUCK_UP_S]]);
  });

  it('is not turned down by what goes on and on: another computer’s screen that both lobbies play, ours or theirs', async () => {
    const t = await listening();
    for (const name of ['laptop', 'friend-laptop']) t.loud.set(name, AUDIBLE * 200);
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.fades).toEqual([]);
  });

  it('stays low for as long as the connection says the way back is', async () => {
    const t = await listening();
    expect(t.tail).toBe(TAIL_MS);
    t.room.path = { rttMs: 300, bufferMs: 200 };
    await vi.advanceTimersByTimeAsync(2500);
    const tail = echoTailMs(t.room.path);
    expect(tail).toBeGreaterThan(TAIL_MS);
    t.room.plays = true;
    await vi.advanceTimersByTimeAsync(LOOK_MS);
    t.room.plays = false;
    await vi.advanceTimersByTimeAsync(tail - 2 * LOOK_MS);
    expect(t.fades).toEqual([[DUCK_GAIN, DUCK_DOWN_S]]);
    await vi.advanceTimersByTimeAsync(3 * LOOK_MS);
    expect(t.fades).toEqual([[DUCK_GAIN, DUCK_DOWN_S], [1, DUCK_UP_S]]);
  });

  it('is cut by the sender only for a friend whose page is older and plays all it is sent', async () => {
    for (const older of [true, false]) {
      const t = setup();
      t.sounds.set([['a', track('pc-a'), 'pc']], new Map());
      t.sounds.share(['a']);
      t.sounds.hear(older ? null : theirs(false));
      await t.settle();
      expect(t.sounds.toSend('a')).not.toBeNull();
      t.room.talking = true;
      const gate = (t.sounds as unknown as { sending: { cut: boolean } }).sending;
      await vi.advanceTimersByTimeAsync(2 * LOOK_MS);
      expect(gate.cut).toBe(older);
      t.sounds.set([], new Map());
    }
  });
});
