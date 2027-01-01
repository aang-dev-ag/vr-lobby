/**
 * Controls that are made of the painters of paint.ts, for what draws its own panel: a row with a switch, a
 * line that says how something stands, a tile with a picture, a strip with a title, and lines of text.
 */
import { paintFace, paintLabel, paintSlider, paintToggle, roundRect, type ControlState, type Ctx2D, type Rect } from './paint.ts';
import { DENSE_TYPE, PALETTE, SPACE } from './theme.ts';

type Pointed = Pick<ControlState, 'hover' | 'pressed'>;

/** A card that switches something: its label, what that does now, and the switch at its right. */
export function paintSwitchRow(ctx: Ctx2D, r: Rect, label: string, on: boolean, look: Pointed & { status?: string | undefined } = {}): void {
  paintFace(ctx, r, SPACE.radius, PALETTE.card, look);
  const words = { x: r.x + 24, w: r.w - 168 };
  const { label: font, small } = DENSE_TYPE;
  if (look.status) {
    const top = r.y + (r.h - font.line - small.line) / 2;
    paintLabel(ctx, label, font, PALETTE.ink, { ...words, y: top, h: font.line }, 'left');
    paintLabel(ctx, look.status, small, PALETTE.muted, { ...words, y: top + font.line, h: small.line }, 'left');
  } else paintLabel(ctx, label, font, PALETTE.ink, { ...words, y: r.y, h: r.h }, 'left');
  paintToggle(ctx, { x: r.x + r.w - 120, y: r.y + r.h / 2 - 24, w: 96, h: 48 }, on);
}

/** A rounded line with a coloured dot: how something stands, and that pressing it says more. `detail` is a second, smaller line: the numbers. */
export function paintStatusPill(ctx: Ctx2D, r: Rect, label: string, dot: string, look: Pointed & { detail?: string | undefined } = {}): void {
  paintFace(ctx, r, r.h / 2, PALETTE.card, look);
  ctx.beginPath();
  ctx.arc(r.x + 34, r.y + r.h / 2, 11, 0, Math.PI * 2);
  ctx.fillStyle = dot;
  ctx.fill();
  const words = { x: r.x + 60, y: r.y, w: r.w - 80, h: r.h };
  if (!look.detail) {
    paintLabel(ctx, label, DENSE_TYPE.strong, PALETTE.ink, words, 'left');
    return;
  }
  // Both lines take the small height: two of the strong one do not fit in a pill.
  const line = DENSE_TYPE.small.line;
  const top = r.y + r.h / 2 - line;
  paintLabel(ctx, label, DENSE_TYPE.strong, PALETTE.ink, { ...words, y: top, h: line }, 'left');
  paintLabel(ctx, look.detail, DENSE_TYPE.small, PALETTE.muted, { ...words, y: top + line, h: line }, 'left');
}

/** The height of a tile's label, under its picture. */
const TILE_LABEL_PX = 56;

export interface TileLook extends Pointed {
  selected: boolean;
  /** Fills the tile above its label, cropped and not stretched; without it, `swatch` does, from the top down. */
  picture?: { width: number; height: number } | undefined;
  swatch?: readonly string[] | undefined;
}

/** One of several things to choose by how it looks. */
export function paintTile(ctx: Ctx2D, r: Rect, label: string, look: TileLook): void {
  ctx.save();
  roundRect(ctx, r.x, r.y, r.w, r.h, SPACE.radius);
  ctx.clip();
  ctx.fillStyle = PALETTE.card;
  ctx.fillRect(r.x, r.y, r.w, r.h);
  const picH = r.h - TILE_LABEL_PX;
  const thumb = look.picture;
  if (thumb) {
    const sw = Math.min(thumb.width, (thumb.height * r.w) / picH);
    const sh = Math.min(thumb.height, (sw * picH) / r.w);
    ctx.drawImage(thumb as CanvasImageSource, (thumb.width - sw) / 2, (thumb.height - sh) / 2, sw, sh, r.x, r.y, r.w, picH);
  } else {
    const swatch = look.swatch ?? [];
    const g = ctx.createLinearGradient(0, r.y, 0, r.y + picH);
    swatch.forEach((c, i) => g.addColorStop(i / Math.max(1, swatch.length - 1), c));
    ctx.fillStyle = g;
    ctx.fillRect(r.x, r.y, r.w, picH);
  }
  ctx.restore();
  paintLabel(ctx, label, DENSE_TYPE.strong, PALETTE.ink, { x: r.x + 6, y: r.y + r.h - TILE_LABEL_PX, w: r.w - 12, h: TILE_LABEL_PX });
  if (look.selected) {
    roundRect(ctx, r.x, r.y, r.w, r.h, SPACE.radius);
    ctx.strokeStyle = PALETTE.good;
    ctx.lineWidth = 7;
    ctx.stroke();
  }
  // Pointed at, it is tinted and outlined over its picture and its ring.
  paintFace(ctx, r, SPACE.radius, 'transparent', look);
}

