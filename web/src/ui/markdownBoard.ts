/**
 * A floor-standing board that renders a Markdown document using the common UI library and supports
 * scrolling via thumbstick/wheel, body pointer drag, scrollbar drag, and footer page buttons.
 */
import * as THREE from 'three';
import type { ScenePanel } from '../scene/lobbyScene.ts';
import { drawOps, roundRect, type Ctx2D } from './draw.ts';
import { Markdown } from './elements.ts';
import { defaultMeasure, fontString } from './fonts.ts';
import { layoutElements, type Layout, type Op } from './layout.ts';
import { Surface } from './surface.ts';
import { fitText, type Measure } from './text.ts';
import { PALETTE, TYPE } from './theme.ts';

const W = 1024;
const H = 1152;
const BOARD_WIDTH_M = 0.96;
const POST_M = 0.04;
const CORNER_PX = 36;

const PAD = 40;
const HEADER_H = 110;
const BODY_TOP = 122;
const BODY_BOTTOM = 1020;
const VIEW_H = BODY_BOTTOM - BODY_TOP;
const SCROLLBAR_GUTTER = 52;
const CONTENT_W = W - PAD - SCROLLBAR_GUTTER;

const TRACK_X = W - 28;
const TRACK_Y = BODY_TOP + 8;
const TRACK_W = 12;
const TRACK_H = VIEW_H - 16;
const THUMB_MIN_H = 72;
const SCROLLBAR_HIT_X = W - 64;

const FOOTER_Y = H - 114;
const BUTTON_H = 80;
const PAGE_STEP_PX = Math.round(VIEW_H * 0.8);

type Button = 'up' | 'down' | 'top';
type HoverPart = Button | 'scrollbar';

const BUTTONS: Readonly<Record<Button, { x: number; w: number; label: string }>> = {
  up: { x: PAD, w: 240, label: '▲ Up' },
  down: { x: PAD + 260, w: 240, label: '▼ Down' },
  top: { x: W - PAD - 200, w: 200, label: 'Top' },
};

const TITLE_STYLE = { size: 44, weight: 600 };
const PAGE_STYLE = { size: 28, weight: 600 };
const HINT_STYLE = { size: 24, weight: 500 };

/** Removes a leading H1 when it duplicates the pinned header title. */
export function stripMatchingHeading(title: string, markdown: string): string {
  const normalized = markdown.replace(/^\r?\n+/, '');
  const match = /^#[ \t]+([^\r\n]+)(?:\r?\n|$)/.exec(normalized);
  if (!match || match[1]!.trim().toLowerCase() !== title.trim().toLowerCase()) return markdown;
  return normalized.slice(match[0].length).replace(/^(?:[ \t]*\r?\n)+/, '');
}

export interface MarkdownBoardOptions {
  title: string;
  markdown: string;
  position: Readonly<[number, number, number]>;
  yaw: number;
  name?: string;
  widthM?: number;
  measure?: Measure;
}

interface HitPoint {
  x: number;
  y: number;
  dist: number;
}

interface DragState {
  kind: 'body' | 'scrollbar';
  dist: number;
  startY: number;
  startScroll: number;
}

export class MarkdownBoard implements ScenePanel {
  readonly group = new THREE.Group();
  readonly title: string;
  private readonly surface = new Surface();
  private readonly back: THREE.Mesh<THREE.ShapeGeometry, THREE.MeshBasicMaterial>;
  private readonly postGeometry: THREE.BoxGeometry;
  private readonly postMaterial = new THREE.MeshBasicMaterial({ color: 0x1e3a56 });
  private readonly measure: Measure;
  private readonly layout: Layout;
  private scrollY = 0;
  private hovered: HoverPart | null = null;
  private lastHit: HitPoint | null = null;
  private drag: DragState | null = null;

