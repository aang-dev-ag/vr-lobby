/**
 * How much shared-screen video a viewer can take. Browsers copy every video frame onto the GPU on
 * the thread that also draws the lobby, so its size decides how badly a share hurts frame rate.
 */
export interface ScreenLimits {
  maxPixels: number;
  maxFps: number;
}

/**
 * Best first. From the seats a screen covers roughly 500-600 px of a Steam Frame eye buffer and
 * 900-1060 px on a PC headset, so 1080p already holds more detail than can be shown there.
 */
export const SHARE_TIERS: readonly ScreenLimits[] = [
  { maxPixels: 1920 * 1080, maxFps: 30 },
  { maxPixels: 1280 * 720, maxFps: 30 },
  { maxPixels: 1280 * 720, maxFps: 15 },
  { maxPixels: 960 * 540, maxFps: 15 },
];

/** Used until the viewer says otherwise (older builds never do). */
export const DEFAULT_SCREEN_LIMITS = SHARE_TIERS[0];

/** The most we send at 1080p of a screen we capture ourselves. */
export const CAPTURE_BITRATE = 6_000_000;
/**
 * The same for a picture the lobby bridge forwards. It was encoded once already (by the Moonlight
 * host) and is encoded again for the friend, so at the capture's rate it arrives visibly softer.
 */
export const FORWARDED_BITRATE = 12_000_000;

/** Sender settings that keep a `width` x `height` capture within the viewer's limits. */
export function encodingFor(
  width: number,
  height: number,
  limits: ScreenLimits,
  fullBitrate = CAPTURE_BITRATE,
): { scaleResolutionDownBy: number; maxFramerate: number; maxBitrate: number } {
  const scale = Math.max(1, Math.sqrt((width * height) / limits.maxPixels));
  const share = Math.sqrt(limits.maxPixels / SHARE_TIERS[0].maxPixels);
  return {
    scaleResolutionDownBy: Number.isFinite(scale) ? scale : 1,
    maxFramerate: limits.maxFps,
    // Text needs its bits, so the rate falls with the width rather than the pixel count.
    maxBitrate: Math.round(fullBitrate * share),
  };
}

const WINDOW_MS = 3000;
/** Losing more than this share of the usual frame rate counts as the video being too much. */
const SLOW_RATIO = 0.85;
const SLOW_WINDOWS = 2;
/** A gap this long is a paused or hidden page, not a slow one. */
const PAUSE_MS = 1000;

/**
 * Watches the viewer's own frame rate and steps the friend's video down when it drops clearly
 * below what it was without a share. Never steps back up by itself, so quality cannot see-saw.
 */
export class ShareGovernor {
  private usualFps = 0;
  private windowStart: number | null = null;
  private lastFrame = 0;
  private frames = 0;
  private slowWindows = 0;
  private receiving = false;
  private inVR = false;

  constructor(private tier = 0) {}

  get limits(): ScreenLimits {
    return SHARE_TIERS[this.tier];
  }

  /** Call once per rendered frame; true when `limits` just became stricter. */
  frame(nowMs: number, receiving: boolean, inVR: boolean): boolean {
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
    if (this.slowWindows < SLOW_WINDOWS || this.tier >= SHARE_TIERS.length - 1) return false;
    this.slowWindows = 0;
    this.tier++;
    return true;
  }

  private restart(): void {
    this.windowStart = null;
    this.slowWindows = 0;
  }
}
