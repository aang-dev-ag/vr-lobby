import * as THREE from 'three';
import { drawIcon, roundRect } from './draw.ts';
import { canvasMeasure, fontString, roughMeasure } from './fonts.ts';
import type { StatusIcon } from './status.ts';
import { Surface } from './surface.ts';
import { wrapText, type Measure } from './text.ts';
import { PALETTE, TYPE, WINDOW_M, WINDOW_PX, toneColor, type Tone } from './theme.ts';

/**
 * A short line in front of the player for what the page would say beside the room, which nobody in a
 * headset can see: it comes along with the head, low in view but above the talk strip, and goes by itself.
 */

const DISTANCE_M = 1.1;
/** How far under eye level, above the talk strip (world/talkIndicator.ts sits at 33.4°). */
const BELOW_EYES_DEG = 23;
const BELOW_EYES_M = DISTANCE_M * Math.tan(THREE.MathUtils.degToRad(BELOW_EYES_DEG));
const FOLLOW_RATE = 6;
const FADE_MS = 500;
const MIN_MS = 4000;
const MAX_MS = 9000;
const MS_PER_CHAR = 60;
const MAX_TEXT_PX = 760;
const LINES = 3;
const PAD = 28;
const ICON = 40;

const ICONS: Partial<Record<Tone, StatusIcon>> = { good: 'check', warn: 'alert', bad: 'alert' };

/** What a line of the page's status is about, from how it reads. */
export function noticeTone(text: string): Tone {
  if (/^(error|signaling error)\b|\bfailed\b|\bunavailable\b|\bnot reachable\b/i.test(text)) return 'bad';
  if (/\bdisconnected\b|\bnot running\b|\bneeds?\b|\bcancelled\b|\bnot valid\b|\bpaused\b/i.test(text)) return 'warn';
  return 'plain';
}

export const noticeMs = (text: string): number => Math.min(MAX_MS, Math.max(MIN_MS, text.length * MS_PER_CHAR));

export class Notices {
  readonly group = new THREE.Group();
  private surface: Surface | null = null;
  private measure: Measure | null = null;
  private text = '';
  private untilMs = 0;
  private lastMs = 0;
  private placed = false;
  private readonly target = new THREE.Vector3();

  constructor() {
    this.group.name = 'ui-notices';
    this.group.userData.passing = true;
    this.group.visible = false;
  }

  get current(): string | null {
    return this.group.visible || this.lastMs < this.untilMs ? this.text : null;
  }

  /** Replaces what is there. The same words again only stay longer. `nowMs` on the clock of `update`. */
  show(text: string, nowMs: number, tone: Tone = noticeTone(text)): void {
    const line = text.trim().slice(0, 300);
    if (line === '') return;
    this.untilMs = nowMs + noticeMs(line);
    this.lastMs = nowMs;
    if (line === this.text && this.group.visible) return;
    this.text = line;
    this.paint(line, tone);
  }

  private paint(line: string, tone: Tone): void {
    this.surface ??= this.build();
    this.measure ??= this.ruler();
    const icon = ICONS[tone];
    const lead = icon ? ICON + 18 : 0;
    const lines = wrapText(line, TYPE.body, MAX_TEXT_PX, LINES, this.measure);
    const w = Math.ceil(Math.max(...lines.map((s) => this.measure!(s, TYPE.body)))) + lead + PAD * 2;
    const h = lines.length * TYPE.body.line + PAD * 1.4;
    this.surface.paint(`${tone} ${line}`, w, h, (ctx) => {
      roundRect(ctx, 0, 0, w, h, TYPE.body.line * 0.7);
      ctx.fillStyle = PALETTE.panel;
      ctx.fill();
      if (icon) drawIcon(ctx, icon, PAD, (h - ICON) / 2, ICON, toneColor(tone));
      ctx.font = fontString(TYPE.body);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = PALETTE.ink;
      lines.forEach((s, i) => ctx.fillText(s, PAD + lead, PAD * 0.7 + TYPE.body.line * (i + 0.5)));
    });
    const metres = WINDOW_M / WINDOW_PX;
    this.surface.resize(w * metres, h * metres);
  }

  private ruler(): Measure {
    const ctx = typeof document === 'undefined' ? null : document.createElement('canvas').getContext('2d');
    return ctx ? canvasMeasure(ctx) : roughMeasure;
  }

  private build(): Surface {
    const surface = new Surface({ overlay: 21 });
    this.group.add(surface.mesh);
    return surface;
  }

  /** Once a frame. `show`: whether it can be seen at all (in VR); it runs out either way. */
  update(nowMs: number, head: THREE.Vector3, forward: THREE.Vector3, dtSec: number, show = true): void {
    this.lastMs = nowMs;
    const leftMs = this.untilMs - nowMs;
    if (!this.surface || leftMs <= 0 || !show) {
      this.group.visible = false;
      this.placed = false;
      return;
    }
    const flat = Math.hypot(forward.x, forward.z) || 1;
    this.target.set(head.x + (forward.x / flat) * DISTANCE_M, head.y - BELOW_EYES_M, head.z + (forward.z / flat) * DISTANCE_M);
    this.group.position.lerp(this.target, this.placed ? 1 - Math.exp(-FOLLOW_RATE * dtSec) : 1);
    this.group.lookAt(head);
    this.surface.mesh.material.opacity = Math.min(1, leftMs / FADE_MS);
    this.group.visible = true;
    this.placed = true;
  }

  dispose(): void {
    this.surface?.dispose();
    this.surface = null;
    this.group.removeFromParent();
  }
}
