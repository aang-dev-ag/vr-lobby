/**
 * Pure, DOM-free evaluation of audio zones for one listener point: containment (with exit
 * hysteresis), overlap precedence (`priority` desc, shape volume asc, `id` asc), per-category
 * target matching, and preset resolution.
 */
import type { QuatTuple, Vec3Tuple } from '../protocol/packets.ts';
import { pointInShape, shapeVolume } from '../world/shapeMath.ts';
import type { AudioZoneProfile, AudioZoneTarget, WorldAudioZone, WorldEntity, WorldShape } from '../world/types.ts';
import { AUDIO_BUS_CATEGORIES, type AudioBusCategory } from './zoneBus.ts';

export const DEFAULT_AUDIO_ZONE_FADE_S = 0.15;
export const AUDIO_ZONE_HYSTERESIS_M = 0.04;

export type ZoneReverbKind = 'none' | 'room' | 'hall' | 'underwater';

export interface ZoneDspPreset {
  readonly highpassHz: number;
  readonly lowpassHz: number;
  readonly shelfDb: number;
  readonly shelfHz: number;
  readonly wet: number;
  readonly reverb: ZoneReverbKind;
  readonly echoWet: number;
}

export const AUDIO_ZONE_PRESETS: Readonly<Record<AudioZoneProfile, ZoneDspPreset>> = {
  normal: { highpassHz: 20, lowpassHz: 20_000, shelfDb: 0, shelfHz: 3000, wet: 0, reverb: 'none', echoWet: 0 },
  muffled: { highpassHz: 40, lowpassHz: 650, shelfDb: -4, shelfHz: 1800, wet: 0.08, reverb: 'room', echoWet: 0 },
  reverb: { highpassHz: 30, lowpassHz: 14_000, shelfDb: 0, shelfHz: 3000, wet: 0.35, reverb: 'room', echoWet: 0 },
  cathedral: { highpassHz: 50, lowpassHz: 11_000, shelfDb: -1, shelfHz: 3200, wet: 0.55, reverb: 'hall', echoWet: 0 },
  underwater: { highpassHz: 30, lowpassHz: 420, shelfDb: -6, shelfHz: 1200, wet: 0.4, reverb: 'underwater', echoWet: 0 },
  echo: { highpassHz: 40, lowpassHz: 12_000, shelfDb: 0, shelfHz: 3000, wet: 0, reverb: 'none', echoWet: 0.4 },
  radio: { highpassHz: 380, lowpassHz: 3100, shelfDb: 2, shelfHz: 2000, wet: 0.04, reverb: 'none', echoWet: 0 },
  bright: { highpassHz: 80, lowpassHz: 20_000, shelfDb: 5, shelfHz: 3200, wet: 0.1, reverb: 'room', echoWet: 0 },
};

export interface AudioZoneCandidate {
  readonly id: string;
  readonly label?: string;
  readonly zone: WorldAudioZone;
  readonly shape: WorldShape;
  readonly scale: number;
  readonly pos: Readonly<Vec3Tuple>;
  readonly rot: Readonly<QuatTuple>;
  readonly volume: number;
}

export interface ResolvedZoneEffect {
  readonly zoneId: string | null;
  readonly profile: AudioZoneProfile;
  readonly gain: number;
  readonly fadeS: number;
  readonly highpassHz: number;
  readonly lowpassHz: number;
  readonly shelfDb: number;
  readonly shelfHz: number;
  readonly wet: number;
  readonly reverb: ZoneReverbKind;
  readonly echoWet: number;
}

export interface AudioZoneEvaluation {
  /** Active zone ids sorted by precedence (highest first). Reflects containment even when bypassed. */
  readonly activeIds: string[];
  readonly primaryId: string | null;
  readonly byCategory: Record<AudioBusCategory, ResolvedZoneEffect>;
  /** True when the highest-precedence zone setting `mute_mic` sets it to `true` and bypass is off. */
  readonly micMuted: boolean;
}

export interface PlayerAudioZoneSummary {
  id: string;
  label?: string;
  profile: AudioZoneProfile;
  gain: number;
  targets: AudioZoneTarget[];
  active_ids: string[];
  mute_mic?: boolean;
}

export const NORMAL_ZONE_EFFECT: ResolvedZoneEffect = {
  zoneId: null,
  profile: 'normal',
  gain: 1,
  fadeS: DEFAULT_AUDIO_ZONE_FADE_S,
  highpassHz: 20,
  lowpassHz: 20_000,
  shelfDb: 0,
  shelfHz: 3000,
  wet: 0,
  reverb: 'none',
  echoWet: 0,
};

/** True when `zone` applies to `category`. Absent or empty `targets` means `['all']`. */
export function targetsCategory(zone: WorldAudioZone, category: AudioBusCategory): boolean {
  const targets = zone.targets;
  if (!targets || targets.length === 0) return true;
  return targets.includes('all') || targets.includes(category);
}

