import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { SpatialVoiceEngine } from './spatialVoice.ts';

function fakeParam() {
  return { value: 0, setTargetAtTime: vi.fn() };
}

describe('SpatialVoiceEngine', () => {
  it('skips redundant listener and peer AudioParam updates when poses have not moved', async () => {
    const listener = {
      positionX: fakeParam(),
      positionY: fakeParam(),
      positionZ: fakeParam(),
      forwardX: fakeParam(),
      forwardY: fakeParam(),
      forwardZ: fakeParam(),
      upX: fakeParam(),
      upY: fakeParam(),
      upZ: fakeParam(),
    };
    const panner = {
      positionX: fakeParam(),
      positionY: fakeParam(),
      positionZ: fakeParam(),
      connect: vi.fn(),
      disconnect: vi.fn(),
      panningModel: '',
      distanceModel: '',
      refDistance: 0,
      maxDistance: 0,
      rolloffFactor: 0,
      coneInnerAngle: 0,
      coneOuterAngle: 0,
    };
    const fakeCtx = {
      state: 'running',
      currentTime: 1,
      listener,
      destination: {},
      resume: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
      createMediaStreamSource: () => ({ connect: vi.fn(), disconnect: vi.fn() }),
      createAnalyser: () => ({ fftSize: 256, connect: vi.fn(), disconnect: vi.fn() }),
      createPanner: () => panner,
      createGain: () => ({ gain: fakeParam(), connect: vi.fn(), disconnect: vi.fn() }),
    };

    const g = globalThis as unknown as {
      AudioContext?: unknown;
      MediaStream?: unknown;
      document?: unknown;
    };
    const origCtx = g.AudioContext;
    const origMs = g.MediaStream;
    const origDoc = g.document;
    g.AudioContext = class {
      constructor() {
        return fakeCtx;
      }
    };
    g.MediaStream = class {
      constructor(public tracks: unknown[]) {}
    };
    g.document = {
      createElement: () => ({ muted: false, autoplay: false, srcObject: null, play: () => Promise.resolve(), pause: vi.fn() }),
    };

    try {
      const engine = new SpatialVoiceEngine();
      await engine.attachRemoteTrack('peer-1', {} as MediaStreamTrack);
      const pos = new THREE.Vector3(0.5, 1.5, 1.2);
      const fwd = new THREE.Vector3(0, 0, -1);
      const up = new THREE.Vector3(0, 1, 0);

      engine.updateListener(pos, fwd, up, 0);
      engine.updateListener(pos.clone(), fwd.clone(), up.clone(), 100);
      expect(listener.positionX.setTargetAtTime).toHaveBeenCalledTimes(1);
      expect(listener.forwardZ.setTargetAtTime).toHaveBeenCalledTimes(1);

      pos.x += 0.01;
      engine.updateListener(pos, fwd, up, 200);
      expect(listener.positionX.setTargetAtTime).toHaveBeenCalledTimes(2);

      // A head that moves on every 80 Hz frame is followed at about 30 Hz, and where it stops is written.
      for (let frame = 1; frame <= 80; frame++) {
        pos.x += 0.01;
        engine.updateListener(pos, fwd, up, 200 + frame * 12.5);
      }
      expect(listener.positionX.setTargetAtTime.mock.calls.length - 2).toBeLessThanOrEqual(31);
      engine.updateListener(pos, fwd, up, 1300);
      expect(listener.positionX.setTargetAtTime).toHaveBeenLastCalledWith(pos.x, 1, 0.015);

      // Alone, the listener is left only where nothing else is said to need it.
      let heard = false;
      engine.setExternalListenerNeed(() => heard);
      engine.removePeer('peer-1');
      listener.positionX.setTargetAtTime.mockClear();
      pos.x += 0.01;
      engine.updateListener(pos, fwd, up, 1400);
      expect(listener.positionX.setTargetAtTime).not.toHaveBeenCalled();
      heard = true;
      engine.updateListener(pos, fwd, up, 1500);
      expect(listener.positionX.setTargetAtTime).toHaveBeenCalledTimes(1);
      await engine.attachRemoteTrack('peer-1', {} as MediaStreamTrack);
      listener.positionX.setTargetAtTime.mockClear();

      const mouth = new THREE.Vector3(-0.6, 1.4, 1.9);
      engine.setPeerPosition('peer-1', mouth);
      engine.setPeerPosition('peer-1', mouth.clone());
      expect(panner.positionX.setTargetAtTime).toHaveBeenCalledTimes(1);

      mouth.y += 0.005;
      engine.setPeerPosition('peer-1', mouth);
      expect(panner.positionX.setTargetAtTime).toHaveBeenCalledTimes(2);

      // A new context gets the first pose at once, however soon after the last one.
      engine.dispose();
      await engine.ensureContext();
      listener.positionX.setTargetAtTime.mockClear();
      engine.setExternalListenerNeed(() => true);
      engine.updateListener(pos, fwd, up, 1501);
      expect(listener.positionX.setTargetAtTime).toHaveBeenCalledTimes(1);

      engine.dispose();
    } finally {
      if (origCtx === undefined) delete g.AudioContext;
      else g.AudioContext = origCtx;
      if (origMs === undefined) delete g.MediaStream;
      else g.MediaStream = origMs;
      if (origDoc === undefined) delete g.document;
      else g.document = origDoc;
    }
  });
});