  constructor(options: MarkdownBoardOptions) {
    this.title = options.title;
    this.measure = options.measure ?? defaultMeasure();
    this.group.name = options.name ?? 'markdown-board';
    const [x, y, z] = options.position;
    this.group.position.set(x, 0, z);
    this.group.rotation.y = options.yaw;

    const widthM = options.widthM ?? BOARD_WIDTH_M;
    const heightM = (widthM * H) / W;
    this.surface.resize(widthM, heightM);
    this.surface.mesh.position.y = y;

    this.back = new THREE.Mesh(
      new THREE.ShapeGeometry(sheetShape(widthM, heightM, (CORNER_PX / W) * widthM)),
      new THREE.MeshBasicMaterial({ color: 0x0a121e, toneMapped: false }),
    );
    this.back.position.set(0, y, -0.002);
    this.back.rotation.y = Math.PI;

    const post = y + heightM / 2;
    this.postGeometry = new THREE.BoxGeometry(POST_M, post, POST_M);
    for (const side of [-1, 1]) {
      const leg = new THREE.Mesh(this.postGeometry, this.postMaterial);
      leg.position.set(side * (widthM / 2 - POST_M), post / 2, -POST_M);
      this.group.add(leg);
    }
    this.group.add(this.back, this.surface.mesh);

    const body = stripMatchingHeading(this.title, options.markdown);
    this.layout = layoutElements([Markdown(body)], CONTENT_W, this.measure);
    this.draw();
  }

  get scrollOffset(): number {
    return this.scrollY;
  }

  get contentHeight(): number {
    return this.layout.height;
  }

  get maxScroll(): number {
    return Math.max(0, this.layout.height - VIEW_H);
  }

  get layoutOps(): readonly Op[] {
    return this.layout.ops;
  }

  private get thumbHeight(): number {
    if (this.layout.height <= 0) return TRACK_H;
    return Math.max(THUMB_MIN_H, Math.min(TRACK_H, (TRACK_H * VIEW_H) / this.layout.height));
  }

  private setScroll(next: number): void {
    const clamped = Math.min(this.maxScroll, Math.max(0, next));
    if (clamped === this.scrollY) return;
    this.scrollY = clamped;
    if (this.hovered && this.hovered !== 'scrollbar' && !this.enabled(this.hovered)) this.hovered = null;
    this.draw();
  }

  private scrollForTrackY(y: number): number {
    const max = this.maxScroll;
    if (max <= 0) return 0;
    const thumb = this.thumbHeight;
    const span = Math.max(1, TRACK_H - thumb);
    const frac = Math.min(1, Math.max(0, (y - TRACK_Y - thumb / 2) / span));
    return frac * max;
  }

  private enabled(button: Button): boolean {
    if (button === 'down') return this.scrollY < this.maxScroll;
    return this.scrollY > 0;
  }

  private hit(origin: THREE.Vector3, direction: THREE.Vector3): HitPoint | null {
    const at = this.surface.hit(origin, direction);
    if (!at || at.u < 0 || at.u > 1 || at.v < 0 || at.v > 1) return null;
    return { x: at.u * W, y: at.v * H, dist: at.dist };
  }

  private partAt(at: HitPoint): HoverPart | null {
    if (at.y >= FOOTER_Y && at.y <= FOOTER_Y + BUTTON_H) {
      const btn = (Object.keys(BUTTONS) as Button[]).find((b) => at.x >= BUTTONS[b].x && at.x <= BUTTONS[b].x + BUTTONS[b].w);
      return btn && this.enabled(btn) ? btn : null;
    }
    if (this.maxScroll > 0 && at.x >= SCROLLBAR_HIT_X && at.y >= BODY_TOP && at.y <= BODY_BOTTOM) {
      return 'scrollbar';
    }
    return null;
  }

  intersect(origin: THREE.Vector3, direction: THREE.Vector3, holding = false): number | null {
    if (holding && this.drag) return this.drag.dist;
    return this.hit(origin, direction)?.dist ?? null;
  }

