/**
 * How much shared-screen video a viewer can take. Browsers copy every video frame onto the GPU on
 * the thread that also draws the lobby, so its size decides how badly a share hurts frame rate.
 */
export interface ScreenLimits {
  maxPixels: number;
  maxFps: number;
}

/**
 * Best first. All entries stay within protocol v2 `screen_limits` bounds (`64_000..16_000_000` px,
 * `1..120` fps), so N-1 builds accept them cleanly.
 */
export const SHARE_TIERS: readonly ScreenLimits[] = [
  { maxPixels: 3840 * 2160, maxFps: 60 },
  { maxPixels: 2560 * 1440, maxFps: 60 },
  { maxPixels: 1920 * 1080, maxFps: 60 },
  { maxPixels: 1920 * 1080, maxFps: 30 },
  { maxPixels: 1280 * 720, maxFps: 30 },
  { maxPixels: 1280 * 720, maxFps: 15 },
  { maxPixels: 960 * 540, maxFps: 15 },
];

/** Used until the viewer says otherwise (older builds never do). */
export const DEFAULT_SCREEN_LIMITS = SHARE_TIERS[0];

/** The most we send at 1080p30 of a screen we capture ourselves (standard profile). */
export const CAPTURE_BITRATE = 6_000_000;
/**
 * The same for a picture the lobby bridge forwards. It was encoded once already (by the Moonlight
 * host) and is encoded again for the friend, so at the capture's rate it arrives visibly softer.
 */
export const FORWARDED_BITRATE = 12_000_000;

export type ShareBitrateProfile = 'max' | 'high' | 'standard';

export const SHARE_BITRATE_PROFILES: Record<
  ShareBitrateProfile,
  { capture: number; forwarded: number; ceiling: number }
> = {
  max: { capture: 14_000_000, forwarded: 20_000_000, ceiling: 50_000_000 },
  high: { capture: 10_000_000, forwarded: 16_000_000, ceiling: 35_000_000 },
  standard: { capture: CAPTURE_BITRATE, forwarded: FORWARDED_BITRATE, ceiling: 20_000_000 },
};

const BASE_PIXELS = 1920 * 1080;

/** Sender settings that keep a `width` x `height` capture within the viewer's limits. */
export function encodingFor(
  width: number,
  height: number,
  limits: ScreenLimits,
  fullBitrate = CAPTURE_BITRATE,
  ceiling = 50_000_000,
): { scaleResolutionDownBy: number; maxFramerate: number; maxBitrate: number } {
  const scale = Math.max(1, Math.sqrt((width * height) / limits.maxPixels));
  const effectivePixels =
    width > 0 && height > 0 ? Math.min(width * height, limits.maxPixels) : limits.maxPixels;
  const share = Math.sqrt(effectivePixels / BASE_PIXELS);
  const fpsFactor = limits.maxFps > 30 ? Math.sqrt(limits.maxFps / 30) : 1;
  return {
    scaleResolutionDownBy: Number.isFinite(scale) ? scale : 1,
    maxFramerate: limits.maxFps,
    // Text needs its bits, so the rate scales with linear size and sqrt(fps) rather than pixel count.
    maxBitrate: Math.min(ceiling, Math.round(fullBitrate * share * fpsFactor)),
  };
}

const WINDOW_MS = 3000;
/** Losing more than this share of the usual frame rate counts as the video being too much. */
const SLOW_RATIO = 0.85;
const SLOW_WINDOWS = 2;
/** A gap this long is a paused or hidden page, not a slow one. */
const PAUSE_MS = 1000;
/** How long a smaller video is kept before a larger one is tried again. */
const RETRY_MS = 60_000;
/** Each try that fails doubles the wait, up to this. */
const MAX_RETRY_MS = 300_000;
/** A step down this soon after a try means the try failed. */
const TRIAL_MS = 30_000;

/**
 * Watches the viewer's own frame rate and steps the friend's video down when it drops clearly
 * below what it was without a share. Plenty besides the video drops frames (a page update, a heavy
 * room, another program), so a step is not for good: a larger video is tried again after a while,
 * and kept unless it costs frame rate itself. Failed tries come further apart, to limit see-sawing.
 */
export class ShareGovernor {
  private usualFps = 0;
  private windowStart: number | null = null;
  private lastFrame = 0;
  private frames = 0;
  private slowWindows = 0;
  private receiving = false;
  private inVR = false;
  /** When the limits last changed. */
  private changedAt = 0;
  private triedAt = -Infinity;
  private retryMs = RETRY_MS;
  private best: number;
  private tier: number;
  private autoAdapt: boolean;

  /** `best` is the tier this machine starts at; it is never exceeded. */
  constructor(best = 0, autoAdapt = true) {
    this.best = Math.max(0, Math.min(SHARE_TIERS.length - 1, best));
    this.tier = this.best;
    this.autoAdapt = autoAdapt;
  }

  get limits(): ScreenLimits {
    return SHARE_TIERS[this.tier];
  }

  /** Updates the starting tier and auto-adapt policy. True when `limits` changed. */
  setPolicy(best: number, autoAdapt: boolean): boolean {
    const prev = this.limits;
    this.best = Math.max(0, Math.min(SHARE_TIERS.length - 1, best));
    this.autoAdapt = autoAdapt;
    this.tier = this.best;
    this.retryMs = RETRY_MS;
    this.slowWindows = 0;
    this.restart();
    return this.limits !== prev;
  }

  /** Call once per rendered frame; true when `limits` just changed. */
  frame(nowMs: number, receiving: boolean, inVR: boolean): boolean {
    if (!this.autoAdapt) return false;
    if (inVR !== this.inVR) {
      // The page and the headset refresh at different rates.
      this.inVR = inVR;
      this.usualFps = 0;
      this.restart();
    }
    if (receiving !== this.receiving) {
      this.receiving = receiving;
      this.restart();
    }
    if (this.windowStart === null || nowMs - this.lastFrame > PAUSE_MS) {
      this.windowStart = this.lastFrame = nowMs;
      this.frames = 0;
      return false;
    }
    this.lastFrame = nowMs;
    this.frames++;
    const elapsed = nowMs - this.windowStart;
    if (elapsed < WINDOW_MS) return false;
    const fps = (this.frames * 1000) / elapsed;
    this.windowStart = nowMs;
    this.frames = 0;

    if (!receiving) {
      this.usualFps = fps;
      return false;
    }
    // Joined with the share already running: headsets run at 72 Hz or more.
    const usual = this.usualFps || (inVR ? 72 : 0);
    this.slowWindows = fps < usual * SLOW_RATIO ? this.slowWindows + 1 : 0;
    if (this.slowWindows >= SLOW_WINDOWS && this.tier < SHARE_TIERS.length - 1) {
      this.retryMs = nowMs - this.triedAt < TRIAL_MS ? Math.min(this.retryMs * 2, MAX_RETRY_MS) : RETRY_MS;
      this.step(1, nowMs);
      return true;
    }
    if (this.tier === this.best || nowMs - this.changedAt < this.retryMs) return false;
    // Judge the larger video by what it costs from here: the old baseline may no longer be reachable.
    this.usualFps = fps;
    this.triedAt = nowMs;
    this.step(-1, nowMs);
    return true;
  }

  private step(by: 1 | -1, nowMs: number): void {
    this.tier += by;
    this.changedAt = nowMs;
    this.slowWindows = 0;
  }

  private restart(): void {
    this.windowStart = null;
    this.slowWindows = 0;
  }
}
