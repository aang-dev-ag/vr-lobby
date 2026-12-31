/**
 * How the lobby is drawn on this machine. `full` is the PC path; `steam-frame` is for the headset
 * rendering by itself in its own browser, where a mobile GPU has to fill both eyes.
 */
export type GraphicsProfileId = 'full' | 'steam-frame';

export interface GraphicsProfile {
  readonly id: GraphicsProfileId;
  /** Per-eye width (px) to ask WebXR for (up or down), or null to leave smaller buffers alone. */
  readonly eyeWidthPx: number | null;
  /** Upper cap on per-eye width (px) when WebXR/SteamVR supersampling asks for more, or null for no cap. */
  readonly maxEyeWidthPx: number | null;
  /** Optional relative WebXR framebuffer scale multiplier when eyeWidthPx and maxEyeWidthPx are null. */
  readonly eyeScale?: number;
  /** Draw costly skies once into a cube map (still picture) instead of per pixel every frame. */
  readonly bakeSkies: boolean;
  /** Cube face width (px) when baking skies. */
  readonly skyFacePx: number;
  /** WebXR fixed foveation level (0 = none, 1 = maximum). */
  readonly foveation: number;
  /** Upper cap on anisotropic filtering for virtual screens. */
  readonly maxAnisotropy: number;
  /** Mild CAS sharpening strength (0..1) applied to virtual screens. */
  readonly screenSharpness: number;
  /** Screen shader filter mode: fast 5-tap CAS or 4-tap linear-light RGSS + CAS. */
  readonly screenFilter?: 'fast' | 'rgss';
  /** Distance sharpness preference for UI mipmap LOD bias. */
  readonly distanceSharpness?: 'high' | 'normal' | 'soft';
  /** Anti-aliasing quality preference for grid smoothing and cutout alpha-to-coverage. */
  readonly antiAliasing?: 'high' | 'standard' | 'off';
  /** 3D world geometry, texture, and label detail preference. */
  readonly worldDetail?: 'high' | 'normal' | 'low';
  /** Where the friend's shared screen starts in SHARE_TIERS; it steps down by itself if needed. */
  readonly shareTier: number;
}

export const GRAPHICS_PROFILES: Record<GraphicsProfileId, GraphicsProfile> = {
  full: {
    id: 'full',
    eyeWidthPx: null,
    maxEyeWidthPx: 2688,
    bakeSkies: true,
    skyFacePx: 2048,
    foveation: 0,
    maxAnisotropy: 8,
    screenSharpness: 0.45,
    shareTier: 0,
  },
  // 1728 is Valve's per-eye baseline for the Frame; its browser was measured defaulting to 1440.
  'steam-frame': {
    id: 'steam-frame',
    eyeWidthPx: 1728,
    maxEyeWidthPx: null,
    bakeSkies: true,
    skyFacePx: 1536,
    foveation: 1,
    maxAnisotropy: 4,
    screenSharpness: 0.3,
    shareTier: 1,
  },
};

/**
 * Picks the profile from the GPU name. `?gfx=frame` / `?gfx=full` overrides it, and `?eye=full`
 * (`native`) or `?eye=<px>` overrides the eye-width target/cap. A Frame that is only streaming
 * from a PC runs the page on the PC, so it correctly gets `full`.
 */
export function chooseGraphicsProfile(env: {
  search: string;
  userAgent: string;
  gpu: string;
}): GraphicsProfile {
  const params = new URLSearchParams(env.search);
  const forced = params.get('gfx');
  const linux = /Linux/.test(env.userAgent) && !/Android/.test(env.userAgent);
  const base =
    forced === 'frame'
      ? GRAPHICS_PROFILES['steam-frame']
      : forced === 'full'
        ? GRAPHICS_PROFILES.full
        : linux && /adreno|turnip/i.test(env.gpu)
          ? GRAPHICS_PROFILES['steam-frame']
          : GRAPHICS_PROFILES.full;
  const eye = params.get('eye');
  if (eye === 'full' || eye === 'native') return { ...base, eyeWidthPx: null, maxEyeWidthPx: null };
  if (eye !== null && eye.trim() !== '') {
    const parsed = Number(eye);
    if (Number.isFinite(parsed) && parsed > 0) {
      return { ...base, eyeWidthPx: Math.round(Math.min(4096, Math.max(1440, parsed))), maxEyeWidthPx: null };
    }
  }
  return base;
}

/** The real GPU name where the browser gives it, else ''. */
export function readGpuName(gl: Pick<WebGL2RenderingContext, 'getExtension' | 'getParameter'>): string {
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  return info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL) ?? '') : '';
}

/** WebXR framebuffer scale that turns the browser's default eye width into `targetPx`. */
export function framebufferScaleFor(targetPx: number, defaultEyePx: number, maxScale = 1.5): number {
  if (!(defaultEyePx > 0)) return 1;
  return Math.min(maxScale, Math.max(0.5, targetPx / defaultEyePx));
}

/** WebXR framebuffer scale for a profile given the browser's default per-eye width. */
export function profileFramebufferScale(
  profile: Pick<GraphicsProfile, 'eyeWidthPx' | 'maxEyeWidthPx' | 'eyeScale'>,
  defaultEyePx: number,
  maxScale = 1.5,
): number {
  if (!(defaultEyePx > 0)) return 1;
  if (profile.eyeWidthPx !== null) return framebufferScaleFor(profile.eyeWidthPx, defaultEyePx, maxScale);
  if (profile.maxEyeWidthPx !== null && defaultEyePx > profile.maxEyeWidthPx) {
    return framebufferScaleFor(profile.maxEyeWidthPx, defaultEyePx, maxScale);
  }
  if (profile.eyeScale !== undefined && Number.isFinite(profile.eyeScale) && profile.eyeScale !== 1) {
    return Math.min(maxScale, Math.max(0.5, profile.eyeScale));
  }
  return 1;
}
