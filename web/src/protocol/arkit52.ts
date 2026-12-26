/**
 * Canonical Apple ARKit 52 blendshape order shared across web/ and frame/crates/proto.
 * Indices 0..51 map directly to the optional 52-byte u8 face block in the 'avatar' packet.
 */
export const ARKIT52_NAMES = [
  'eyeBlinkLeft',
  'eyeLookDownLeft',
  'eyeLookInLeft',
  'eyeLookOutLeft',
  'eyeLookUpLeft',
  'eyeSquintLeft',
  'eyeWideLeft',
  'eyeBlinkRight',
  'eyeLookDownRight',
  'eyeLookInRight',
  'eyeLookOutRight',
  'eyeLookUpRight',
  'eyeSquintRight',
  'eyeWideRight',
  'jawForward',
  'jawLeft',
  'jawRight',
  'jawOpen',
  'mouthClose',
  'mouthFunnel',
  'mouthPucker',
  'mouthLeft',
  'mouthRight',
  'mouthSmileLeft',
  'mouthSmileRight',
  'mouthFrownLeft',
  'mouthFrownRight',
  'mouthDimpleLeft',
  'mouthDimpleRight',
  'mouthStretchLeft',
  'mouthStretchRight',
  'mouthRollLower',
  'mouthRollUpper',
  'mouthShrugLower',
  'mouthShrugUpper',
  'mouthPressLeft',
  'mouthPressRight',
  'mouthLowerDownLeft',
  'mouthLowerDownRight',
  'mouthUpperUpLeft',
  'mouthUpperUpRight',
  'browDownLeft',
  'browDownRight',
  'browInnerUp',
  'browOuterUpLeft',
  'browOuterUpRight',
  'cheekPuff',
  'cheekSquintLeft',
  'cheekSquintRight',
  'noseSneerLeft',
  'noseSneerRight',
  'tongueOut',
] as const;

export type ARKit52Name = (typeof ARKIT52_NAMES)[number];

export const ARKIT52_COUNT = 52;

export const ARKIT52 = Object.freeze({
  eyeBlinkLeft: 0,
  eyeLookDownLeft: 1,
  eyeLookInLeft: 2,
  eyeLookOutLeft: 3,
  eyeLookUpLeft: 4,
  eyeSquintLeft: 5,
  eyeWideLeft: 6,
  eyeBlinkRight: 7,
  eyeLookDownRight: 8,
  eyeLookInRight: 9,
  eyeLookOutRight: 10,
  eyeLookUpRight: 11,
  eyeSquintRight: 12,
  eyeWideRight: 13,
  jawForward: 14,
  jawLeft: 15,
  jawRight: 16,
  jawOpen: 17,
  mouthClose: 18,
  mouthFunnel: 19,
  mouthPucker: 20,
  mouthLeft: 21,
  mouthRight: 22,
  mouthSmileLeft: 23,
  mouthSmileRight: 24,
  mouthFrownLeft: 25,
  mouthFrownRight: 26,
  mouthDimpleLeft: 27,
  mouthDimpleRight: 28,
  mouthStretchLeft: 29,
  mouthStretchRight: 30,
  mouthRollLower: 31,
  mouthRollUpper: 32,
  mouthShrugLower: 33,
  mouthShrugUpper: 34,
  mouthPressLeft: 35,
  mouthPressRight: 36,
  mouthLowerDownLeft: 37,
  mouthLowerDownRight: 38,
  mouthUpperUpLeft: 39,
  mouthUpperUpRight: 40,
  browDownLeft: 41,
  browDownRight: 42,
  browInnerUp: 43,
  browOuterUpLeft: 44,
  browOuterUpRight: 45,
  cheekPuff: 46,
  cheekSquintLeft: 47,
  cheekSquintRight: 48,
  noseSneerLeft: 49,
  noseSneerRight: 50,
  tongueOut: 51,
} as const satisfies Record<ARKit52Name, number>);

export const OCULUS_VISEME_NAMES = [
  'viseme_aa',
  'viseme_E',
  'viseme_I',
  'viseme_O',
  'viseme_U',
  'viseme_PP',
  'viseme_SS',
  'viseme_TH',
  'viseme_DD',
  'viseme_FF',
  'viseme_kk',
  'viseme_nn',
  'viseme_RR',
  'viseme_CH',
  'viseme_sil',
] as const;

export type OculusVisemeName = (typeof OCULUS_VISEME_NAMES)[number];

/**
 * Linear additive mapping weights from Oculus-15 visemes (emitted by @met4citizen/headaudio)
 * into canonical ARKit-52 blendshape indices. Values are clamped to [0, 255] after accumulation.
 */
