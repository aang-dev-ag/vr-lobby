import { describe, expect, it } from 'vitest';
import type { QuatTuple, Vec3Tuple } from '../protocol/packets.ts';
import { pointInShape, shapeVolume } from '../world/shapeMath.ts';
import type { WorldEntity, WorldShape } from '../world/types.ts';
import {
  AUDIO_ZONE_HYSTERESIS_M,
  NORMAL_ZONE_EFFECT,
  describePlayerAudioZone,
  evaluateAudioZones,
  type AudioZoneCandidate,
} from './zoneEval.ts';

const ID_ROT: QuatTuple = [0, 0, 0, 1];
const ZERO: Vec3Tuple = [0, 0, 0];
const YAW_90: QuatTuple = [0, Math.SQRT1_2, 0, Math.SQRT1_2];

function candidate(
  id: string,
  shape: WorldShape,
  zone: AudioZoneCandidate['zone'],
  pos: Vec3Tuple = ZERO,
  rot: QuatTuple = ID_ROT,
  scale = 1,
): AudioZoneCandidate {
  return { id, zone, shape, scale, pos, rot, volume: shapeVolume(shape, scale) };
}

describe('pointInShape and shapeVolume', () => {
  it('checks exact containment for all six shape kinds', () => {
    const box: WorldShape = { kind: 'box', size: [2, 4, 1] };
    expect(pointInShape([0.9, 1.9, 0.4], box, 1, ZERO, ID_ROT)).toBe(true);
    expect(pointInShape([1.1, 0, 0], box, 1, ZERO, ID_ROT)).toBe(false);
    // Rotated 90° around Y: X and Z swap.
    expect(pointInShape([0.4, 0, 0.9], box, 1, ZERO, YAW_90)).toBe(true);
    expect(pointInShape([0.9, 0, 0.2], box, 1, ZERO, YAW_90)).toBe(false);
    expect(shapeVolume(box, 1)).toBeCloseTo(8);
    expect(shapeVolume(box, 2)).toBeCloseTo(64);

    const sphere: WorldShape = { kind: 'sphere', size: [1] };
    expect(pointInShape([0.6, 0.6, 0.5], sphere, 1, ZERO, ID_ROT)).toBe(true);
    expect(pointInShape([0.8, 0.8, 0], sphere, 1, ZERO, ID_ROT)).toBe(false);
    expect(shapeVolume(sphere, 1)).toBeCloseTo((4 / 3) * Math.PI);

    const cyl: WorldShape = { kind: 'cylinder', size: [1, 2] };
    expect(pointInShape([0.9, 0.9, 0], cyl, 1, ZERO, ID_ROT)).toBe(true);
    expect(pointInShape([0.8, 0.8, 0.8], cyl, 1, ZERO, ID_ROT)).toBe(false);
    expect(pointInShape([0, 1.1, 0], cyl, 1, ZERO, ID_ROT)).toBe(false);
    expect(shapeVolume(cyl, 1)).toBeCloseTo(2 * Math.PI);

    const cap: WorldShape = { kind: 'capsule', size: [0.5, 2] };
    expect(pointInShape([0, 0.95, 0], cap, 1, ZERO, ID_ROT)).toBe(true);
    expect(pointInShape([0.45, 0.8, 0], cap, 1, ZERO, ID_ROT)).toBe(false);
    expect(shapeVolume(cap, 1)).toBeCloseTo(Math.PI * 0.25 * 1 + (4 / 3) * Math.PI * 0.125);

    const cone: WorldShape = { kind: 'cone', size: [1, 2] };
    expect(pointInShape([0.9, -0.9, 0], cone, 1, ZERO, ID_ROT)).toBe(true);
    expect(pointInShape([0.4, 0.9, 0], cone, 1, ZERO, ID_ROT)).toBe(false);
    expect(pointInShape([0, 0.95, 0], cone, 1, ZERO, ID_ROT)).toBe(true);
    expect(shapeVolume(cone, 1)).toBeCloseTo((1 / 3) * Math.PI * 2);

    const torus: WorldShape = { kind: 'torus', size: [2, 0.5] };
    expect(pointInShape([2, 0, 0], torus, 1, ZERO, ID_ROT)).toBe(true);
    expect(pointInShape([0, 0, 0], torus, 1, ZERO, ID_ROT)).toBe(false);
    expect(pointInShape([2, 0.6, 0], torus, 1, ZERO, ID_ROT)).toBe(false);
    expect(shapeVolume(torus, 1)).toBeCloseTo(2 * Math.PI * Math.PI * 2 * 0.25);
  });

  it('expands shapes by outward margin when given', () => {
    const sphere: WorldShape = { kind: 'sphere', size: [1] };
    expect(pointInShape([1.03, 0, 0], sphere, 1, ZERO, ID_ROT, 0)).toBe(false);
    expect(pointInShape([1.03, 0, 0], sphere, 1, ZERO, ID_ROT, AUDIO_ZONE_HYSTERESIS_M)).toBe(true);
    expect(pointInShape([1.05, 0, 0], sphere, 1, ZERO, ID_ROT, AUDIO_ZONE_HYSTERESIS_M)).toBe(false);
  });
});