function compareCandidates(a: AudioZoneCandidate, b: AudioZoneCandidate): number {
  const prio = (b.zone.priority ?? 0) - (a.zone.priority ?? 0);
  if (prio !== 0) return prio;
  if (a.volume !== b.volume) return a.volume - b.volume;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function resolveEffect(candidate: AudioZoneCandidate): ResolvedZoneEffect {
  const { zone } = candidate;
  const profile: AudioZoneProfile = zone.profile ?? 'normal';
  const preset = AUDIO_ZONE_PRESETS[profile];
  const lowpassHz = zone.lowpass_hz ?? preset.lowpassHz;
  const hasWet = zone.wet !== undefined;
  let reverb = preset.reverb;
  let wet = preset.wet;
  let echoWet = preset.echoWet;
  if (hasWet) {
    if (profile === 'echo') {
      echoWet = zone.wet!;
    } else {
      wet = zone.wet!;
      if (profile === 'normal' && wet > 0) reverb = 'room';
    }
  }
  return {
    zoneId: candidate.id,
    profile,
    gain: zone.gain ?? 1,
    fadeS: zone.fade_s ?? DEFAULT_AUDIO_ZONE_FADE_S,
    highpassHz: preset.highpassHz,
    lowpassHz,
    shelfDb: preset.shelfDb,
    shelfHz: preset.shelfHz,
    wet,
    reverb,
    echoWet,
  };
}

/**
 * Evaluates which zones contain `point` and resolves the winning effect per audio category.
 * When `bypass` is true, `activeIds` and `primaryId` still reflect physical containment while
 * `byCategory` returns `NORMAL_ZONE_EFFECT` for every category.
 */
export function evaluateAudioZones(
  point: Readonly<Vec3Tuple>,
  candidates: readonly AudioZoneCandidate[],
  previouslyActive?: ReadonlySet<string>,
  bypass = false,
): AudioZoneEvaluation {
  const inside: AudioZoneCandidate[] = [];
  for (const candidate of candidates) {
    const margin = previouslyActive?.has(candidate.id) ? AUDIO_ZONE_HYSTERESIS_M : 0;
    if (pointInShape(point, candidate.shape, candidate.scale, candidate.pos, candidate.rot, margin)) {
      inside.push(candidate);
    }
  }
  if (inside.length > 1) inside.sort(compareCandidates);
  const activeIds = inside.map((c) => c.id);
  const primaryId = activeIds[0] ?? null;
  const byCategory = {} as Record<AudioBusCategory, ResolvedZoneEffect>;
  for (const cat of AUDIO_BUS_CATEGORIES) {
    if (bypass || inside.length === 0) {
      byCategory[cat] = NORMAL_ZONE_EFFECT;
      continue;
    }
    const winner = inside.find((c) => targetsCategory(c.zone, cat));
    byCategory[cat] = winner ? resolveEffect(winner) : NORMAL_ZONE_EFFECT;
  }
  const micZone = inside.find((c) => c.zone.mute_mic !== undefined);
  const micMuted = !bypass && micZone?.zone.mute_mic === true;
  return { activeIds, primaryId, byCategory, micMuted };
}

/** Summarizes the highest-priority audio zone containing `point` for `world_get` / scripts. */
export function describePlayerAudioZone(point: Readonly<Vec3Tuple>, entities: Iterable<WorldEntity>): PlayerAudioZoneSummary | undefined {
  const candidates: AudioZoneCandidate[] = [];
  for (const entity of entities) {
    if (!entity.audio_zone || !entity.shape) continue;
    const scale = entity.scale ?? 1;
    candidates.push({
      id: entity.id,
      ...(entity.label ? { label: entity.label.text } : {}),
      zone: entity.audio_zone,
      shape: entity.shape,
      scale,
      pos: entity.pos,
      rot: entity.rot,
      volume: shapeVolume(entity.shape, scale),
    });
  }
  if (candidates.length === 0) return undefined;
  const inside = candidates.filter((c) => pointInShape(point, c.shape, c.scale, c.pos, c.rot));
  if (inside.length === 0) return undefined;
  if (inside.length > 1) inside.sort(compareCandidates);
  const primary = inside[0];
  const micMuted = inside.find((c) => c.zone.mute_mic !== undefined)?.zone.mute_mic === true;
  return {
    id: primary.id,
    ...(primary.label !== undefined ? { label: primary.label } : {}),
    profile: primary.zone.profile ?? 'normal',
    gain: primary.zone.gain ?? 1,
    targets: primary.zone.targets ? [...primary.zone.targets] : ['all'],
    active_ids: inside.map((c) => c.id),
    ...(micMuted ? { mute_mic: true } : {}),
  };
}