  aim(origin: THREE.Vector3, direction: THREE.Vector3): number | null {
    if (this.drag) {
      const plane = this.surface.hit(origin, direction);
      if (plane) {
        const y = plane.v * H;
        if (this.drag.kind === 'body') this.setScroll(this.drag.startScroll + (this.drag.startY - y));
        else this.setScroll(this.scrollForTrackY(y));
      }
      return this.drag.dist;
    }
    const at = this.hit(origin, direction);
    this.lastHit = at;
    const part = at ? this.partAt(at) : null;
    if (part !== this.hovered) {
      this.hovered = part;
      this.draw();
    }
    return at?.dist ?? null;
  }

  clearAim(): void {
    if (this.drag) return;
    this.lastHit = null;
    if (this.hovered === null) return;
    this.hovered = null;
    this.draw();
  }

  press(): boolean {
    if (this.hovered === 'up') {
      this.scroll(-PAGE_STEP_PX);
      return true;
    }
    if (this.hovered === 'down') {
      this.scroll(PAGE_STEP_PX);
      return true;
    }
    if (this.hovered === 'top') {
      this.setScroll(0);
      return true;
    }
    if (!this.lastHit || this.maxScroll <= 0) return false;
    if (this.hovered === 'scrollbar') {
      this.drag = { kind: 'scrollbar', dist: this.lastHit.dist, startY: this.lastHit.y, startScroll: this.scrollY };
      const target = this.scrollForTrackY(this.lastHit.y);
      if (target !== this.scrollY) this.scrollY = target;
      this.draw();
      return true;
    }
    if (this.lastHit.y >= BODY_TOP && this.lastHit.y <= BODY_BOTTOM) {
      this.drag = { kind: 'body', dist: this.lastHit.dist, startY: this.lastHit.y, startScroll: this.scrollY };
      this.draw();
      return true;
    }
    return false;
  }

  release(): void {
    if (!this.drag) return;
    this.drag = null;
    this.draw();
  }

  scroll(dy: number): void {
    this.setScroll(this.scrollY + dy);
  }

  dispose(): void {
    this.group.removeFromParent();
    this.surface.dispose();
    this.back.geometry.dispose();
    this.back.material.dispose();
    this.postGeometry.dispose();
    this.postMaterial.dispose();
  }

  private draw(): void {
    const key = `${Math.round(this.scrollY)}|${this.hovered ?? ''}|${this.drag?.kind ?? ''}`;
    this.surface.paint(key, W, H, (ctx) => this.paint(ctx));
  }

  private paint(ctx: Ctx2D): void {
    roundRect(ctx, 0, 0, W, H, CORNER_PX);
    ctx.fillStyle = '#0a121e';
    ctx.fill();
    roundRect(ctx, 1.5, 1.5, W - 3, H - 3, CORNER_PX);
    ctx.strokeStyle = PALETTE.line;
    ctx.lineWidth = 3;
    ctx.stroke();

    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    const max = this.maxScroll;
    let titleMaxW = W - PAD * 2;
    if (max > 0) {
      const pages = Math.max(1, Math.ceil(this.layout.height / VIEW_H));
      const page = Math.min(pages, Math.floor((this.scrollY / max) * (pages - 1) + 0.5) + 1);
      const badge = `${page} / ${pages}`;
      ctx.font = fontString(PAGE_STYLE);
      ctx.textAlign = 'right';
      ctx.fillStyle = PALETTE.accent;
      ctx.fillText(badge, W - PAD, HEADER_H / 2);
      titleMaxW -= this.measure(badge, PAGE_STYLE) + 24;
    }
    ctx.textAlign = 'left';
    ctx.font = fontString(TITLE_STYLE);
    ctx.fillStyle = PALETTE.ink;
    ctx.fillText(fitText(this.title, TITLE_STYLE, titleMaxW, this.measure), PAD, HEADER_H / 2);

    ctx.fillStyle = PALETTE.line;
    ctx.fillRect(PAD, HEADER_H - 2, W - PAD * 2, 2);

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, BODY_TOP, W - 36, VIEW_H);
    ctx.clip();
    ctx.translate(PAD, BODY_TOP - this.scrollY);
    drawOps(ctx, this.layout.ops);
    ctx.restore();

