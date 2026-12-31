import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEVICES_LOOK_MS, LobbyOutput, headsetOutput, outputSeparated, pickHeadset } from './lobbyOutput.ts';

const device = (deviceId: string, label: string) => ({ kind: 'audiooutput' as const, deviceId, label });
const HMD = device('hmd', 'Index HMD (NVIDIA High Definition Audio)');
const STEAM = device('steam', 'Speakers (Steam Streaming Speakers)');
/** The list as Chromium gives it, with that device the default. */
const devices = (now: typeof HMD) => [device('default', `Default - ${now.label}`), HMD, STEAM];

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('where the lobby is heard', () => {
  it('is the default device, unless that one is heard by nobody', () => {
    expect(pickHeadset(devices(HMD), null)).toBe('hmd');
    expect(pickHeadset(devices(STEAM), 'hmd')).toBe('hmd');
    expect(pickHeadset(devices(STEAM), null)).toBeNull();
  });

  it('is apart from the programs’ sound when the default is another device', () => {
    expect(outputSeparated(devices(HMD), 'hmd')).toBe(false);
    expect(outputSeparated(devices(STEAM), 'hmd')).toBe(true);
    expect(outputSeparated(devices(STEAM), 'gone')).toBe(false);
    expect(outputSeparated([HMD], 'hmd')).toBe(false);
  });

  it('is pinned while a screen wants it, and let go once the default is back', async () => {
    vi.useFakeTimers();
    let now = HMD;
    const ctx = { state: 'running', sinkId: '', setSinkId: vi.fn(async (id: string) => void (ctx.sinkId = id)) };
    vi.stubGlobal('AudioContext', class { setSinkId() {} });
    vi.stubGlobal('navigator', { mediaDevices: { enumerateDevices: async () => devices(now), addEventListener: () => {}, removeEventListener: () => {} } });
    expect(await headsetOutput()).toBe('hmd');
    const changed = vi.fn();
    const output = new LobbyOutput(async () => ctx as unknown as AudioContext, changed);
    const track = { readyState: 'live' } as { readyState: string };
    output.want([track as MediaStreamTrack]);
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.sinkId).toBe('hmd');
    expect(output.separated).toBe(false);
    now = STEAM;
    await vi.advanceTimersByTimeAsync(DEVICES_LOOK_MS);
    expect(output.separated).toBe(true);
    track.readyState = 'ended';
    await vi.advanceTimersByTimeAsync(DEVICES_LOOK_MS);
    expect(ctx.sinkId).toBe('hmd');
    now = HMD;
    await vi.advanceTimersByTimeAsync(DEVICES_LOOK_MS);
    expect(ctx.sinkId).toBe('');
    expect(output.separated).toBe(false);
    expect(changed).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});
