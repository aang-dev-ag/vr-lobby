/**
 * Per-player visual quality, distance sharpness, anti-aliasing, and shared-screen streaming
 * settings. Kept locally in each player's browser; never synced to the friend.
 */
import type { GraphicsProfile, GraphicsProfileId } from './graphicsProfile.ts';

export const DISPLAY_SETTINGS_KEY = 'vr-lobby.display';

export type SelectablePreset = 'max' | 'quality' | 'balanced' | 'performance';
export type QualityPreset = SelectablePreset | 'custom';
export type EyeResolutionChoice = 'native' | '1.25x' | '1.5x' | '2688' | '2160' | '1728';
export type DistanceSharpness = 'high' | 'normal' | 'soft';
export type AnisotropyChoice = '16' | '8' | '4' | '1';
export type AntiAliasingChoice = 'high' | 'standard' | 'off';
export type FoveationChoice = 'off' | 'low' | 'medium' | 'high';
export type SkyQualityChoice = 'live' | 'baked-4k' | 'baked-2k' | 'baked-1536';
export type WorldDetailChoice = 'high' | 'normal' | 'low';
export type ScreenFilterChoice = 'rgss' | 'fast';
export type ReceiveQualityChoice = '2160p60' | '1440p60' | '1080p60' | '1080p30' | '720p30';
export type SendBitrateChoice = 'max' | 'high' | 'standard';

export interface DisplaySettings {
  eyeResolution: EyeResolutionChoice;
  distanceSharpness: DistanceSharpness;
  anisotropy: AnisotropyChoice;
  antiAliasing: AntiAliasingChoice;
  foveation: FoveationChoice;
  skyQuality: SkyQualityChoice;
  worldDetail: WorldDetailChoice;
  screenFilter: ScreenFilterChoice;
  /** 0..100 (%). */
  screenSharpness: number;
  receiveQuality: ReceiveQualityChoice;
  /** Step down friend's shared screen automatically if FPS drops. */
  autoReduce: boolean;
  sendBitrate: SendBitrateChoice;
}

const CHOICES = {
  eyeResolution: ['native', '1.25x', '1.5x', '2688', '2160', '1728'],
  distanceSharpness: ['high', 'normal', 'soft'],
  anisotropy: ['16', '8', '4', '1'],
  antiAliasing: ['high', 'standard', 'off'],
  foveation: ['off', 'low', 'medium', 'high'],
  skyQuality: ['live', 'baked-4k', 'baked-2k', 'baked-1536'],
  worldDetail: ['high', 'normal', 'low'],
  screenFilter: ['rgss', 'fast'],
  receiveQuality: ['2160p60', '1440p60', '1080p60', '1080p30', '720p30'],
  sendBitrate: ['max', 'high', 'standard'],
} as const;

const PRESET_IDS: readonly SelectablePreset[] = ['max', 'quality', 'balanced', 'performance'];

export const DISPLAY_PRESETS: Record<SelectablePreset, Readonly<DisplaySettings>> = {
  max: {
    eyeResolution: '1.25x',
    distanceSharpness: 'high',
    anisotropy: '16',
    antiAliasing: 'high',
    foveation: 'off',
    skyQuality: 'live',
    worldDetail: 'high',
    screenFilter: 'rgss',
    screenSharpness: 55,
    receiveQuality: '2160p60',
    autoReduce: false,
    sendBitrate: 'max',
  },
  // Default on PC (`full`): keeps skies baked at 2K so headless perf gate passes, while live/4K are one click away.
  quality: {
    eyeResolution: 'native',
    distanceSharpness: 'high',
    anisotropy: '16',
    antiAliasing: 'high',
    foveation: 'off',
    skyQuality: 'baked-2k',
    worldDetail: 'high',
    screenFilter: 'rgss',
    screenSharpness: 50,
    receiveQuality: '2160p60',
    autoReduce: false,
    sendBitrate: 'max',
  },
  // Calibrated RTX 3060 reference profile.
  balanced: {
    eyeResolution: '2688',
    distanceSharpness: 'normal',
    anisotropy: '8',
    antiAliasing: 'standard',
    foveation: 'off',
    skyQuality: 'baked-2k',
    worldDetail: 'normal',
    screenFilter: 'fast',
    screenSharpness: 45,
    receiveQuality: '1080p60',
    autoReduce: true,
    sendBitrate: 'high',
  },
  // Default on standalone Steam Frame (`steam-frame`).
  performance: {
    eyeResolution: '1728',
    distanceSharpness: 'soft',
    anisotropy: '4',
    antiAliasing: 'off',
    foveation: 'high',
    skyQuality: 'baked-1536',
    worldDetail: 'low',
    screenFilter: 'fast',
    screenSharpness: 30,
    receiveQuality: '720p30',
    autoReduce: true,
    sendBitrate: 'standard',
  },
};

