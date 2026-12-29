/**
 * A live copy of what something in the room looks like, as video: how the friend sees it. Video has no
 * transparency, so clear corners get the room's dark behind them.
 */

import { PALETTE } from './theme.ts';

/** What a thing looks like now: all of `canvas`, or `area` of it. */
export interface Picture {
  canvas: HTMLCanvasElement;
  area?: { x: number; y: number; w: number; h: number } | undefined;
  /** Draws what belongs on top and is not on the canvas, in the canvas's pixels. */
  over?: ((ctx: CanvasRenderingContext2D) => void) | undefined;
  /** It changes by itself, as a playing video does. */
  moving?: boolean | undefined;
}

/** A still picture is painted again this often: a friend who joins needs a frame. */
const REPAINT_MS = 500;
const MOVING_MS = 1000 / 15;

export class Mirror {
  private paintedMs = -Infinity;

  private constructor(
    private readonly canvas: HTMLCanvasElement,
    readonly stream: MediaStream,
    readonly track: MediaStreamTrack,
  ) {}

  /** Null where a canvas cannot be captured. */
  static of(picture: Picture): Mirror | null {
    const canvas = document.createElement('canvas');
    draw(canvas, picture);
    const stream = canvas.captureStream?.();
    const track = stream?.getVideoTracks()[0];
    if (!stream || !track) return null;
    track.contentHint = 'text';
    // Capturing starts with the next painting.
    draw(canvas, picture);
    return new Mirror(canvas, stream, track);
  }

  get width(): number {
    return this.canvas.width;
  }

  get height(): number {
    return this.canvas.height;
  }

  /**
   * Call once a frame; `changed`: the picture is not the one painted last. A still one is painted again
   * now and then, unless `watched` says that nobody sees it.
   */
  refresh(picture: Picture, changed: boolean, nowMs: number, watched = true): void {
    if (!changed && (!watched || nowMs - this.paintedMs < (picture.moving ? MOVING_MS : REPAINT_MS))) return;
    this.paintedMs = nowMs;
    draw(this.canvas, picture);
  }

  /** At once, for a friend who just began to see it. */
  repaint(picture: Picture): void {
    this.paintedMs = -Infinity;
    draw(this.canvas, picture);
  }

  dispose(): void {
    this.track.stop();
  }
}

function draw(canvas: HTMLCanvasElement, { canvas: source, area, over }: Picture): void {
  const { x, y, w, h } = area ?? { x: 0, y: 0, w: source.width, h: source.height };
  if (w <= 0 || h <= 0) return;
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.fillStyle = PALETTE.board;
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(source, x, y, w, h, 0, 0, w, h);
  if (!over) return;
  ctx.save();
  ctx.translate(-x, -y);
  over(ctx);
  ctx.restore();
}
