import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FRIEND_HOLD_MS, HOLD_MS, LOOK_MS, ScreenSoundSend, soundGate, splitScreenSound, type Hearing } from './screenSoundSend.ts';

function setup() {
  const levels: number[] = [];
  const out = { stopped: false, stop: () => void (out.stopped = true) };
  const node = () => ({ connect: () => {}, disconnect: () => {} });
  const context = {
    createMediaStreamSource: node,
    createGain: () => ({ ...node(), context: { currentTime: 0 }, gain: { value: 1, setTargetAtTime: (v: number) => void levels.push(v) } }),
    createMediaStreamDestination: () => ({ ...node(), stream: { getAudioTracks: () => [out] } }),
    createAnalyser: () => ({ ...node(), fftSize: 0, getFloatTimeDomainData: (into: Float32Array) => void into.fill(0) }),
  } as unknown as AudioContext;
  const ready = vi.fn();
  const heard = { talking: false };
  const hearing = () => ({ talking: heard.talking, friendPeak: 0, friendClean: undefined, host: false });
  return { levels, out, ready, heard, send: new ScreenSoundSend(async () => context, ready, hearing) };
}

beforeEach(() => {
  vi.stubGlobal('MediaStream', class {});
  vi.stubGlobal('document', { createElement: () => ({ play: async () => {}, pause: () => {} }) });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('the sound of this PC, as the friend is sent it', () => {
  it('is not played here, unlike another computer’s', () => {
    const [mine, theirs] = [{} as MediaStreamTrack, {} as MediaStreamTrack];
    const split = splitScreenSound([['pc', mine, 'pc'], ['laptop', theirs, 'here']], true);
    expect([...split.elsewhere]).toEqual([['laptop', theirs]]);
    expect([...split.ofThisPc]).toEqual([['pc', mine]]);
  });

  it('is heard from the screen only once the lobby is out of its capture', () => {
    const track = {} as MediaStreamTrack;
    expect([...splitScreenSound([['pc', track, 'room']], false).ofThisPc]).toEqual([['pc', track]]);
    expect([...splitScreenSound([['pc', track, 'room']], true).elsewhere]).toEqual([['pc', track]]);
  });

  const quiet: Hearing = { talking: false, ownPeak: 0, friendPeak: 0, friendClean: undefined, host: false };

  it('is cut while the lobby says somebody’s words, and for a little after', () => {
    const gate = soundGate();
    expect(gate.cut(quiet, 0)).toBe(false);
    expect(gate.cut({ ...quiet, talking: true }, 10)).toBe(true);
    expect(gate.cut(quiet, 10 + HOLD_MS - 1)).toBe(true);
    expect(gate.cut(quiet, 10 + HOLD_MS)).toBe(false);
  });

  it('is cut while the friend’s screen is heard here, whatever their page says of it', () => {
    for (const friendClean of [undefined, true, false]) {
      const gate = soundGate();
      expect(gate.cut({ ...quiet, friendClean, friendPeak: 0.2 }, 0)).toBe(true);
      expect(gate.cut(quiet, FRIEND_HOLD_MS - 1)).toBe(true);
      expect(gate.cut(quiet, FRIEND_HOLD_MS)).toBe(false);
    }
  });

  it('is kept by the host who sounded first, against a friend who gives way', () => {
    const cuts = (host: boolean, friendClean: boolean | undefined, ownPeak: number): boolean => {
      const gate = soundGate();
      gate.cut({ ...quiet, host, friendClean, ownPeak }, 0);
      return gate.cut({ ...quiet, host, friendClean, ownPeak, friendPeak: 0.2 }, LOOK_MS);
    };
    expect(cuts(true, false, 0.2)).toBe(false);
    expect(cuts(false, false, 0.2)).toBe(true);
    expect(cuts(true, false, 0)).toBe(true);
    expect(cuts(true, true, 0.2)).toBe(true);
    expect(cuts(true, undefined, 0.2)).toBe(true);
  });

  it('is a track of its own that shuts and opens, and ends with the screen’s', async () => {
    vi.useFakeTimers();
    const t = setup();
    const from = { readyState: 'live' } as { readyState: string };
    t.send.set(new Map([['one', from as MediaStreamTrack]]));
    expect(t.send.track('one')).toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.send.track('one')).toBe(t.out);
    expect(t.ready).toHaveBeenCalledOnce();
    t.heard.talking = true;
    await vi.advanceTimersByTimeAsync(LOOK_MS);
    t.heard.talking = false;
    await vi.advanceTimersByTimeAsync(HOLD_MS - LOOK_MS);
    expect(t.levels).toEqual([0]);
    await vi.advanceTimersByTimeAsync(2 * LOOK_MS);
    expect(t.levels).toEqual([0, 1]);
    from.readyState = 'ended';
    await vi.advanceTimersByTimeAsync(LOOK_MS);
    expect(t.send.track('one')).toBeNull();
    expect(t.out.stopped).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
