import { describe, expect, it } from 'vitest';
import { ARKIT52, ARKIT52_COUNT, ARKIT52_NAMES } from '../protocol/arkit52.ts';
import { FULL_LOOK_DEG, applyMorphWeights, easeMorphWeights, faceFrameToMorphWeights, morphIndexMap } from './faceMorphs.ts';
import { createNeutralFaceFrame } from './types.ts';

const weights = (change: (face: ReturnType<typeof createNeutralFaceFrame>) => void): Float32Array => {
  const face = createNeutralFaceFrame(0);
  change(face);
  return faceFrameToMorphWeights(face, new Float32Array(ARKIT52_COUNT));
};

describe('faceFrameToMorphWeights', () => {
  it('gives every weight of the wire as 0..1, each to its own shape', () => {
    const out = weights((face) => face.arkit52.forEach((_, i) => (face.arkit52[i] = i * 4)));
    for (let i = 0; i < ARKIT52_COUNT; i++) {
      if (ARKIT52_NAMES[i].startsWith('eyeLook')) continue;
      expect(out[i]).toBeCloseTo((i * 4) / 255, 6);
    }
    expect(weights(() => {}).every((v) => v === 0)).toBe(true);
    expect(weights((face) => (face.arkit52[ARKIT52.jawOpen] = 255))[ARKIT52.jawOpen]).toBe(1);
  });

  it('shuts the lids for a blink that comes as flags or as openness, without a face', () => {
    const flags = weights((face) => {
      face.leftBlink = true;
    });
    expect(flags[ARKIT52.eyeBlinkLeft]).toBe(1);
    expect(flags[ARKIT52.eyeBlinkRight]).toBe(0);
    const half = weights((face) => (face.openness = 0.25));
    expect(half[ARKIT52.eyeBlinkLeft]).toBeCloseTo(0.75);
    expect(half[ARKIT52.eyeBlinkRight]).toBeCloseTo(0.75);
    // The weights' own blink is kept when it is the stronger.
    const sent = weights((face) => {
      face.arkit52[ARKIT52.eyeBlinkRight] = 255;
      face.openness = 0.9;
    });
    expect(sent[ARKIT52.eyeBlinkRight]).toBe(1);
    expect(sent[ARKIT52.eyeBlinkLeft]).toBeCloseTo(0.1);
  });

  it('turns both eyes the same way for a gaze to the side', () => {
    const right = weights((face) => (face.eyeGazeDeg = [FULL_LOOK_DEG / 2, 0]));
    expect(right[ARKIT52.eyeLookOutRight]).toBeCloseTo(0.5);
    expect(right[ARKIT52.eyeLookInLeft]).toBeCloseTo(0.5);
    expect(right[ARKIT52.eyeLookOutLeft]).toBe(0);
    expect(right[ARKIT52.eyeLookInRight]).toBe(0);
    const left = weights((face) => (face.eyeGazeDeg = [-FULL_LOOK_DEG * 3, 0]));
    expect(left[ARKIT52.eyeLookOutLeft]).toBe(1);
    expect(left[ARKIT52.eyeLookInRight]).toBe(1);
    expect(left[ARKIT52.eyeLookOutRight]).toBe(0);
  });

  it('looks up and down with both eyes, and not at all without a gaze', () => {
    const up = weights((face) => (face.eyeGazeDeg = [0, FULL_LOOK_DEG]));
    expect(up[ARKIT52.eyeLookUpLeft]).toBe(1);
    expect(up[ARKIT52.eyeLookUpRight]).toBe(1);
    expect(up[ARKIT52.eyeLookDownLeft]).toBe(0);
    const down = weights((face) => (face.eyeGazeDeg = [0, -FULL_LOOK_DEG / 4]));
    expect(down[ARKIT52.eyeLookDownLeft]).toBeCloseTo(0.25);
    expect(down[ARKIT52.eyeLookDownRight]).toBeCloseTo(0.25);
    const none = weights((face) => {
      face.eyeGazeDeg = [30, 30];
      face.hasEyeGaze = false;
    });
    expect(none.every((v) => v === 0)).toBe(true);
  });
});

describe('easeMorphWeights', () => {
  it('goes most of the way in a frame at 72 Hz, the lids faster, and arrives', () => {
    const current = new Float32Array(ARKIT52_COUNT);
    const target = new Float32Array(ARKIT52_COUNT).fill(1);
    easeMorphWeights(current, target, 1000 / 72);
    expect(current[ARKIT52.jawOpen]).toBeGreaterThan(0.35);
    expect(current[ARKIT52.jawOpen]).toBeLessThan(0.45);
    expect(current[ARKIT52.eyeBlinkLeft]).toBeGreaterThan(current[ARKIT52.jawOpen]);
    for (let i = 0; i < 40; i++) easeMorphWeights(current, target, 1000 / 72);
    expect(current[ARKIT52.jawOpen]).toBeCloseTo(1, 4);
    easeMorphWeights(current, target, 0);
    expect(current[ARKIT52.jawOpen]).toBeCloseTo(1, 4);
  });
});

describe('morph targets of a mesh', () => {
  it('finds for each shape key of a mesh which weight it takes, by its ARKit name', () => {
    // The eyes of the head file: a few keys, in the file's own order; one that is no ARKit name.
    const map = morphIndexMap({ eyeLookDownLeft: 0, jawOpen: 2, viseme_aa: 1 }, 3);
    expect(Array.from(map)).toEqual([ARKIT52.eyeLookDownLeft, -1, ARKIT52.jawOpen]);
  });

  it('sets the influences, drops what is too small to see, and says whether anything changed', () => {
    const map = morphIndexMap({ jawOpen: 0, viseme_aa: 1, browInnerUp: 2 }, 3);
    const influences = [0, 0.7, 0];
    const w = new Float32Array(ARKIT52_COUNT);
    w[ARKIT52.jawOpen] = 0.5;
    w[ARKIT52.browInnerUp] = 0.0004;
    expect(applyMorphWeights(influences, map, w)).toBe(true);
    // The key that is no ARKit shape is left as the file had it.
    expect(influences).toEqual([0.5, 0.7, 0]);
    expect(applyMorphWeights(influences, map, w)).toBe(false);
  });
});
