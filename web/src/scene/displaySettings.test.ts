import { describe, expect, it, vi } from 'vitest';
import {
  DISPLAY_PRESETS,
  changeDisplaySetting,
  defaultDisplaySettings,
  displaySettingsStore,
  flatPixelRatioFor,
  foveationLevelFor,
  labelPxFor,
  parseDisplaySettings,
  presetOfDisplay,
  resolveGraphicsProfile,
  shareTierFor,
  uiLodBiasFor,
  worldCurveSegmentsFor,
  worldTexturePxFor,
} from './displaySettings.ts';
import { GRAPHICS_PROFILES } from './graphicsProfile.ts';

describe('displaySettings', () => {
  it('defaults PC to quality and standalone Steam Frame to performance', () => {
    expect(defaultDisplaySettings('full')).toEqual(DISPLAY_PRESETS.quality);
    expect(defaultDisplaySettings('steam-frame')).toEqual(DISPLAY_PRESETS.performance);
    expect(presetOfDisplay(DISPLAY_PRESETS.quality)).toBe('quality');
    expect(presetOfDisplay(DISPLAY_PRESETS.max)).toBe('max');
    expect(presetOfDisplay({ ...DISPLAY_PRESETS.quality, anisotropy: '8' })).toBe('custom');
  });

  it('parses valid values, clamps sharpness, and falls back safely on bad JSON or unknown enums', () => {
    expect(parseDisplaySettings('not json', 'full')).toEqual(DISPLAY_PRESETS.quality);
    const parsed = parseDisplaySettings(
      JSON.stringify({
        eyeResolution: '1.5x',
        anisotropy: '99',
        screenSharpness: 140,
        autoReduce: true,
        skyQuality: 'live',
      }),
      'full',
    );
    expect(parsed.eyeResolution).toBe('1.5x');
    expect(parsed.anisotropy).toBe('16');
    expect(parsed.screenSharpness).toBe(100);
    expect(parsed.autoReduce).toBe(true);
    expect(parsed.skyQuality).toBe('live');

    expect(parseDisplaySettings(JSON.stringify({ screenSharpness: -20 }), 'full').screenSharpness).toBe(0);
    expect(parseDisplaySettings(JSON.stringify({ autoReduce: 'yes' }), 'full').autoReduce).toBe(false);
  });

  it('changes single fields, applies presets, and ignores invalid values', () => {
    const start = defaultDisplaySettings('full');
    expect(changeDisplaySetting(start, 'preset', 'max', 'full')).toEqual(DISPLAY_PRESETS.max);
    expect(changeDisplaySetting(start, 'preset', 'unknown', 'full')).toEqual(start);
    expect(changeDisplaySetting(start, 'anisotropy', '8', 'full').anisotropy).toBe('8');
    expect(changeDisplaySetting(start, 'anisotropy', '3', 'full').anisotropy).toBe('16');
    expect(changeDisplaySetting(start, 'screenSharpness', '72.6', 'full').screenSharpness).toBe(73);
    expect(changeDisplaySetting(start, 'screenSharpness', '', 'full').screenSharpness).toBe(50);
    expect(changeDisplaySetting(start, 'autoReduce', 'on', 'full').autoReduce).toBe(true);
    expect(changeDisplaySetting(start, 'autoReduce', 'off', 'full').autoReduce).toBe(false);
    expect(changeDisplaySetting(DISPLAY_PRESETS.max, 'reset', 'run', 'steam-frame')).toEqual(DISPLAY_PRESETS.performance);
  });

  it('resolves GraphicsProfile and lets URL ?eye= override eyeResolution', () => {
    const resolved = resolveGraphicsProfile(GRAPHICS_PROFILES.full, DISPLAY_PRESETS.max);
    expect(resolved).toMatchObject({
      id: 'full',
      eyeWidthPx: null,
      maxEyeWidthPx: null,
      eyeScale: 1.25,
      bakeSkies: false,
      foveation: 0,
      maxAnisotropy: 16,
      screenSharpness: 0.55,
      screenFilter: 'rgss',
      distanceSharpness: 'high',
      antiAliasing: 'high',
      worldDetail: 'high',
      shareTier: 0,
    });

    const capped = resolveGraphicsProfile(GRAPHICS_PROFILES.full, DISPLAY_PRESETS.balanced);
    expect(capped).toMatchObject({
      maxEyeWidthPx: 2688,
      eyeScale: 1,
      bakeSkies: true,
      skyFacePx: 2048,
      maxAnisotropy: 8,
      screenFilter: 'fast',
      shareTier: 2,
    });

    const urlFull = resolveGraphicsProfile(GRAPHICS_PROFILES.full, DISPLAY_PRESETS.balanced, '?eye=full');
    expect(urlFull).toMatchObject({ eyeWidthPx: null, maxEyeWidthPx: null, eyeScale: 1 });

    const urlPx = resolveGraphicsProfile(GRAPHICS_PROFILES.full, DISPLAY_PRESETS.max, '?eye=2400');
    expect(urlPx).toMatchObject({ eyeWidthPx: 2400, maxEyeWidthPx: null, eyeScale: 1 });
    expect(resolveGraphicsProfile(GRAPHICS_PROFILES.full, DISPLAY_PRESETS.max, '?eye=500').eyeWidthPx).toBe(1440);
  });

  it('maps quality tiers and flat pixel ratios', () => {
    expect([uiLodBiasFor('high'), uiLodBiasFor('normal'), uiLodBiasFor('soft')]).toEqual([-0.65, -0.25, 0]);
    expect([worldTexturePxFor('high'), worldTexturePxFor('normal'), worldTexturePxFor('low')]).toEqual([4096, 2048, 1024]);
    expect([worldCurveSegmentsFor('high'), worldCurveSegmentsFor('normal'), worldCurveSegmentsFor('low')]).toEqual([48, 32, 20]);
    expect([labelPxFor('high'), labelPxFor('normal'), labelPxFor('low')]).toEqual([72, 56, 40]);
    expect([foveationLevelFor('off'), foveationLevelFor('low'), foveationLevelFor('medium'), foveationLevelFor('high')]).toEqual([0, 0.33, 0.66, 1]);
    expect([shareTierFor('2160p60'), shareTierFor('1440p60'), shareTierFor('1080p60'), shareTierFor('1080p30'), shareTierFor('720p30')]).toEqual([0, 1, 2, 3, 4]);
    expect(flatPixelRatioFor('1.5x', 2)).toBe(3);
    expect(flatPixelRatioFor('1.25x', 2)).toBe(2.5);
    expect(flatPixelRatioFor('native', 2.5)).toBe(2.5);
    expect(flatPixelRatioFor('2688', 2.5)).toBe(2);
  });

  it('notifies only when settings actually change in displaySettingsStore', () => {
    const apply = vi.fn();
    const store = displaySettingsStore('', 'full', apply);
    expect(store.preset()).toBe('quality');
    store.set('anisotropy', '16');
    expect(apply).not.toHaveBeenCalled();
    store.set('anisotropy', '8');
    expect(apply).toHaveBeenCalledTimes(1);
    expect(store.preset()).toBe('custom');
    store.reset();
    expect(apply).toHaveBeenCalledTimes(2);
    expect(store.preset()).toBe('quality');
  });
});
