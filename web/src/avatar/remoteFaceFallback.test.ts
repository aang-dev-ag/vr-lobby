import { describe, expect, it, vi } from 'vitest';
import { ARKIT52 } from '../protocol/arkit52.ts';
import { RemoteFaceFallback } from './remoteFaceFallback.ts';
import { createNeutralFaceFrame } from './types.ts';

const voice = (peak: number) => ({ getRemoteAudioPeak: vi.fn(() => peak) });

describe('RemoteFaceFallback', () => {
  it('passes a face that was sent through untouched, without listening to the voice', () => {
    const sent = createNeutralFaceFrame(5);
    sent.arkit52[ARKIT52.jawOpen] = 77;
    const loud = voice(0.9);
    const fallback = new RemoteFaceFallback();
    expect(fallback.from(sent, loud, 'peer-1', 0.014)).toBe(sent);
    expect(loud.getRemoteAudioPeak).not.toHaveBeenCalled();
  });

  it('opens the mouth with the voice of a friend whose page sends no face', () => {
    const received = createNeutralFaceFrame(5);
    received.hasFace = false;
    received.eyeGazeDeg = [3, -2];
    received.leftBlink = true;
    received.openness = 0.2;
    const fallback = new RemoteFaceFallback();
    const loud = voice(0.4);
    let face = fallback.from(received, loud, 'peer-1', 0.014);
    expect(loud.getRemoteAudioPeak).toHaveBeenCalledWith('peer-1');
    expect(face).not.toBe(received);
    const first = face.arkit52[ARKIT52.jawOpen];
    expect(first).toBeGreaterThan(0);
    for (let i = 0; i < 30; i++) face = fallback.from(received, loud, 'peer-1', 0.014);
    expect(face.arkit52[ARKIT52.jawOpen]).toBeGreaterThan(first);
    expect(face.arkit52[ARKIT52.jawOpen]).toBeGreaterThan(150);
    expect(face.arkit52[ARKIT52.mouthLowerDownLeft]).toBe(face.arkit52[ARKIT52.mouthLowerDownRight]);
    expect(face.speaking).toBe(true);
    // What travels beside the face is what was sent.
    expect(face.eyeGazeDeg).toEqual([3, -2]);
    expect(face.leftBlink).toBe(true);
    expect(face.openness).toBe(0.2);
    expect(face.hasFace).toBe(false);
  });

  it('shuts the mouth in silence and ignores the noise of the room', () => {
    const received = createNeutralFaceFrame(0);
    received.hasFace = false;
    const fallback = new RemoteFaceFallback();
    for (let i = 0; i < 30; i++) fallback.from(received, voice(0.5), 'peer-1', 0.014);
    let face = fallback.from(received, voice(0.01), 'peer-1', 0.014);
    for (let i = 0; i < 60; i++) face = fallback.from(received, voice(0.01), 'peer-1', 0.014);
    expect(face.arkit52[ARKIT52.jawOpen]).toBe(0);
    expect(face.speaking).toBe(false);
  });

  it('starts from a shut mouth again after a face was sent in between', () => {
    const none = createNeutralFaceFrame(0);
    none.hasFace = false;
    const fallback = new RemoteFaceFallback();
    for (let i = 0; i < 30; i++) fallback.from(none, voice(0.5), 'peer-1', 0.014);
    fallback.from(createNeutralFaceFrame(0), voice(0.5), 'peer-1', 0.014);
    expect(fallback.from(none, voice(0), 'peer-1', 0.014).arkit52[ARKIT52.jawOpen]).toBe(0);
  });
});
