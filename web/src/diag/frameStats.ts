/** How smoothly frames arrive, from the time of each and what the page spent on it. */

/** A gap this long is a pause (tab hidden, headset off), not a slow frame. */
const PAUSE_MS = 1000;
/** Frames kept: about five seconds at 120 Hz. */
const KEPT = 600;

export interface FrameSummary {
  fps: number;
  /** Time between frames that 95 % stay under, and the longest, in ms. */
  p95Ms: number;
  worstMs: number;
  /** The page's own work per frame (JavaScript and draw submission), on average, in ms. */
  cpuMs: number;
  /** Share of the frames that took one and a half times the usual time or longer, 0..1. */
  lateShare: number;
}

export class FrameStats {
  private readonly gaps: number[] = [];
  private readonly cpu: number[] = [];
  private lastMs: number | null = null;

  frame(timeMs: number, cpuMs: number): void {
    const gap = this.lastMs === null ? null : timeMs - this.lastMs;
    this.lastMs = timeMs;
    if (gap === null || gap <= 0 || gap > PAUSE_MS) return;
    this.gaps.push(gap);
    this.cpu.push(cpuMs);
    if (this.gaps.length > KEPT) {
      this.gaps.shift();
      this.cpu.shift();
    }
  }

  reset(): void {
    this.gaps.length = 0;
    this.cpu.length = 0;
    this.lastMs = null;
  }

  /** Over the frames of the last `windowMs`; null while there are none. */
  summary(windowMs = 2000): FrameSummary | null {
    let from = this.gaps.length;
    let span = 0;
    while (from > 0 && span < windowMs) span += this.gaps[--from]!;
    const gaps = this.gaps.slice(from);
    if (gaps.length === 0) return null;
    const sorted = [...gaps].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)]!;
    return {
      fps: (gaps.length * 1000) / span,
      p95Ms: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]!,
      worstMs: sorted[sorted.length - 1]!,
      cpuMs: this.cpu.slice(from).reduce((sum, v) => sum + v, 0) / gaps.length,
      lateShare: gaps.filter((g) => g >= median * 1.5).length / gaps.length,
    };
  }
}