    this.paintEdgeFades(ctx, max);
    if (max > 0) this.paintScrollbar(ctx, max);

    ctx.fillStyle = PALETTE.line;
    ctx.fillRect(PAD, FOOTER_Y - 14, W - PAD * 2, 2);
    this.paintFooter(ctx, max);
  }

  private paintEdgeFades(ctx: Ctx2D, max: number): void {
    if (typeof ctx.createLinearGradient !== 'function') return;
    if (this.scrollY > 0) {
      const topFade = ctx.createLinearGradient(0, BODY_TOP, 0, BODY_TOP + 24);
      if (typeof topFade?.addColorStop === 'function') {
        topFade.addColorStop(0, '#0a121e');
        topFade.addColorStop(1, 'rgba(10, 18, 30, 0)');
        ctx.fillStyle = topFade;
        ctx.fillRect(PAD, BODY_TOP, CONTENT_W, 24);
      }
    }
    if (this.scrollY < max) {
      const botFade = ctx.createLinearGradient(0, BODY_BOTTOM - 24, 0, BODY_BOTTOM);
      if (typeof botFade?.addColorStop === 'function') {
        botFade.addColorStop(0, 'rgba(10, 18, 30, 0)');
        botFade.addColorStop(1, '#0a121e');
        ctx.fillStyle = botFade;
        ctx.fillRect(PAD, BODY_BOTTOM - 24, CONTENT_W, 24);
      }
    }
  }

  private paintScrollbar(ctx: Ctx2D, max: number): void {
    roundRect(ctx, TRACK_X, TRACK_Y, TRACK_W, TRACK_H, 6);
    ctx.fillStyle = PALETTE.card;
    ctx.fill();
    const thumb = this.thumbHeight;
    const thumbY = TRACK_Y + ((TRACK_H - thumb) * this.scrollY) / max;
    roundRect(ctx, TRACK_X, thumbY, TRACK_W, thumb, 6);
    ctx.fillStyle = this.hovered === 'scrollbar' || this.drag?.kind === 'scrollbar' ? PALETTE.accent : PALETTE.muted;
    ctx.fill();
  }

  private paintFooter(ctx: Ctx2D, max: number): void {
    ctx.textAlign = 'center';
    ctx.font = fontString({ size: TYPE.label.size - 2, weight: 600 });
    for (const name of Object.keys(BUTTONS) as Button[]) {
      const { x, w, label } = BUTTONS[name];
      ctx.globalAlpha = this.enabled(name) ? 1 : 0.35;
      roundRect(ctx, x, FOOTER_Y, w, BUTTON_H, 18);
      ctx.fillStyle = this.hovered === name ? '#24405c' : '#152438';
      ctx.fill();
      if (this.hovered === name) {
        ctx.strokeStyle = PALETTE.outline;
        ctx.lineWidth = 5;
        ctx.stroke();
      }
      ctx.fillStyle = PALETTE.ink;
      ctx.fillText(label, x + w / 2, FOOTER_Y + BUTTON_H / 2);
    }
    ctx.globalAlpha = 1;
    if (max > 0) {
      ctx.font = fontString(HINT_STYLE);
      ctx.fillStyle = PALETTE.muted;
      ctx.fillText('Stick / drag', 662, FOOTER_Y + BUTTON_H / 2);
    }
  }
}

/** The sheet's outline, in metres, about its middle. */
function sheetShape(widthM: number, heightM: number, radiusM: number): THREE.Shape {
  const x = widthM / 2 - radiusM;
  const y = heightM / 2 - radiusM;
  return new THREE.Shape()
    .absarc(x, y, radiusM, 0, Math.PI / 2, false)
    .absarc(-x, y, radiusM, Math.PI / 2, Math.PI, false)
    .absarc(-x, -y, radiusM, Math.PI, Math.PI * 1.5, false)
    .absarc(x, -y, radiusM, Math.PI * 1.5, Math.PI * 2, false);
}
