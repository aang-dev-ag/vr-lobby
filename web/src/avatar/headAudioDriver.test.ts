import { describe, expect, it } from 'vitest';
import { HeadAudioFaceDriver } from './headAudioDriver.ts';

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
});
