import * as THREE from 'three';
import { defaultMeasure, fontString } from './fonts.ts';
import { Surface } from './surface.ts';
import { wrapText, type TextStyle } from './text.ts';
import { PALETTE, toneColor, type Tone } from './theme.ts';

/**
 * Flat pictures on things in the room: a screen that says how something stands, and the printed front of a box
 * with a cover on it. Each is painted again only when what it shows changes.
 */

const INK = PALETTE.ink;

function lines(ctx: CanvasRenderingContext2D, text: string, style: TextStyle, maxW: number, maxLines: number): string[] {
  ctx.font = fontString(style);
  return wrapText(text.replace(/\s+/g, ' ').trim(), style, maxW, maxLines, defaultMeasure());
}

const loaded = (image: HTMLImageElement | null | undefined): image is HTMLImageElement => !!image && image.naturalWidth > 0;

export interface ScreenContent {
  tone: Tone;
  title: string;
  text: string;
  /** Shown at the left, whole. */
  image?: HTMLImageElement | null | undefined;
}

const SCREEN = { w: 640, h: 360 } as const;
const SCREEN_TITLE: TextStyle = { size: 40, weight: 700 };
const SCREEN_TEXT: TextStyle = { size: 27, weight: 500 };

/** A screen of 16:9 with a title, a text, a picture beside them and a line in the colour of its tone. */
export class StatusScreen {
  private readonly surface = new Surface({ face: 'solid' });
  private last: (ScreenContent & { image: HTMLImageElement | null }) | null = null;
  private revision = 0;

  constructor(width: number) {
    this.surface.resize(width, (width * SCREEN.h) / SCREEN.w);
  }

  get mesh(): THREE.Mesh {
    return this.surface.mesh;
  }

  resize(width: number, height = (width * SCREEN.h) / SCREEN.w): void {
    this.surface.resize(width, height);
  }

  show({ tone, title, text, image = null }: ScreenContent): void {
    const last = this.last;
    if (last && last.tone === tone && last.title === title && last.text === text && last.image === image) return;
    this.last = { tone, title, text, image };
    const { w, h } = SCREEN;
    this.surface.paint(`${++this.revision}`, w, h, (ctx) => {
      const accent = toneColor(tone);
      const bg = ctx.createLinearGradient(0, 0, w, h);
      bg.addColorStop(0, PALETTE.modal);
      bg.addColorStop(1, PALETTE.card);
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = accent;
      ctx.fillRect(0, h - 10, w, 10);

      let left = 36;
      if (loaded(image)) {
        const scale = Math.min(190 / image.naturalWidth, (h - 70) / image.naturalHeight);
        const iw = image.naturalWidth * scale;
        const ih = image.naturalHeight * scale;
        ctx.drawImage(image, 30, (h - 10 - ih) / 2, iw, ih);
        left = 30 + iw + 26;
      }
      const room = w - left - 30;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      const head = lines(ctx, title, SCREEN_TITLE, room, 3);
      ctx.fillStyle = accent;
      head.forEach((line, i) => ctx.fillText(line, left, 40 + i * 46));
      const top = 40 + head.length * 46 + 16;
      const body = lines(ctx, text, SCREEN_TEXT, room, Math.max(1, Math.floor((h - 24 - top) / 34)));
      ctx.fillStyle = INK;
      body.forEach((line, i) => ctx.fillText(line, left, top + i * 34));
    });
  }

  dispose(): void {
    this.surface.dispose();
  }
}

export interface CoverContent {
  name: string;
  /** A portrait one fills the front; a wide one stands on top with the name under it; without one, the name. */
  image?: HTMLImageElement | null | undefined;
  /** Of the background, in degrees. */
  hue: number;
  /** A band along the top. */
  band: string;
}

/** The canvas of a cover, in pixels: 2 by 3. */
export const COVER_PX = { w: 128, h: 192 } as const;
const COVER_NAME: TextStyle = { size: 17, weight: 700 };

/** The front of a box, as a material: for the face of a mesh that stands for a thing, such as a game cartridge. */
export class Cover {
  private readonly surface = new Surface({ face: 'solid' });
  private last: (CoverContent & { image: HTMLImageElement | null }) | null = null;
  private revision = 0;

  get material(): THREE.Material {
    return this.surface.mesh.material;
  }

  show({ name, image = null, hue, band }: CoverContent): void {
    const last = this.last;
    if (last && last.name === name && last.image === image && last.hue === hue && last.band === band) return;
    this.last = { name, image, hue, band };
    const { w, h } = COVER_PX;
    this.surface.paint(`${++this.revision}`, w, h, (ctx) => {
      const bg = ctx.createLinearGradient(0, 0, 0, h);
      bg.addColorStop(0, `hsl(${hue} 45% 32%)`);
      bg.addColorStop(1, `hsl(${hue + 20} 50% 14%)`);
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, w, h);

      const write = (top: number, height: number): void => {
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const all = lines(ctx, name, COVER_NAME, w - 14, Math.max(1, Math.floor(height / 20)));
        ctx.fillStyle = INK;
        const y = top + height / 2 - ((all.length - 1) * 20) / 2;
        all.forEach((line, i) => ctx.fillText(line, w / 2, y + i * 20));
      };

      if (loaded(image) && image.naturalHeight >= image.naturalWidth) {
        const scale = Math.max(w / image.naturalWidth, h / image.naturalHeight);
        const iw = image.naturalWidth * scale;
        const ih = image.naturalHeight * scale;
        ctx.drawImage(image, (w - iw) / 2, (h - ih) / 2, iw, ih);
      } else if (loaded(image)) {
        const ih = (w * image.naturalHeight) / image.naturalWidth;
        ctx.drawImage(image, 0, 10, w, ih);
        write(10 + ih, h - 10 - ih);
      } else {
        write(10, h - 10);
      }
      ctx.fillStyle = band;
      ctx.fillRect(0, 0, w, 8);
    });
  }

  dispose(): void {
    this.surface.dispose();
  }
}

/**
 * A picture made small: a JPEG as base64 (no `data:` prefix) of at most `maxLength` characters, no more than
 * `long` on its long side and `short` on its short one. Null when that cannot be done.
 */
export async function shrinkPicture(dataUrl: string, short: number, long: number, maxLength: number): Promise<string | null> {
  const img = new Image();
  try {
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('not an image'));
      img.src = dataUrl;
    });
  } catch {
    return null;
  }
  if (img.naturalWidth === 0 || img.naturalHeight === 0) return null;
  const scale = Math.min(1, long / Math.max(img.naturalWidth, img.naturalHeight), short / Math.min(img.naturalWidth, img.naturalHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  for (const quality of [0.74, 0.5, 0.3]) {
    const b64 = canvas.toDataURL('image/jpeg', quality).split(',')[1] ?? '';
    if (b64 && b64.length <= maxLength) return b64;
  }
  return null;
}
