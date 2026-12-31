import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEVICES_LOOK_MS, HOLD_WAIT_MS, LobbyOutput, headsetOutput, holdHeadset, outputSeparated, pickHeadset, roomSoundTrial } from './lobbyOutput.ts';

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

describe('before a host is asked to be silent', () => {
  /** A browser with these devices, and the lobby's sound. */
  const browser = (more: { refuses?: boolean; ignores?: boolean; state?: string } = {}) => {
    const world = { now: HMD, list: [HMD, STEAM], looks: new Set<() => void>() };
    const ctx = {
      state: more.state ?? 'running',
      sinkId: '',
      setSinkId: vi.fn(async (id: string) => {
        if (more.refuses && id !== '') throw new DOMException('no', 'NotAllowedError');
        if (!more.ignores) ctx.sinkId = id;
      }),
    };
    vi.stubGlobal('AudioContext', class { setSinkId() {} });
    vi.stubGlobal('navigator', {
      mediaDevices: {
        enumerateDevices: async () => [device('default', `Default - ${world.now.label}`), ...world.list],
        addEventListener: (_: string, look: () => void) => void world.looks.add(look),
        removeEventListener: (_: string, look: () => void) => void world.looks.delete(look),
      },
    });
    return { world, ctx, context: async () => ctx as unknown as AudioContext };
  };

  it('puts the lobby on the headset and sees that it is there', async () => {
    vi.useFakeTimers();
    const b = browser();
    const lost = vi.fn();
    const hold = await holdHeadset(b.context, lost);
    expect(hold).not.toBeNull();
    expect(b.ctx.sinkId).toBe('hmd');
    // The host made the virtual device the default: the lobby stays where it is.
    b.world.now = STEAM;
    await vi.advanceTimersByTimeAsync(DEVICES_LOOK_MS);
    expect(b.ctx.sinkId).toBe('hmd');
    expect(lost).not.toHaveBeenCalled();
    hold!.release();
    expect(vi.getTimerCount()).toBe(0);
    expect(b.world.looks.size).toBe(0);
  });

  it('gives nothing where the lobby cannot be put there, so that the host is not asked', async () => {
    vi.useFakeTimers();
    const lost = vi.fn();
    // The browser refuses the device, takes it without using it, or the page has no sound yet.
    for (const b of [browser({ refuses: true }), browser({ ignores: true }), browser({ state: 'suspended' })]) {
      expect(await holdHeadset(b.context, lost)).toBeNull();
      expect(b.world.looks.size).toBe(0);
    }
    // A sound that never comes does not hold the screen up.
    const never = browser();
    const waiting = holdHeadset(() => new Promise<AudioContext>(() => {}), lost);
    await vi.advanceTimersByTimeAsync(HOLD_WAIT_MS);
    expect(await waiting).toBeNull();
    expect(never.ctx.setSinkId).not.toHaveBeenCalled();
    expect(lost).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('says so once, and follows the default again, when the lobby is no longer on the headset', async () => {
    vi.useFakeTimers();
    const cases: Array<(b: ReturnType<typeof browser>) => void> = [
      // The headset was unplugged.
      (b) => void (b.world.list = [STEAM]),
      // The browser moved the lobby and will not move it back.
      (b) => {
        b.ctx.sinkId = '';
        b.ctx.setSinkId.mockImplementation(async (id: string) => {
          if (id !== '') throw new DOMException('gone', 'NotFoundError');
        });
      },
      // The lobby's sound stopped.
      (b) => void (b.ctx.state = 'suspended'),
    ];
    for (const breakIt of cases) {
      const b = browser();
      const lost = vi.fn();
      expect(await holdHeadset(b.context, lost)).not.toBeNull();
      b.world.now = STEAM;
      breakIt(b);
      // The browser said that the devices changed.
      for (const look of [...b.world.looks]) look();
      await vi.advanceTimersByTimeAsync(0);
      expect(lost).toHaveBeenCalledTimes(1);
      expect(b.ctx.sinkId).toBe('');
      await vi.advanceTimersByTimeAsync(4 * DEVICES_LOOK_MS);
      expect(lost).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
      expect(b.world.looks.size).toBe(0);
    }
  });

  it('is a trial that is off until the player turns it on', () => {
    expect(roomSoundTrial()).toBe(false);
    vi.stubGlobal('localStorage', { getItem: () => '1' });
    expect(roomSoundTrial()).toBe(true);
    vi.stubGlobal('localStorage', { getItem: () => null });
    vi.stubGlobal('location', { search: '?screen-sound=room' });
    expect(roomSoundTrial()).toBe(true);
    vi.stubGlobal('location', { search: '' });
    expect(roomSoundTrial()).toBe(false);
  });
});