const clampSharpness = (v: number): number => Math.max(0, Math.min(100, Math.round(v)));

export function defaultDisplaySettings(profileId: GraphicsProfileId): DisplaySettings {
  return { ...DISPLAY_PRESETS[profileId === 'steam-frame' ? 'performance' : 'quality'] };
}

export function parseDisplaySettings(stored: string, profileId: GraphicsProfileId): DisplaySettings {
  const base = defaultDisplaySettings(profileId);
  let raw: Record<string, unknown> = {};
  try {
    const value: unknown = JSON.parse(stored);
    if (value && typeof value === 'object') raw = value as Record<string, unknown>;
  } catch {
    // nothing stored yet, or not valid JSON
  }
  const out: Record<string, unknown> = { ...base };
  for (const [key, allowed] of Object.entries(CHOICES)) {
    if ((allowed as readonly unknown[]).includes(raw[key])) out[key] = raw[key];
  }
  if (typeof raw.screenSharpness === 'number' && Number.isFinite(raw.screenSharpness)) {
    out.screenSharpness = clampSharpness(raw.screenSharpness);
  }
  if (typeof raw.autoReduce === 'boolean') out.autoReduce = raw.autoReduce;
  return out as unknown as DisplaySettings;
}

export function sameDisplaySettings(a: Readonly<DisplaySettings>, b: Readonly<DisplaySettings>): boolean {
  return (
    a.eyeResolution === b.eyeResolution &&
    a.distanceSharpness === b.distanceSharpness &&
    a.anisotropy === b.anisotropy &&
    a.antiAliasing === b.antiAliasing &&
    a.foveation === b.foveation &&
    a.skyQuality === b.skyQuality &&
    a.worldDetail === b.worldDetail &&
    a.screenFilter === b.screenFilter &&
    a.screenSharpness === b.screenSharpness &&
    a.receiveQuality === b.receiveQuality &&
    a.autoReduce === b.autoReduce &&
    a.sendBitrate === b.sendBitrate
  );
}

export function presetOfDisplay(settings: Readonly<DisplaySettings>): QualityPreset {
  for (const id of PRESET_IDS) {
    if (sameDisplaySettings(settings, DISPLAY_PRESETS[id])) return id;
  }
  return 'custom';
}

export function changeDisplaySetting(
  current: Readonly<DisplaySettings>,
  key: string,
  value: string,
  profileId: GraphicsProfileId,
): DisplaySettings {
  if (key === 'preset') {
    return PRESET_IDS.includes(value as SelectablePreset)
      ? { ...DISPLAY_PRESETS[value as SelectablePreset] }
      : { ...current };
  }
  if (key === 'reset') return defaultDisplaySettings(profileId);
  if (key === 'screenSharpness') {
    const n = Number(value);
    return value.trim() !== '' && Number.isFinite(n)
      ? { ...current, screenSharpness: clampSharpness(n) }
      : { ...current };
  }
  if (key === 'autoReduce') {
    if (value === 'on' || value === 'true') return { ...current, autoReduce: true };
    if (value === 'off' || value === 'false') return { ...current, autoReduce: false };
    return { ...current };
  }
  if (Object.hasOwn(CHOICES, key)) {
    const allowed = CHOICES[key as keyof typeof CHOICES] as readonly string[];
    if (allowed.includes(value)) return { ...current, [key]: value };
  }
  return { ...current };
}

export function uiLodBiasFor(d: DistanceSharpness): number {
  return d === 'high' ? -0.65 : d === 'normal' ? -0.25 : 0;
}

export function worldTexturePxFor(d: WorldDetailChoice): number {
  return d === 'high' ? 4096 : d === 'normal' ? 2048 : 1024;
}

export function worldCurveSegmentsFor(d: WorldDetailChoice): number {
  return d === 'high' ? 48 : d === 'normal' ? 32 : 20;
}

export function labelPxFor(d: WorldDetailChoice): number {
  return d === 'high' ? 72 : d === 'normal' ? 56 : 40;
}

export function foveationLevelFor(f: FoveationChoice): number {
  return f === 'off' ? 0 : f === 'low' ? 0.33 : f === 'medium' ? 0.66 : 1;
}

