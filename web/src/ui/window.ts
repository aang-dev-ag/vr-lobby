import * as THREE from 'three';
import type { Placement } from '../protocol/packets.ts';
import type { ScenePanel } from '../scene/lobbyScene.ts';
import { drawOps, roundRect, type Ctx2D } from './draw.ts';
import type { UiContent } from './elements.ts';
import { defaultMeasure, fontString } from './fonts.ts';
import { hitAt, layoutElements, slideTo, type Hit, type Layout } from './layout.ts';
import type { Picture } from './mirror.ts';
import { drawShareSwitch, SHARE_SWITCH_PX, type Shareable } from './share.ts';
import { Surface } from './surface.ts';
import { fitText, type Measure } from './text.ts';
import { PALETTE, SPACE, TYPE, WINDOW_M, WINDOW_PX } from './theme.ts';
import { VideoSet, type LiveOp, type VideoFrame, type VideoOptions } from './videoPlayer.ts';

/**
 * A window in the room. The host's frame is its bar with the title and the close button, and the grip in
 * its corner; what is inside is a list of elements. It is moved by its bar, made larger or smaller by the
 * grip, and scrolled with the stick while pointing at it. Its player shows it to the friend with the
 * switch in its bar (share.ts).
 */

export const HEADER_PX = 116;
/** At most this much of the content shows; the rest scrolls. */
export const VIEW_PX = 960;
const CLOSE_PX = 84;
/** Where the share switch starts, left of the close button. */
const SHARE_X = WINDOW_PX - CLOSE_PX - 16 - SPACE.gap - SHARE_SWITCH_PX.w;
const GRIP_PX = 76;
const MIN_BODY_PX = 90;
export const MIN_SCALE = 0.5;
export const MAX_SCALE = 1.8;
/** Between the top of a thing and the window that belongs to it. */
const ANCHOR_GAP_M = 0.08;

export type WindowPart = 'close' | 'share' | 'bar' | 'resize' | 'body' | number;

/** The part of a window at `x`,`y` (canvas pixels) that is `height` high. */
export function windowPartAt(x: number, y: number, height: number, layout: Layout, scrollY: number, shareable = true): WindowPart {
  if (y < HEADER_PX) {
    if (x >= WINDOW_PX - CLOSE_PX - 24) return 'close';
    return shareable && x >= SHARE_X ? 'share' : 'bar';
  }
  if (x >= WINDOW_PX - GRIP_PX && y >= height - GRIP_PX) return 'resize';
  if (y >= height - SPACE.pad) return 'body';
  const i = hitAt(layout.hits, x - SPACE.pad, y - HEADER_PX + scrollY);
  return i < 0 ? 'body' : i;
}

/** Where a thing is, for a window that stands above it: writes its top into `out`, or returns false when it is gone. */
export type Anchor = (out: THREE.Vector3) => boolean;

export interface UiWindowOptions {
  /** The player pressed the close button. */
  onClose: () => void;
  /** Without a canvas (a test in Node) text is measured roughly. */
  measure?: Measure;
  /** What a `Video` element can show. */
  videos?: VideoOptions;
  /** False for a window that is nobody's business but its player's. */
  shareable?: boolean;
}

export class UiWindow implements ScenePanel, Shareable {
  readonly group = new THREE.Group();
  private readonly surface = new Surface();
  private readonly measure: Measure;
  private content: UiContent = { title: '', children: [] };
  private layout: Layout = { width: 0, height: 0, ops: [], hits: [] };
  /** Changes with the content, so that a press that began on another content does nothing. */
  private version = 0;
  /** Changes when the same content is laid out again, because something of it has arrived. */
  private revision = 0;
  private disposed = false;
  private scale = 1;
  private scrollY = 0;
  private over: WindowPart | null = null;
  private pressed: { part: WindowPart; version: number } | null = null;
  private drag: { dist: number; x: number; y: number } | null = null;
  private sizing = false;
  private sliding: NonNullable<Hit['slide']> | null = null;
  private lastDist = 1;
  private hitX = 0;
  private hitY = 0;
  private anchor: Anchor | null = null;
  /** Where it was put, it hangs no lower than this when it grows, as when a picture has arrived. */
  private floor = -Infinity;
  private dirty = true;
  private readonly videos: VideoSet;
  /** Where the layout left room for videos. */
  private slots: LiveOp[] = [];
  private sharing = false;
  /** Both are only for reading a pose out. */
  private readonly tmpTurn = new THREE.Quaternion();
  private readonly tmpEuler = new THREE.Euler();
  private readonly tmp = new THREE.Vector3();
  private readonly tmpRight = new THREE.Vector3();

