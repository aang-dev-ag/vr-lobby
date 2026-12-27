/**
 * How the lobby is drawn on this machine. `full` is the PC path; `steam-frame` is for the headset
 * rendering by itself in its own browser, where a mobile GPU has to fill both eyes.
 */
export type GraphicsProfileId = 'full' | 'steam-frame';

export interface GraphicsProfile {
  readonly id: GraphicsProfileId;
  /** Per-eye width (px) to ask WebXR for, or null to take the browser's default. */
  readonly eyeWidthPx: number | null;
  /** Draw costly skies once into a cube map (still picture) instead of per pixel every frame. */
  readonly bakeSkies: boolean;
  /** Where the friend's shared screen starts in SHARE_TIERS; it steps down by itself if needed. */
  readonly shareTier: number;
}

export const GRAPHICS_PROFILES: Record<GraphicsProfileId, GraphicsProfile> = {
  full: { id: 'full', eyeWidthPx: null, bakeSkies: false, shareTier: 0 },
  // 1728 is Valve's per-eye baseline for the Frame; its browser was measured defaulting to 1440.
  'steam-frame': { id: 'steam-frame', eyeWidthPx: 1728, bakeSkies: true, shareTier: 1 },
};

/**
 * Picks the profile from the GPU name. `?gfx=frame` / `?gfx=full` overrides it. A Frame that is
 * only streaming from a PC runs the page on the PC, so it correctly gets `full`.
 */
export function chooseGraphicsProfile(env: {
  search: string;
  userAgent: string;
  gpu: string;
}): GraphicsProfile {
  const forced = new URLSearchParams(env.search).get('gfx');
  if (forced === 'frame') return GRAPHICS_PROFILES['steam-frame'];
  if (forced === 'full') return GRAPHICS_PROFILES.full;
  const linux = /Linux/.test(env.userAgent) && !/Android/.test(env.userAgent);
  return linux && /adreno|turnip/i.test(env.gpu) ? GRAPHICS_PROFILES['steam-frame'] : GRAPHICS_PROFILES.full;
}

/** The real GPU name where the browser gives it, else ''. */
export function readGpuName(gl: Pick<WebGL2RenderingContext, 'getExtension' | 'getParameter'>): string {
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  return info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL) ?? '') : '';
}

/** WebXR framebuffer scale that turns the browser's default eye width into `targetPx`. */
export function framebufferScaleFor(targetPx: number, defaultEyePx: number): number {
  if (!(defaultEyePx > 0)) return 1;
  return Math.min(1.5, Math.max(0.5, targetPx / defaultEyePx));
}
