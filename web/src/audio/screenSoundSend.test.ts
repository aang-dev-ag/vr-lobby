import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HOLD_MS, LOOK_MS, ScreenSoundSend, soundGate, splitScreenSound } from './screenSoundSend.ts';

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
  return { levels, out, ready, heard, send: new ScreenSoundSend(async () => context, ready, () => heard.talking) };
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
    const split = splitScreenSound([['pc', mine, 'pc'], ['laptop', theirs, 'here']], ['pc', 'laptop']);
    expect([...split.elsewhere]).toEqual([['laptop', theirs]]);
    expect(split.ofThisPc).toEqual(['pc', mine]);
  });

  it('is one sound, whatever the number of its screens: it goes with the first the friend sees', () => {
    const [one, two, three] = [{} as MediaStreamTrack, {} as MediaStreamTrack, {} as MediaStreamTrack];
    const sounds = [['a', one, 'pc'], ['b', two, 'pc'], ['c', three, 'pc']] as const;
    expect(splitScreenSound(sounds, ['b', 'c', 'a']).ofThisPc).toEqual(['b', two]);
    // The first closes, or is no longer shared: the sound moves to the next.
    expect(splitScreenSound(sounds.slice(1), ['c', 'a']).ofThisPc).toEqual(['c', three]);
    expect(splitScreenSound(sounds, ['x']).ofThisPc).toBeNull();
    expect(splitScreenSound(sounds, []).ofThisPc).toBeNull();
  });

  it('for an older friend, is cut while the lobby says somebody’s words, and for a little after', () => {
    const gate = soundGate();
    expect(gate.cut(false, 0)).toBe(false);
    expect(gate.cut(true, 10)).toBe(true);
    expect(gate.cut(false, 10 + HOLD_MS - 1)).toBe(true);
    expect(gate.cut(false, 10 + HOLD_MS)).toBe(false);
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
