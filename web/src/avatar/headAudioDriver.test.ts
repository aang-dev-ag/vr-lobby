import { describe, expect, it, vi } from 'vitest';
import { HeadAudioFaceDriver } from './headAudioDriver.ts';

function fakeAnalyser(amplitude: number) {
  return {
    fftSize: 512,
    frequencyBinCount: 256,
    smoothingTimeConstant: 0.45,
    connect: vi.fn(),
    getFloatTimeDomainData: vi.fn((buf: Float32Array) => buf.fill(amplitude)),
    getByteFrequencyData: vi.fn((buf: Uint8Array) => buf.fill(128)),
  };
}

function fakeAudioCtx(analyser: ReturnType<typeof fakeAnalyser>) {
  return {
    createMediaStreamSource: () => ({ connect: vi.fn(), disconnect: vi.fn() }),
    createAnalyser: () => analyser,
  } as unknown as AudioContext;
}

describe('HeadAudioFaceDriver', () => {
  it('imports and initializes cleanly when AudioWorkletNode is unavailable (insecure HTTP origin)', () => {
    expect(typeof (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode).toBe('undefined');
    const driver = new HeadAudioFaceDriver();
    expect(driver.id).toBe('headaudio-v1');
    expect(driver.mode).toBe('idle');
    const frame = driver.update(16, 100);
    expect(frame.arkit52.length).toBe(52);
    expect(frame.hasFace).toBe(false);
    driver.dispose();
  });

  it('runs getByteFrequencyData only when speaking in fallback mode', async () => {
    const stream = { getAudioTracks: () => [{}] } as unknown as MediaStream;
    const origMediaStream = (globalThis as { MediaStream?: unknown }).MediaStream;
    (globalThis as { MediaStream?: unknown }).MediaStream = class {
      constructor(public tracks: unknown[]) {}
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const silent = fakeAnalyser(0);
      const driver = new HeadAudioFaceDriver();
      await driver.attachAudioStream(stream, fakeAudioCtx(silent));
      expect(driver.mode).toBe('analyser-fallback');
      driver.update(16, 100);
      expect(silent.getFloatTimeDomainData).toHaveBeenCalledTimes(1);
      expect(silent.getByteFrequencyData).not.toHaveBeenCalled();

      const loud = fakeAnalyser(0.2);
      await driver.attachAudioStream(stream, fakeAudioCtx(loud));
      driver.update(16, 116);
      expect(loud.getByteFrequencyData).toHaveBeenCalledTimes(1);

      // In headaudio mode, FFT bands are unused even while speaking.
      const internal = driver as unknown as { _mode: string; headAudio: { update: () => void } };
      internal._mode = 'headaudio';
      internal.headAudio = { update: vi.fn() };
      loud.getByteFrequencyData.mockClear();
      driver.update(16, 132);
      expect(loud.getByteFrequencyData).not.toHaveBeenCalled();
      driver.dispose();
    } finally {
      warn.mockRestore();
      if (origMediaStream === undefined) delete (globalThis as { MediaStream?: unknown }).MediaStream;
      else (globalThis as { MediaStream?: unknown }).MediaStream = origMediaStream;
    }
  });
});