/** A picture as large as it fits in `r`, all of it, in the middle of a card. */
export function paintPicture(ctx: Ctx2D, r: Rect, picture: { width: number; height: number } | undefined): void {
  ctx.save();
  roundRect(ctx, r.x, r.y, r.w, r.h, SPACE.radius);
  ctx.clip();
  ctx.fillStyle = PALETTE.card;
  ctx.fillRect(r.x, r.y, r.w, r.h);
  if (picture) {
    const scale = Math.min(r.w / picture.width, r.h / picture.height);
    const w = picture.width * scale;
    const h = picture.height * scale;
    ctx.drawImage(picture as CanvasImageSource, r.x + (r.w - w) / 2, r.y + (r.h - h) / 2, w, h);
  }
  ctx.restore();
}

/** How far a slider's track keeps from the sides of its card. */
export const SLIDER_INSET = 34;

/** A card with a name, its value in words, and a slider under them; `frac`: how far along it stands. */
export function paintSliderRow(ctx: Ctx2D, r: Rect, label: string, shown: string, frac: number, look: Pointed = {}): void {
  paintFace(ctx, r, SPACE.radius, PALETTE.card, look);
  const line = { x: r.x + 20, y: r.y + 4, w: r.w - 40, h: DENSE_TYPE.small.line };
  paintLabel(ctx, label, DENSE_TYPE.small, PALETTE.ink, { ...line, w: line.w * 0.7 }, 'left');
  paintLabel(ctx, shown, DENSE_TYPE.small, PALETTE.muted, { ...line, x: line.x + line.w * 0.7, w: line.w * 0.3 }, 'right');
  paintSlider(ctx, r.x + SLIDER_INSET, r.y + r.h - 24, r.w - 2 * SLIDER_INSET, Math.min(1, Math.max(0, frac)), 17);
}

/** What a thing is taken hold of by: two rows of dots. */
export function paintHandle(ctx: Ctx2D, r: Rect, look: Pointed = {}): void {
  paintFace(ctx, r, 10, PALETTE.card, look);
  ctx.fillStyle = PALETTE.accent;
  ctx.beginPath();
  for (const dx of [-7, 7]) {
    for (const dy of [-14, 0, 14]) {
      const x = r.x + r.w / 2 + dx;
      const y = r.y + r.h / 2 + dy;
      ctx.moveTo(x + 4, y);
      ctx.arc(x, y, 4, 0, Math.PI * 2);
    }
  }
  ctx.fill();
}

/** A line round the one that is chosen. */
export function paintOutline(ctx: Ctx2D, r: Rect): void {
  roundRect(ctx, r.x, r.y, r.w, r.h, SPACE.radius);
  ctx.strokeStyle = PALETTE.outline;
  ctx.lineWidth = 5;
  ctx.stroke();
}

/** Where what is held would go. */
export function paintDropMark(ctx: Ctx2D, r: Rect): void {
  roundRect(ctx, r.x, r.y, r.w, r.h, Math.min(r.w, r.h) / 2);
  ctx.fillStyle = PALETTE.good;
  ctx.fill();
}

/** The strip with a panel's or a page's title; `grip`: it is taken hold of by it, which the dots show. */
export function paintTitleStrip(ctx: Ctx2D, r: Rect, title: string, look: { hint?: string | undefined; grip?: boolean | undefined } = {}): void {
  paintLabel(ctx, look.grip ? `⠿  ${title}` : title, DENSE_TYPE.title, PALETTE.ink, { x: r.x + 8, y: r.y, w: r.w * 0.6, h: r.h }, 'left');
  if (look.hint) paintLabel(ctx, look.hint, DENSE_TYPE.small, PALETTE.muted, { x: r.x + r.w * 0.55 - 8, y: r.y, w: r.w * 0.45, h: r.h }, 'right');
}

/** A line that is only read: a `heading` over a group, the `label` of a row of choices, a `note` in the middle, or `body` text. */
export function paintLine(ctx: Ctx2D, r: Rect, text: string, style: 'heading' | 'label' | 'note' | 'body'): void {
  if (style === 'heading') paintLabel(ctx, text.toUpperCase(), DENSE_TYPE.heading, PALETTE.accent, { ...r, x: r.x + 4 }, 'left');
  else if (style === 'label') paintLabel(ctx, text, DENSE_TYPE.small, PALETTE.muted, { ...r, x: r.x + 4 }, 'left');
  else if (style === 'body') paintLabel(ctx, text, DENSE_TYPE.choice, PALETTE.ink, { ...r, x: r.x + 4 }, 'left');
  else paintLabel(ctx, text, DENSE_TYPE.small, PALETTE.muted, r);
}
