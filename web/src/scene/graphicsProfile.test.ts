import { describe, expect, it } from 'vitest';
import {
  GRAPHICS_PROFILES,
  chooseGraphicsProfile,
  framebufferScaleFor,
  profileFramebufferScale,
  readGpuName,
} from './graphicsProfile.ts';

const LINUX = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/157.0.0.0 Safari/537.36';
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/159.0.0.0 Safari/537.36';
const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Quest 3) AppleWebKit/537.36 Chrome/150.0.0.0 Safari/537.36';
const FRAME_GPU = 'ANGLE (Qualcomm, zink Vulkan 1.4 (Turnip Adreno (TM) 750), OpenGL 4.6)';

describe('graphics profile', () => {
  it('recognises the headset by its GPU, not by the reduced user agent', () => {
    expect(chooseGraphicsProfile({ search: '', userAgent: LINUX, gpu: FRAME_GPU }).id).toBe('steam-frame');
  });

  it('leaves PCs (also when streaming to a Frame), Linux desktops and Android alone', () => {
    const pc = 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4080 Direct3D11 vs_5_0 ps_5_0, D3D11)';
    expect(chooseGraphicsProfile({ search: '', userAgent: WINDOWS, gpu: pc }).id).toBe('full');
    expect(chooseGraphicsProfile({ search: '', userAgent: LINUX, gpu: 'Mesa Intel(R) Graphics' }).id).toBe('full');
    expect(chooseGraphicsProfile({ search: '', userAgent: ANDROID, gpu: 'Adreno (TM) 740' }).id).toBe('full');
    expect(chooseGraphicsProfile({ search: '', userAgent: LINUX, gpu: '' }).id).toBe('full');
  });

  it('can be forced either way from the address', () => {
    expect(chooseGraphicsProfile({ search: '?gfx=frame', userAgent: WINDOWS, gpu: '' }).id).toBe('steam-frame');
    expect(chooseGraphicsProfile({ search: '?gfx=full', userAgent: LINUX, gpu: FRAME_GPU }).id).toBe('full');
  });

  it('reads no GPU name when the browser hides it', () => {
    expect(readGpuName({ getExtension: () => null, getParameter: () => 'x' })).toBe('');
  });

  it('scales the default eye buffer to the target within sane limits', () => {
    expect(framebufferScaleFor(1728, 1440)).toBeCloseTo(1.2);
    expect(framebufferScaleFor(1728, 1728)).toBe(1);
    expect(framebufferScaleFor(1728, 100)).toBe(1.5);
    expect(framebufferScaleFor(1728, 0)).toBe(1);
  });

  it('calibrates PC eye cap to 2688 px, disables PC foveation, and supports ?eye= overrides', () => {
    expect(GRAPHICS_PROFILES.full).toMatchObject({
      maxEyeWidthPx: 2688,
      bakeSkies: true,
      foveation: 0,
      maxAnisotropy: 8,
    });
    expect(GRAPHICS_PROFILES.full.screenSharpness).toBeGreaterThan(0);
    expect(profileFramebufferScale(GRAPHICS_PROFILES.full, 3036)).toBeCloseTo(2688 / 3036);
    expect(profileFramebufferScale(GRAPHICS_PROFILES.full, 2480)).toBe(1);
    expect(GRAPHICS_PROFILES['steam-frame']).toMatchObject({
      eyeWidthPx: 1728,
      foveation: 1,
      maxAnisotropy: 4,
    });
    expect(profileFramebufferScale(GRAPHICS_PROFILES['steam-frame'], 1440)).toBeCloseTo(1.2);
    expect(profileFramebufferScale(GRAPHICS_PROFILES['steam-frame'], 1728)).toBe(1);

    expect(chooseGraphicsProfile({ search: '?eye=full', userAgent: WINDOWS, gpu: '' })).toMatchObject({
      id: 'full',
      eyeWidthPx: null,
      maxEyeWidthPx: null,
    });
    expect(chooseGraphicsProfile({ search: '?eye=native', userAgent: WINDOWS, gpu: '' })).toMatchObject({
      id: 'full',
      eyeWidthPx: null,
      maxEyeWidthPx: null,
    });
    expect(chooseGraphicsProfile({ search: '?eye=2480', userAgent: WINDOWS, gpu: '' })).toMatchObject({
      id: 'full',
      eyeWidthPx: 2480,
      maxEyeWidthPx: null,
    });
    expect(chooseGraphicsProfile({ search: '?eye=500', userAgent: WINDOWS, gpu: '' })).toMatchObject({
      id: 'full',
      eyeWidthPx: 1440,
      maxEyeWidthPx: null,
    });

    const capped = { eyeWidthPx: null, maxEyeWidthPx: 2160 };
    expect(profileFramebufferScale(capped, 3036)).toBeCloseTo(2160 / 3036);
    expect(profileFramebufferScale(capped, 1800)).toBe(1);
    expect(profileFramebufferScale(capped, 2160)).toBe(1);
    expect(profileFramebufferScale(capped, 6000)).toBe(0.5);
    expect(profileFramebufferScale(capped, 0)).toBe(1);

    expect(profileFramebufferScale({ eyeWidthPx: null, maxEyeWidthPx: null, eyeScale: 1.25 }, 2480)).toBe(1.25);
    expect(profileFramebufferScale({ eyeWidthPx: null, maxEyeWidthPx: null, eyeScale: 1.8 }, 2480)).toBe(1.5);
    expect(profileFramebufferScale({ eyeWidthPx: null, maxEyeWidthPx: null, eyeScale: 1.8 }, 2480, 2)).toBe(1.8);
    expect(profileFramebufferScale({ eyeWidthPx: null, maxEyeWidthPx: 2688, eyeScale: 1.25 }, 3000)).toBeCloseTo(2688 / 3000);
    expect(framebufferScaleFor(4000, 2000, 2)).toBe(2);
  });
});