  constructor(private readonly options: UiWindowOptions) {
    this.measure = options.measure ?? defaultMeasure();
    this.videos = new VideoSet(options.videos ?? {}, () => this.relayout());
    this.group.add(this.surface.mesh, this.videos.group);
    this.setContent({ title: '', children: [] });
  }

  /** Height of the whole window in canvas pixels. */
  get heightPx(): number {
    return HEADER_PX + Math.min(VIEW_PX, Math.max(MIN_BODY_PX, this.layout.height)) + SPACE.pad;
  }

  get widthM(): number {
    return this.surface.size.w;
  }

  get heightM(): number {
    return this.surface.size.h;
  }

  get title(): string {
    return this.content.title;
  }

  get shared(): boolean {
    return this.sharing;
  }

  get paints(): number {
    return this.surface.paints;
  }

  picture(): Picture | null {
    const canvas = this.surface.picture;
    // The canvas has no videos on it; a copy of the window gets them drawn over.
    return canvas && { canvas, over: (ctx) => this.drawVideos(ctx), moving: this.videos.playing };
  }

  placement(): Placement {
    this.group.updateWorldMatrix(true, false);
    const at = this.group.getWorldPosition(this.tmp);
    const turn = this.tmpEuler.setFromQuaternion(this.group.getWorldQuaternion(this.tmpTurn), 'YXZ');
    return { pos: [at.x, at.y, at.z], yaw: turn.y, pitch: turn.x, size: this.widthM };
  }

  private get maxScroll(): number {
    return Math.max(0, this.layout.height - VIEW_PX);
  }

  /** Its top edge stays where it is when it grows or shrinks. */
  setContent(content: UiContent): void {
    this.content = content;
    this.version++;
    this.relayout();
  }

  private readonly relayout = (): void => {
    if (this.disposed) return;
    const before = this.surface.size.h;
    const was = typeof this.pressed?.part === 'number' ? this.layout.hits[this.pressed.part] : undefined;
    this.videos.begin();
    this.layout = layoutElements(this.content.children, WINDOW_PX - SPACE.pad * 2, this.measure, this.relayout, this.videos);
    this.videos.end();
    this.slots = this.layout.ops.filter((op): op is LiveOp => op.op === 'live');
    // A press is dropped when something else has come under it, so that it never does what was not aimed at.
    if (was && typeof this.pressed?.part === 'number') {
      const is = this.layout.hits[this.pressed.part];
      if (!is || is.x !== was.x || is.y !== was.y || is.w !== was.w || is.h !== was.h) this.pressed = null;
    }
    this.revision++;
    this.scrollY = Math.min(this.scrollY, this.maxScroll);
    // A slider that is held goes on with the new content's way to set it.
    if (this.sliding && typeof this.pressed?.part === 'number') this.sliding = this.layout.hits[this.pressed.part]?.slide ?? null;
    this.fit();
    if (this.revision > 1) this.group.position.y = Math.max(this.group.position.y + (before - this.surface.size.h) / 2, this.floor + this.surface.size.h / 2);
    this.dirty = true;
  };

  private fit(): void {
    const metres = (WINDOW_M / WINDOW_PX) * this.scale;
    this.surface.resize(WINDOW_PX * metres, this.heightPx * metres);
  }

  /** Puts its middle at `at`, facing `head`; it stands upright. It no longer follows a thing. */
  placeAt(at: THREE.Vector3, head: THREE.Vector3, floor = -Infinity): void {
    this.anchor = null;
    this.floor = floor;
    this.group.position.copy(at);
    this.group.lookAt(head.x, at.y, head.z);
  }

  /** Stands above a thing and goes with it, until the player moves it. */
  follow(anchor: Anchor, head: THREE.Vector3): void {
    this.anchor = anchor;
    this.track(head);
  }

  private track(head: THREE.Vector3): void {
    if (!this.anchor || !this.anchor(this.tmp)) return;
    this.group.position.set(this.tmp.x, this.tmp.y + ANCHOR_GAP_M + this.surface.size.h / 2, this.tmp.z);
    this.group.lookAt(head.x, this.group.position.y, head.z);
  }

