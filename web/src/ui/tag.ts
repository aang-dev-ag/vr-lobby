import * as THREE from 'three';
import { drawIcon, roundRect, type Ctx2D } from './draw.ts';
import { defaultMeasure, fontString } from './fonts.ts';
import { drawThrough } from './layers.ts';
import { paintGrip } from './paint.ts';
import { Surface } from './surface.ts';
import { wrapText } from './text.ts';
import { PALETTE } from './theme.ts';

/**
 * A label or a small sign that stands on or over a thing: words, or a glyph, on a rounded face. A name, what a
 * puppet says, the label of an object, a round button. It is painted again only when what it shows changes, so
 * it may be told what to show as often as its caller likes.
 */

export type TagGlyph = 'talk' | 'question' | 'cross' | 'previous' | 'next' | 'resize' | 'pause' | 'play';

export interface TagStyle {
  /** In the room, in metres: how high a letter of the words is (1 em), or how wide and high a sign with a glyph is. */
  size: number;
  /** Canvas pixels for `size`: how sharp it is. */
  px?: number;
  /**
   * What is behind it. `plate`: rounded; `pill`: round at both ends; `disc`: a circle with a ring, for a glyph;
   * `key`: a button with a glyph; `none`: nothing, for words printed on a thing.
   */
  face?: 'plate' | 'pill' | 'disc' | 'key' | 'none';
  /**
   * A face of a fixed size in ems, with one line of words on it, and the clear margin round it (where its edge
   * glows). Without it the face fits the words.
   */
  box?: { w: number; h: number; marginX?: number; marginY?: number };
  /** Where words that have no fixed face break, in ems, and after how many lines they are cut. */
  wrapEm?: number;
  maxLines?: number;
  /** Turns to whoever looks at it, about the vertical only, so that it stays level. A scale of its parents is then lost. */
  upright?: boolean;
  /** Its draw order (layers.ts). */
  layer?: number;
  /** Seen through what stands in front of it (layers.ts, `drawThrough`). */
  through?: boolean;
}

export interface TagContent {
  text?: string;
  glyph?: TagGlyph;
  /** Of the words or the glyph. A disc's ring has it too. */
  color?: string | undefined;
  /** A line round the face. */
  edge?: string;
  /** The line is thicker and glows. */
  lit?: boolean;
}

const WEIGHT = 600;
/** Of a letter's height. */
const PAD = 0.4;
const LINE = 1.25;

/** Each drawn in a 0..1 box, which is the whole sign. */
function drawGlyph(ctx: Ctx2D, glyph: TagGlyph, color: string, px: number): void {
  ctx.fillStyle = color;
  if (glyph === 'cross') return drawIcon(ctx, 'cross', px * 0.1875, px * 0.1875, px * 0.625, color);
  if (glyph === 'resize') {
    ctx.save();
    ctx.scale(px / 54, px / 54);
    paintGrip(ctx, 54, 54, true, color);
    ctx.restore();
    return;
  }
  if (glyph === 'question') {
    ctx.font = fontString({ size: px * 0.5625, weight: 700 });
    ctx.fillText('?', px / 2, px * 0.53);
    return;
  }
  ctx.save();
  ctx.scale(px, px);
  ctx.beginPath();
  if (glyph === 'talk') {
    ctx.roundRect(0.234, 0.281, 0.531, 0.359, 0.141);
    ctx.moveTo(0.359, 0.61);
    ctx.lineTo(0.328, 0.781);
    ctx.lineTo(0.516, 0.625);
  } else if (glyph === 'pause') {
    ctx.rect(0.28, 0.25, 0.16, 0.5);
    ctx.rect(0.56, 0.25, 0.16, 0.5);
  } else {
    // `play` is the arrow of `next`: go on.
    const way = glyph === 'previous' ? -1 : 1;
    ctx.moveTo(0.5 + way * 0.25, 0.5);
    ctx.lineTo(0.5 - way * 0.19, 0.22);
    ctx.lineTo(0.5 - way * 0.19, 0.78);
  }
  ctx.fill();
  ctx.restore();
}

export class Tag {
  private readonly surface: Surface;
  private shown = '';
  private readonly style: TagStyle;

  constructor(style: TagStyle) {
    this.style = style;
    // A key is solid; the other faces are see-through or have none, which a cut would fray.
    this.surface = new Surface({ face: style.face === 'key' ? 'cut' : 'blend' });
    this.surface.mesh.material.toneMapped = false;
    if (style.layer !== undefined) this.surface.mesh.renderOrder = style.layer;
    if (style.through) {
      drawThrough(this.surface.mesh.material);
      this.surface.mesh.material.uniforms.uAlphaTest!.value = 0.5;
    }
    if (style.upright) keepUpright(this.surface.mesh);
    this.surface.mesh.visible = false;
  }