export function shareTierFor(q: ReceiveQualityChoice): number {
  switch (q) {
    case '2160p60': return 0;
    case '1440p60': return 1;
    case '1080p60': return 2;
    case '1080p30': return 3;
    case '720p30': return 4;
  }
}

export function flatPixelRatioFor(eye: EyeResolutionChoice, dpr: number): number {
  const safe = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  if (eye === '1.5x') return Math.min(3, safe * 1.5);
  if (eye === '1.25x') return Math.min(3, safe * 1.25);
  if (eye === 'native') return Math.min(3, safe);
  return Math.min(2, safe);
}

function eyeTargetOf(eye: EyeResolutionChoice): { eyeWidthPx: number | null; maxEyeWidthPx: number | null; eyeScale: number } {
  switch (eye) {
    case '1.25x': return { eyeWidthPx: null, maxEyeWidthPx: null, eyeScale: 1.25 };
    case '1.5x': return { eyeWidthPx: null, maxEyeWidthPx: null, eyeScale: 1.5 };
    case '2688': return { eyeWidthPx: null, maxEyeWidthPx: 2688, eyeScale: 1 };
    case '2160': return { eyeWidthPx: null, maxEyeWidthPx: 2160, eyeScale: 1 };
    case '1728': return { eyeWidthPx: 1728, maxEyeWidthPx: null, eyeScale: 1 };
    default: return { eyeWidthPx: null, maxEyeWidthPx: null, eyeScale: 1 };
  }
}

function skyTargetOf(sky: SkyQualityChoice): { bakeSkies: boolean; skyFacePx: number } {
  switch (sky) {
    case 'live': return { bakeSkies: false, skyFacePx: 2048 };
    case 'baked-4k': return { bakeSkies: true, skyFacePx: 4096 };
    case 'baked-1536': return { bakeSkies: true, skyFacePx: 1536 };
    default: return { bakeSkies: true, skyFacePx: 2048 };
  }
}

/** Combines the detected hardware base profile, per-player settings, and any URL `?eye=` override. */
export function resolveGraphicsProfile(
  base: GraphicsProfile,
  settings: Readonly<DisplaySettings>,
  search = '',
): GraphicsProfile {
  let eye = eyeTargetOf(settings.eyeResolution);
  const eyeParam = new URLSearchParams(search).get('eye');
  if (eyeParam === 'full' || eyeParam === 'native') {
    eye = { eyeWidthPx: null, maxEyeWidthPx: null, eyeScale: 1 };
  } else if (eyeParam !== null && eyeParam.trim() !== '') {
    const parsed = Number(eyeParam);
    if (Number.isFinite(parsed) && parsed > 0) {
      eye = { eyeWidthPx: Math.round(Math.min(4096, Math.max(1440, parsed))), maxEyeWidthPx: null, eyeScale: 1 };
    }
  }
  const sky = skyTargetOf(settings.skyQuality);
  return {
    id: base.id,
    eyeWidthPx: eye.eyeWidthPx,
    maxEyeWidthPx: eye.maxEyeWidthPx,
    eyeScale: eye.eyeScale,
    bakeSkies: sky.bakeSkies,
    skyFacePx: sky.skyFacePx,
    foveation: foveationLevelFor(settings.foveation),
    maxAnisotropy: Number(settings.anisotropy),
    screenSharpness: clampSharpness(settings.screenSharpness) / 100,
    screenFilter: settings.screenFilter,
    distanceSharpness: settings.distanceSharpness,
    antiAliasing: settings.antiAliasing,
    worldDetail: settings.worldDetail,
    shareTier: shareTierFor(settings.receiveQuality),
  };
}

export function displaySettingsStore(
  stored: string,
  profileId: GraphicsProfileId,
  apply: (settings: DisplaySettings) => void,
): {
  readonly settings: DisplaySettings;
  set(key: string, value: string): void;
  reset(): void;
  preset(): QualityPreset;
} {
  let settings = parseDisplaySettings(stored, profileId);
  return {
    get settings() {
      return settings;
    },
    set(key, value) {
      const next = changeDisplaySetting(settings, key, value, profileId);
      if (sameDisplaySettings(next, settings)) return;
      settings = next;
      apply(settings);
    },
    reset() {
      const next = defaultDisplaySettings(profileId);
      if (sameDisplaySettings(next, settings)) return;
      settings = next;
      apply(settings);
    },
    preset() {
      return presetOfDisplay(settings);
    },
  };
}
