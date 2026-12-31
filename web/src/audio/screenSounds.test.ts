import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { playEarcon } from './earcon.ts';
import { CUT_MAX_MS, DUCK_DOWN_S, DUCK_GAIN, DUCK_UP_S, echoTailMs, LOOK_MS, TAIL_MS, type AtStore } from './pcSound.ts';
import { AUDIBLE, ScreenSounds, type ForwardedSound, type FriendSound } from './screenSounds.ts';
import { roomPlaying, roomPlaysWhile } from '../ui/roomPlaying.ts';
import type { PcSoundClaim } from '../protocol/packets.ts';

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
  const room = { plays: false, talking: false, path: null as { rttMs: number | null; bufferMs: number | null } | null };
  const sounds = new ScreenSounds({
    context: async () => context as unknown as AudioContext,
    ready,
    talking: () => room.talking,
    host: () => host,
    path: async () => room.path,
    store,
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
    expect(t.sounds.claim).toEqual({ want: true, at: 2 });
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

describe('the friend’s PC sound, which holds what their lobby plays', () => {
  /** This page plays the friend's PC sound and has another computer's screen of each side. */
  async function listening() {
    const t = setup();
    t.sounds.set([['laptop', track('laptop'), 'here'], ['private', track('private'), 'here']], t.friends([['x', 'friend-pc', false], ['z', 'friend-laptop', true]]));
    t.sounds.share(['laptop']);
    t.sounds.hear(theirs(true, 1));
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