  /** What is put into the room; place it by its middle. */
  get mesh(): THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial> {
    return this.surface.mesh;
  }

  /** In the room, margin included; 0 while there is nothing to see. */
  get height(): number {
    return this.surface.mesh.visible ? this.surface.size.h : 0;
  }

  /** In the room, margin included; 0 while there is nothing to see. */
  get width(): number {
    return this.surface.mesh.visible ? this.surface.size.w : 0;
  }

  /** Turns it to the viewer (room frame). */
  face(viewer: THREE.Vector3): void {
    this.surface.mesh.lookAt(viewer);
  }

  /**
   * Shows `content`, painting only if it is not what is shown; with no words and no glyph it is hidden. True when
   * there is something to see. It changes `mesh.visible` only when the content changes.
   */
  show(content: TagContent): boolean {
    const { text = '', glyph, color = PALETTE.ink, edge, lit = false } = content;
    const key = [text, glyph ?? '', color, edge ?? '', lit ? 'lit' : ''].join('\u0000');
    const something = glyph !== undefined || text.trim() !== '';
    if (key === this.shown) return something;
    this.shown = key;
    this.surface.mesh.visible = something;
    if (!something) return false;

    const { size, box, face = 'plate', wrapEm = 18, maxLines = 24 } = this.style;
    const px = this.style.px ?? 40;
    const font = { size: px, weight: WEIGHT };
    const measure = defaultMeasure();
    const lines = glyph !== undefined ? [] : box ? [text] : wrapText(text.replace(/[^\S\n]+/g, ' '), font, px * wrapEm, maxLines, measure);
    const marginX = (box?.marginX ?? 0) * px;
    const marginY = (box?.marginY ?? 0) * px;
    let faceW: number;
    let faceH: number;
    if (glyph !== undefined) faceW = faceH = px;
    else if (box) [faceW, faceH] = [box.w * px, box.h * px];
    else {
      faceW = Math.max(...lines.map((line) => measure(line, font))) + 2 * PAD * px;
      faceH = lines.length * LINE * px + PAD * px;
    }
    const w = Math.ceil(faceW + 2 * marginX);
    const h = Math.ceil(faceH + 2 * marginY);
    this.surface.resize((w / px) * size, (h / px) * size);
    this.surface.paint(key, w, h, (ctx) => {
      ctx.save();
      if (face !== 'none') {
        const round = face === 'disc';
        if (round) {
          ctx.beginPath();
          ctx.arc(w / 2, h / 2, w * 0.453, 0, Math.PI * 2);
        } else {
          roundRect(ctx, marginX, marginY, w - 2 * marginX, h - 2 * marginY, face === 'pill' ? faceH / 2 : face === 'key' ? px * 0.15 : px * 0.3);
        }
        ctx.fillStyle = face === 'key' ? PALETTE.button : PALETTE.tag;
        ctx.fill();
        const line = edge ?? (round ? color : undefined);
        if (line !== undefined) {
          ctx.strokeStyle = line;
          ctx.lineWidth = round ? px * 0.055 : px * (lit ? 0.19 : 0.095);
          if (lit) {
            ctx.shadowColor = line;
            ctx.shadowBlur = px * 0.375;
          }
          ctx.stroke();
          ctx.shadowBlur = 0;
        }
      }
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      // An agent may name a colour the canvas does not know: the words are then in ink.
      ctx.fillStyle = PALETTE.ink;
      ctx.fillStyle = color;
      if (glyph !== undefined) drawGlyph(ctx, glyph, color, px);
      else {
        ctx.font = fontString(font);
        // On a fixed face a long line is narrowed to fit.
        const room = box ? faceW - 1.44 * px : undefined;
        lines.forEach((line, i) => ctx.fillText(line, w / 2, box ? h / 2 : (PAD / 2 + (i + 0.5) * LINE) * px, room));
      }
      ctx.restore();
    });
    return true;
  }

  dispose(): void {
    this.surface.dispose();
  }
}

const at = new THREE.Vector3();
const eye = new THREE.Vector3();
const up = new THREE.Vector3(0, 1, 0);
const yaw = new THREE.Quaternion();

/**
 * A world-upright billboard rather than a Sprite: a Sprite copies the viewer camera's full orientation, so it rolls
 * and pitches whenever the viewer tilts their head. This only turns about the vertical, for each camera that draws it.
 */
function keepUpright(mesh: THREE.Mesh): void {
  mesh.onBeforeRender = (_renderer, _scene, camera) => {
    at.setFromMatrixPosition(mesh.matrixWorld);
    eye.setFromMatrixPosition(camera.matrixWorld);
    yaw.setFromAxisAngle(up, Math.atan2(eye.x - at.x, eye.z - at.z));
    mesh.matrixWorld.compose(at, yaw, mesh.scale);
  };
}
