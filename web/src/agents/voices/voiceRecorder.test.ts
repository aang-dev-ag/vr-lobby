import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import type { RecorderWindow } from './recorderWindow.ts';
import { createVoiceRecorder } from './voiceRecorder.ts';

describe('createVoiceRecorder', () => {
  it('lazily loads the recorder window on first open and forwards lifecycle calls', async () => {
    let open = false;
    const fakeWin: RecorderWindow = {
      panel: {
        intersect: () => null,
        aim: () => null,
        clearAim: () => {},
        press: () => false,
        release: () => {},
        scroll: () => {},
      } as unknown as RecorderWindow['panel'],
      group: new THREE.Group(),
      field: null as unknown as RecorderWindow['field'],
      get open() {
        return open;
      },
      typing: () => null,
      blur: vi.fn(),
      movables: () => [],
      show: vi.fn((fresh) => {
        if (fresh) open = true;
      }),
      close: vi.fn(() => {
        open = false;
      }),
      update: vi.fn(),
      dispose: vi.fn(),
    };
    const load = vi.fn(async () => ({ createRecorderWindow: () => fakeWin }));
    const recorder = createVoiceRecorder({
      stage: { scene: new THREE.Scene(), getListenerPose: () => ({ pos: new THREE.Vector3(), forward: new THREE.Vector3(0, 0, -1) }) },
      templates: () => undefined,
      ensureMic: async () => {},
      micTrack: () => null,
      ensureAudioContext: async () => ({}) as AudioContext,
      load,
    });

    expect(load).not.toHaveBeenCalled();
    expect(recorder.open).toBe(false);

    recorder.openWindow();
    await Promise.resolve();
    await Promise.resolve();

    expect(load).toHaveBeenCalledTimes(1);
    expect(fakeWin.show).toHaveBeenCalledWith(true);
    expect(recorder.open).toBe(true);

    recorder.update();
    expect(fakeWin.update).toHaveBeenCalledTimes(1);

    recorder.toggle();
    expect(fakeWin.close).toHaveBeenCalledTimes(1);
    expect(recorder.open).toBe(false);

    recorder.dispose();
    expect(fakeWin.dispose).toHaveBeenCalledTimes(1);
  });
});