  /** Call once a frame: follows its thing and paints what changed. */
  update(head: THREE.Vector3): void {
    if (!this.drag && !this.sizing) this.track(head);
    this.videos.tick();
    this.placeVideos();
    if (!this.dirty) return;
    this.dirty = false;
    const h = this.heightPx;
    const hover = typeof this.over === 'number' ? this.over : -1;
    const pressed = typeof this.pressed?.part === 'number' ? this.pressed.part : -1;
    const key = `${this.version} ${this.revision} ${h} ${this.scrollY} ${String(this.over)} ${String(this.pressed?.part ?? '')} ${this.sharing}`;
    this.surface.paint(key, WINDOW_PX, h, (ctx) => this.draw(ctx, h, hover, pressed));
  }

  /** Where the content is on the canvas now, for the videos over it. */
  private videoFrame(): VideoFrame {
    const height = this.heightPx;
    return {
      width: WINDOW_PX,
      height,
      left: SPACE.pad,
      top: HEADER_PX - this.scrollY,
      clipTop: HEADER_PX,
      clipBottom: height - SPACE.pad / 2,
      metres: (WINDOW_M / WINDOW_PX) * this.scale,
    };
  }

  private placeVideos(): void {
    if (this.slots.length > 0) this.videos.place(this.slots, this.videoFrame());
  }

  /**
   * For a picture of this window made from its canvas, which has no videos on it: draws their current
   * frames into `ctx`, in the canvas's pixels and cut off as they are in the room. Screens are never
   * drawn, so that passing a window on can not pass on a screen.
   */
  drawVideos(ctx: Ctx2D): void {
    this.videos.draw(ctx, this.slots, this.videoFrame());
  }

  private draw(ctx: Ctx2D, h: number, hover: number, pressed: number): void {
    roundRect(ctx, 1.5, 1.5, WINDOW_PX - 3, h - 3, SPACE.panelRadius);
    ctx.fillStyle = PALETTE.panel;
    ctx.fill();
    ctx.strokeStyle = this.drag ? PALETTE.accent : PALETTE.line;
    ctx.lineWidth = 3;
    ctx.stroke();

    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.font = fontString(TYPE.title);
    ctx.fillStyle = PALETTE.ink;
    const shareable = this.options.shareable !== false;
    const titleW = shareable ? SHARE_X - SPACE.pad - SPACE.gap : WINDOW_PX - CLOSE_PX - SPACE.pad * 2 - 24;
    ctx.fillText(fitText(this.content.title, TYPE.title, titleW, this.measure), SPACE.pad, HEADER_PX / 2);
    if (shareable) drawShareSwitch(ctx, SHARE_X, (HEADER_PX - SHARE_SWITCH_PX.h) / 2, this.sharing, this.over === 'share');
    const closeX = WINDOW_PX - CLOSE_PX - 16;
    const closeY = (HEADER_PX - CLOSE_PX) / 2;
    roundRect(ctx, closeX, closeY, CLOSE_PX, CLOSE_PX, SPACE.radius);
    ctx.fillStyle = this.over === 'close' ? PALETTE.dangerFill : PALETTE.button;
    ctx.fill();
    ctx.strokeStyle = PALETTE.ink;
    ctx.lineWidth = 6;
    ctx.lineCap = 'round';
    ctx.beginPath();
    for (const [x1, y1, x2, y2] of [[28, 28, 56, 56], [56, 28, 28, 56]] as const) {
      ctx.moveTo(closeX + x1, closeY + y1);
      ctx.lineTo(closeX + x2, closeY + y2);
    }
    ctx.stroke();

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, HEADER_PX, WINDOW_PX, h - HEADER_PX - SPACE.pad / 2);
    ctx.clip();
    ctx.translate(SPACE.pad, HEADER_PX - this.scrollY);
    drawOps(ctx, this.layout.ops, hover, pressed);
    ctx.restore();