export const OCULUS_TO_ARKIT52_MAP: Readonly<
  Record<OculusVisemeName, ReadonlyArray<readonly [index: number, gain: number]>>
> = {
  viseme_aa: [
    [ARKIT52.jawOpen, 0.92],
    [ARKIT52.mouthLowerDownLeft, 0.4],
    [ARKIT52.mouthLowerDownRight, 0.4],
  ],
  viseme_E: [
    [ARKIT52.jawOpen, 0.52],
    [ARKIT52.mouthStretchLeft, 0.55],
    [ARKIT52.mouthStretchRight, 0.55],
    [ARKIT52.mouthSmileLeft, 0.3],
    [ARKIT52.mouthSmileRight, 0.3],
  ],
  viseme_I: [
    [ARKIT52.jawOpen, 0.25],
    [ARKIT52.mouthSmileLeft, 0.65],
    [ARKIT52.mouthSmileRight, 0.65],
    [ARKIT52.mouthStretchLeft, 0.4],
    [ARKIT52.mouthStretchRight, 0.4],
  ],
  viseme_O: [
    [ARKIT52.jawOpen, 0.6],
    [ARKIT52.mouthFunnel, 0.85],
    [ARKIT52.mouthPucker, 0.35],
  ],
  viseme_U: [
    [ARKIT52.jawOpen, 0.24],
    [ARKIT52.mouthPucker, 0.92],
    [ARKIT52.mouthFunnel, 0.45],
  ],
  viseme_PP: [
    [ARKIT52.mouthClose, 0.85],
    [ARKIT52.mouthPressLeft, 0.72],
    [ARKIT52.mouthPressRight, 0.72],
    [ARKIT52.mouthRollLower, 0.35],
    [ARKIT52.mouthRollUpper, 0.35],
  ],
  viseme_SS: [
    [ARKIT52.jawOpen, 0.16],
    [ARKIT52.mouthStretchLeft, 0.42],
    [ARKIT52.mouthStretchRight, 0.42],
    [ARKIT52.mouthUpperUpLeft, 0.25],
    [ARKIT52.mouthUpperUpRight, 0.25],
  ],
  viseme_TH: [
    [ARKIT52.jawOpen, 0.28],
    [ARKIT52.tongueOut, 0.45],
    [ARKIT52.mouthLowerDownLeft, 0.2],
    [ARKIT52.mouthLowerDownRight, 0.2],
  ],
  viseme_DD: [
    [ARKIT52.jawOpen, 0.32],
    [ARKIT52.mouthUpperUpLeft, 0.22],
    [ARKIT52.mouthUpperUpRight, 0.22],
    [ARKIT52.mouthLowerDownLeft, 0.18],
    [ARKIT52.mouthLowerDownRight, 0.18],
  ],
  viseme_FF: [
    [ARKIT52.jawOpen, 0.14],
    [ARKIT52.mouthRollLower, 0.65],
    [ARKIT52.mouthUpperUpLeft, 0.48],
    [ARKIT52.mouthUpperUpRight, 0.48],
  ],
  viseme_kk: [
    [ARKIT52.jawOpen, 0.42],
    [ARKIT52.mouthShrugUpper, 0.25],
  ],
  viseme_nn: [
    [ARKIT52.jawOpen, 0.22],
    [ARKIT52.mouthPressLeft, 0.2],
    [ARKIT52.mouthPressRight, 0.2],
  ],
  viseme_RR: [
    [ARKIT52.jawOpen, 0.28],
    [ARKIT52.mouthFunnel, 0.55],
    [ARKIT52.mouthPucker, 0.4],
  ],
  viseme_CH: [
    [ARKIT52.jawOpen, 0.26],
    [ARKIT52.mouthFunnel, 0.62],
    [ARKIT52.mouthShrugUpper, 0.32],
    [ARKIT52.mouthShrugLower, 0.22],
  ],
  viseme_sil: [],
};

/**
 * Converts Oculus-15 viseme strengths (0..1) into quantized canonical ARKit-52 bytes (0..255).
 * Non-mouth entries (brows, blinks) are left at 0 for procedural layers to populate.
 */
export function oculusVisemesToArkit52(
  visemes: Readonly<Partial<Record<OculusVisemeName, number>>>,
  out: Uint8Array = new Uint8Array(ARKIT52_COUNT),
): Uint8Array {
  out.fill(0);
  for (const name of OCULUS_VISEME_NAMES) {
    const strength = visemes[name];
    if (!strength || strength <= 0) continue;
    const mapping = OCULUS_TO_ARKIT52_MAP[name];
    for (const [idx, gain] of mapping) {
      const next = out[idx] + Math.round(strength * gain * 255);
      out[idx] = next > 255 ? 255 : next;
    }
  }
  return out;
}