describe('evaluateAudioZones', () => {
  it('resolves overlaps by priority desc, smaller volume asc, then id asc', () => {
    const big = candidate('big', { kind: 'box', size: [6, 6, 6] }, { profile: 'reverb', gain: 0.9, priority: 0 });
    const small = candidate('small', { kind: 'box', size: [2, 2, 2] }, { profile: 'muffled', gain: 0.2, priority: 0 });
    const loud = candidate('loud', { kind: 'box', size: [10, 10, 10] }, { profile: 'bright', gain: 1.5, priority: 5 });

    const withoutPrio = evaluateAudioZones(ZERO, [big, small]);
    expect(withoutPrio.activeIds).toEqual(['small', 'big']);
    expect(withoutPrio.byCategory.voice.profile).toBe('muffled');
    expect(withoutPrio.byCategory.voice.gain).toBe(0.2);

    const withPrio = evaluateAudioZones(ZERO, [big, small, loud]);
    expect(withPrio.activeIds).toEqual(['loud', 'small', 'big']);
    expect(withPrio.primaryId).toBe('loud');
    expect(withPrio.byCategory.world.profile).toBe('bright');

    const tieA = candidate('alpha', { kind: 'sphere', size: [1] }, { profile: 'radio', gain: 0.8 });
    const tieB = candidate('beta', { kind: 'sphere', size: [1] }, { profile: 'echo', gain: 0.4 });
    expect(evaluateAudioZones(ZERO, [tieB, tieA]).primaryId).toBe('alpha');
  });

  it('applies target categories independently across overlapping zones', () => {
    const hall = candidate('hall', { kind: 'box', size: [8, 4, 8] }, { profile: 'cathedral', gain: 0.9, targets: ['world', 'screens'] });
    const booth = candidate('booth', { kind: 'box', size: [2, 3, 2] }, { profile: 'muffled', gain: 0, targets: ['voice'] });
    const res = evaluateAudioZones(ZERO, [hall, booth]);
    expect(res.byCategory.voice).toMatchObject({ zoneId: 'booth', profile: 'muffled', gain: 0 });
    expect(res.byCategory.world).toMatchObject({ zoneId: 'hall', profile: 'cathedral', gain: 0.9 });
    expect(res.byCategory.screens).toMatchObject({ zoneId: 'hall', profile: 'cathedral', gain: 0.9 });
    expect(res.byCategory.agents).toEqual(NORMAL_ZONE_EFFECT);
  });

  it('applies exit hysteresis and local bypass semantics', () => {
    const z = candidate('z', { kind: 'sphere', size: [1] }, { profile: 'underwater', gain: 0.3 });
    expect(evaluateAudioZones([1.03, 0, 0], [z]).activeIds).toEqual([]);
    expect(evaluateAudioZones([1.03, 0, 0], [z], new Set(['z'])).activeIds).toEqual(['z']);

    const bypassed = evaluateAudioZones(ZERO, [z], undefined, true);
    expect(bypassed.activeIds).toEqual(['z']);
    expect(bypassed.primaryId).toBe('z');
    expect(bypassed.byCategory.voice).toEqual(NORMAL_ZONE_EFFECT);
    expect(bypassed.byCategory.world).toEqual(NORMAL_ZONE_EFFECT);
  });

  it('handles lowpass_hz and wet overrides including echo and normal reverb', () => {
    const echo = candidate('e', { kind: 'sphere', size: [2] }, { profile: 'echo', wet: 0.7, lowpass_hz: 4000 });
    const echoRes = evaluateAudioZones(ZERO, [echo]).byCategory.voice;
    expect(echoRes.echoWet).toBe(0.7);
    expect(echoRes.reverb).toBe('none');
    expect(echoRes.lowpassHz).toBe(4000);

    const normalWet = candidate('n', { kind: 'sphere', size: [2] }, { profile: 'normal', wet: 0.25 });
    const wetRes = evaluateAudioZones(ZERO, [normalWet]).byCategory.voice;
    expect(wetRes.reverb).toBe('room');
    expect(wetRes.wet).toBe(0.25);
  });

  it('resolves opt-in mute_mic by overlap precedence and clears it on bypass', () => {
    const outer = candidate('outer', { kind: 'box', size: [8, 4, 8] }, { profile: 'muffled', gain: 0, mute_mic: true, priority: 1 });
    const innerAllow = candidate('inner-allow', { kind: 'box', size: [2, 3, 2] }, { profile: 'normal', gain: 1, mute_mic: false, priority: 5 });
    const innerUnspecified = candidate('inner-unspec', { kind: 'box', size: [2, 3, 2] }, { profile: 'bright', gain: 1, priority: 5 });

    expect(evaluateAudioZones(ZERO, [outer]).micMuted).toBe(true);
    expect(evaluateAudioZones(ZERO, [outer], undefined, true).micMuted).toBe(false);
    expect(evaluateAudioZones(ZERO, [outer, innerAllow]).micMuted).toBe(false);
    expect(evaluateAudioZones(ZERO, [outer, innerUnspecified]).micMuted).toBe(true);
  });
});

describe('describePlayerAudioZone', () => {
  it('summarizes the highest-precedence zone containing the player head', () => {
    const entities: WorldEntity[] = [
      {
        id: 'quiet-zone',
        nid: 1,
        creator: 0,
        owner: 0,
        pos: [2, 1, 2],
        rot: ID_ROT,
        shape: { kind: 'cylinder', size: [1.5, 2.5] },
        label: { text: 'Quiet Zone' },
        audio_zone: { profile: 'muffled', gain: 0.1, targets: ['voice', 'agents'], mute_mic: true },
      },
    ];
    expect(describePlayerAudioZone(ZERO, entities)).toBeUndefined();
    expect(describePlayerAudioZone([2, 1.5, 2], entities)).toEqual({
      id: 'quiet-zone',
      label: 'Quiet Zone',
      profile: 'muffled',
      gain: 0.1,
      targets: ['voice', 'agents'],
      active_ids: ['quiet-zone'],
      mute_mic: true,
    });
  });
});