    if (this.maxScroll > 0) {
      const track = h - HEADER_PX - SPACE.pad - GRIP_PX;
      const bar = Math.max(60, (track * VIEW_PX) / this.layout.height);
      roundRect(ctx, WINDOW_PX - 20, HEADER_PX + ((track - bar) * this.scrollY) / this.maxScroll, 8, bar, 4);
      ctx.fillStyle = PALETTE.muted;
      ctx.fill();
    }
    ctx.strokeStyle = this.over === 'resize' || this.sizing ? PALETTE.accent : PALETTE.muted;
    ctx.lineWidth = 5;
    ctx.beginPath();
    for (const inset of [22, 40]) {
      ctx.moveTo(WINDOW_PX - inset, h - 14);
      ctx.lineTo(WINDOW_PX - 14, h - inset);
    }
    ctx.stroke();
  }

  private setOver(part: WindowPart | null): void {
    if (part === this.over) return;
    this.over = part;
    this.dirty = true;
  }

  intersect(origin: THREE.Vector3, direction: THREE.Vector3, holding = false): number | null {
    if (!this.group.visible) return null;
    if (holding && this.drag) return this.drag.dist;
    if (holding && (this.sizing || this.sliding)) return this.lastDist;
    const hit = this.surface.hit(origin, direction);
    if (!hit || hit.u < 0 || hit.u > 1 || hit.v < 0 || hit.v > 1) return null;
    this.hitX = hit.u * WINDOW_PX;
    this.hitY = hit.v * this.heightPx;
    return hit.dist;
  }

  aim(origin: THREE.Vector3, direction: THREE.Vector3): number | null {
    if (this.drag) return this.carry(origin, direction);
    if (this.sizing) return this.stretch(origin, direction);
    if (this.sliding) {
      const hit = this.surface.hit(origin, direction);
      if (hit) this.sliding.set(slideTo(this.sliding, hit.u * WINDOW_PX - SPACE.pad));
      return this.lastDist;
    }
    const dist = this.intersect(origin, direction);
    if (dist === null) this.setOver(null);
    else {
      this.lastDist = dist;
      this.setOver(windowPartAt(this.hitX, this.hitY, this.heightPx, this.layout, this.scrollY, this.options.shareable !== false));
    }
    return dist;
  }

  /** Carried at the distance it was taken at, upright, and turned to whoever carries it. */
  private carry(origin: THREE.Vector3, direction: THREE.Vector3): number {
    const drag = this.drag!;
    const grab = this.tmp.copy(origin).addScaledVector(direction, drag.dist);
    this.group.position.copy(grab);
    this.group.lookAt(origin.x, grab.y, origin.z);
    this.group.updateMatrixWorld(true);
    const right = this.tmpRight.setFromMatrixColumn(this.group.matrixWorld, 0).normalize();
    this.group.position.addScaledVector(right, -drag.x);
    this.group.position.y -= drag.y;
    return drag.dist;
  }

  /** The corner goes where the pointer is, also beyond the edge; the corner opposite stays. */
  private stretch(origin: THREE.Vector3, direction: THREE.Vector3): number {
    const hit = this.surface.hit(origin, direction);
    if (!hit) return this.lastDist;
    const { w, h } = this.surface.size;
    const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, (hit.u * w) / WINDOW_M));
    if (Math.abs(scale - this.scale) < 0.01) return this.lastDist;
    this.scale = scale;
    this.fit();
    const right = this.tmpRight.set(1, 0, 0).applyQuaternion(this.group.quaternion);
    this.group.position.addScaledVector(right, (this.surface.size.w - w) / 2);
    this.group.position.y -= (this.surface.size.h - h) / 2;
    return this.lastDist;
  }

  clearAim(): void {
    this.setOver(null);
  }

  press(): boolean {
    const part = this.over;
    if (part === null) return false;
    this.pressed = { part, version: this.version };
    this.dirty = true;
    if (part === 'resize') {
      this.sizing = true;
      this.anchor = null;
      this.floor = -Infinity;
    } else if (part === 'bar') {
      const { w, h } = this.surface.size;
      this.drag = { dist: this.lastDist, x: (this.hitX / WINDOW_PX - 0.5) * w, y: (0.5 - this.hitY / this.heightPx) * h };
      this.anchor = null;
      this.floor = -Infinity;
    } else if (typeof part === 'number') {
      const slide = this.layout.hits[part]?.slide;
      if (slide) {
        this.sliding = slide;
        slide.set(slideTo(slide, this.hitX - SPACE.pad));
      }
    }
    return true;
  }

  release(): void {
    const was = this.pressed;
    const slid = this.sliding !== null;
    this.pressed = null;
    this.drag = null;
    this.sizing = false;
    this.sliding = null;
    this.dirty = true;
    // A button does what it says when the trigger is let go over it, and only as long as it is still that button.
    if (!was || slid || was.part !== this.over) return;
    if (was.part === 'close') this.options.onClose();
    else if (was.part === 'share') this.sharing = !this.sharing;
    else if (typeof was.part === 'number' && was.version === this.version) this.layout.hits[was.part]?.press?.();
  }

  scroll(dy: number): void {
    const next = Math.min(this.maxScroll, Math.max(0, this.scrollY + dy));
    if (next === this.scrollY) return;
    this.scrollY = next;
    this.dirty = true;
  }

  dispose(): void {
    this.disposed = true;
    this.videos.dispose();
    this.surface.dispose();
    this.group.removeFromParent();
  }
}
