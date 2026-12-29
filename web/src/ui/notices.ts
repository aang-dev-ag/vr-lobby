import * as THREE from 'three';
import { drawIcon } from './draw.ts';
import { defaultMeasure } from './fonts.ts';
import { HUD_PAD, HudPanel, type HudLead } from './hud.ts';
import type { StatusIcon } from './status.ts';
import { wrapText } from './text.ts';
import { TYPE, toneColor, type Tone } from './theme.ts';

/**
 * A short line in front of the player for what the page would say beside the room, which nobody in a
 * headset can see: it comes along with the head, low in view but above the talk strip (hud.ts), and goes
 * by itself.
 */

const MIN_MS = 4000;
const MAX_MS = 9000;
const MS_PER_CHAR = 60;
const MAX_TEXT_PX = 760;
const LINES = 3;
const ICON = 40;

const ICONS: Partial<Record<Tone, StatusIcon>> = { good: 'check', warn: 'alert', bad: 'alert' };

/** What a line of the page's status is about, from how it reads. */
export function noticeTone(text: string): Tone {
  if (/^(error|signaling error)\b|\bfailed\b|\bunavailable\b|\bnot reachable\b/i.test(text)) return 'bad';
  if (/\bdisconnected\b|\bnot running\b|\bneeds?\b|\bcancelled\b|\bnot valid\b|\bpaused\b/i.test(text)) return 'warn';
  return 'plain';
}

export const noticeMs = (text: string): number => Math.min(MAX_MS, Math.max(MIN_MS, text.length * MS_PER_CHAR));

function iconLead(tone: Tone): HudLead | undefined {
  const icon = ICONS[tone];
  return icon && { width: ICON + 18, draw: (ctx, midY) => drawIcon(ctx, icon, HUD_PAD, midY - ICON / 2, ICON, toneColor(tone)) };
}

export class Notices {
  private readonly panel = new HudPanel('notice');
  private text = '';
  private untilMs = 0;
  private lastMs = 0;

  get group(): THREE.Group {
    return this.panel.group;
  }

  get current(): string | null {
    return this.panel.visible || this.lastMs < this.untilMs ? this.text : null;
  }

  /** Replaces what is there. The same words again only stay longer. `nowMs` on the clock of `update`. */
  show(text: string, nowMs: number, tone: Tone = noticeTone(text)): void {
    const line = text.trim().slice(0, 300);
    if (line === '') return;
    this.untilMs = nowMs + noticeMs(line);
    this.lastMs = nowMs;
    if (line === this.text && this.panel.visible) return;
    this.text = line;
    const lines = wrapText(line, TYPE.body, MAX_TEXT_PX, LINES, defaultMeasure());
    this.panel.paint(`${tone} ${line}`, { lines, font: TYPE.body, lead: iconLead(tone) });
  }

  /** Once a frame. `show`: whether it can be seen at all (in VR); it runs out either way. */
  update(nowMs: number, head: THREE.Vector3, forward: THREE.Vector3, dtSec: number, show = true): void {
    this.lastMs = nowMs;
    const leftMs = this.untilMs - nowMs;
    if (leftMs <= 0 || !show) this.panel.hide();
    else this.panel.follow(head, forward, dtSec, leftMs);
  }

  dispose(): void {
    this.panel.dispose();
  }
}
