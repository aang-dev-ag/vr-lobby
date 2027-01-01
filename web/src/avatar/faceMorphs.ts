/**
 * From a FaceFrame to the 52 morph weights a head with ARKit shape keys is given. The mouth, cheeks
 * and brows are the frame's own weights; the eyelids and where the eyes look come from the frame's
 * blink and gaze, which travel beside the weights on the wire.
 */
import { ARKIT52, ARKIT52_COUNT } from '../protocol/arkit52.ts';
import type { FaceFrame } from './types.ts';

/** The gaze angle at which an `eyeLook*` shape is fully on. */
export const FULL_LOOK_DEG = 32;

/**
 * Writes the weights 0..1 for `face` into `out` (52, in the order of the wire).
 *
 * Gaze: positive yaw is towards the head's own right (+X of a head that looks along -Z), positive
 * pitch is up, as the bust's pupils move (minimalBustRenderer.ts).
 */
export function faceFrameToMorphWeights(face: FaceFrame, out: Float32Array): Float32Array {
  const w = face.arkit52;
  for (let i = 0; i < ARKIT52_COUNT; i++) out[i] = w[i] / 255;

  // The lids: the weights carry a blink when the sender's driver makes one; the flags and the
  // openness carry it also for a sender without a face.
  const shut = Math.max(0, Math.min(1, 1 - face.openness));
  out[ARKIT52.eyeBlinkLeft] = Math.max(out[ARKIT52.eyeBlinkLeft], shut, face.leftBlink ? 1 : 0);
  out[ARKIT52.eyeBlinkRight] = Math.max(out[ARKIT52.eyeBlinkRight], shut, face.rightBlink ? 1 : 0);

  if (face.hasEyeGaze) {
    const yaw = Math.max(-1, Math.min(1, face.eyeGazeDeg[0] / FULL_LOOK_DEG));
    const pitch = Math.max(-1, Math.min(1, face.eyeGazeDeg[1] / FULL_LOOK_DEG));
    const right = Math.max(0, yaw);
    const left = Math.max(0, -yaw);
    const up = Math.max(0, pitch);
    const down = Math.max(0, -pitch);
    // Towards the head's right, the right eye looks out and the left eye in.
    out[ARKIT52.eyeLookOutRight] = Math.max(out[ARKIT52.eyeLookOutRight], right);
    out[ARKIT52.eyeLookInLeft] = Math.max(out[ARKIT52.eyeLookInLeft], right);
    out[ARKIT52.eyeLookOutLeft] = Math.max(out[ARKIT52.eyeLookOutLeft], left);
    out[ARKIT52.eyeLookInRight] = Math.max(out[ARKIT52.eyeLookInRight], left);
    out[ARKIT52.eyeLookUpLeft] = Math.max(out[ARKIT52.eyeLookUpLeft], up);
    out[ARKIT52.eyeLookUpRight] = Math.max(out[ARKIT52.eyeLookUpRight], up);
    out[ARKIT52.eyeLookDownLeft] = Math.max(out[ARKIT52.eyeLookDownLeft], down);
    out[ARKIT52.eyeLookDownRight] = Math.max(out[ARKIT52.eyeLookDownRight], down);
  }
  return out;
}

/**
 * Eases `current` towards `target` over `tauMs`, so that 30 frames a second from the wire do not
 * show as steps. Lids are quicker than the rest: a blink is over in 180 ms.
 */
export function easeMorphWeights(current: Float32Array, target: Float32Array, dtMs: number, tauMs = 28): void {
  const k = 1 - Math.exp(-Math.max(0, dtMs) / tauMs);
  const quick = 1 - Math.exp(-Math.max(0, dtMs) / (tauMs * 0.45));
  for (let i = 0; i < ARKIT52_COUNT; i++) {
    const rate = i === ARKIT52.eyeBlinkLeft || i === ARKIT52.eyeBlinkRight ? quick : k;
    current[i] += (target[i] - current[i]) * rate;
  }
}

/** For a mesh's shape keys by name, which of the 52 weights each takes; -1 for a name that is not one. */
export function morphIndexMap(dictionary: Readonly<Record<string, number>>, count: number): Int8Array {
  const map = new Int8Array(count).fill(-1);
  for (const [name, at] of Object.entries(dictionary)) {
    const index = (ARKIT52 as Readonly<Record<string, number>>)[name];
    if (index !== undefined && at >= 0 && at < count) map[at] = index;
  }
  return map;
}

/** Sets a mesh's morph influences from the 52 weights; true if any of them changed. */
export function applyMorphWeights(influences: number[], map: Int8Array, weights: Float32Array): boolean {
  let changed = false;
  for (let i = 0; i < map.length; i++) {
    const index = map[i];
    if (index < 0) continue;
    // Below a thousandth nothing moves that could be seen, and a zero lets the renderer skip the shape.
    const value = weights[index] < 0.001 ? 0 : weights[index];
    if (influences[i] !== value) {
      influences[i] = value;
      changed = true;
    }
  }
  return changed;
}
