import * as THREE from 'three';
import { labelPxFor } from '../scene/displaySettings.ts';
import type { GraphicsProfile } from '../scene/graphicsProfile.ts';
import { defaultMeasure } from '../ui/fonts.ts';
import { HudPanel, type HudObstacle } from '../ui/hud.ts';
import { wrapText } from '../ui/text.ts';
import { TYPE } from '../ui/theme.ts';

type CaptionProfile = Pick<GraphicsProfile, 'id'> & Partial<Pick<GraphicsProfile, 'worldDetail'>>;

function captionDensity(profile?: CaptionProfile): number {
  return labelPxFor(profile?.worldDetail ?? (profile?.id === 'steam-frame' ? 'low' : 'normal')) / TYPE.body.size;
}

/** How long something the agent said stays readable, on the page and in VR. */
export const CAPTION_MS = 8000;

const MAX_WIDTH_EM = 24;
/** A long caption is cut here in VR; the page shows all of it. */
const MAX_LINES = 12;

/**
 * What the player's agent says, as a panel in the room: the page around the canvas cannot be seen in
 * VR. It appears in front of the player and stays put there, so it can be looked away from, above the
 * agent's panel and whatever else is in view (ui/hud.ts). One draw call while it shows, none otherwise.
 */
export class CaptionPanel {
  private readonly panel: HudPanel;
  private untilMs = 0;

  constructor(profile?: CaptionProfile) {
    // Canvas pixels for the height of a letter: fewer on the headset that draws it itself.
    this.panel = new HudPanel('caption', captionDensity(profile));
  }

  setProfile(profile?: CaptionProfile): void {
    this.panel.setDensity(captionDensity(profile));
  }

  get group(): THREE.Group {
    return this.panel.group;
  }

  get visible(): boolean {
    return this.panel.visible;
  }

  /** `head` and `forward` in the room frame; `nowMs` on the clock of `update`. Replaces a caption that is still showing. */
  show(text: string, head: THREE.Vector3, forward: THREE.Vector3, nowMs: number, obstacle: HudObstacle | null = null): void {
    this.hide();
    // No blank lines: there are only so many.
    const said = text.replace(/\s*\n\s*/g, '\n').trim();
    if (said === '') return;
    const lines = wrapText(said, TYPE.body, TYPE.body.size * MAX_WIDTH_EM, MAX_LINES, defaultMeasure());
    if (!this.panel.paint(said, { lines, font: TYPE.body, center: true })) return;
    this.panel.follow(head, forward, 0, CAPTION_MS, obstacle);
    this.untilMs = nowMs + CAPTION_MS;
  }

  /** `obstacle`: what it must not lie over now. It moves up for a panel that opens or grows, and stays there. */
  update(nowMs: number, obstacle: HudObstacle | null = null): void {
    if (!this.visible) return;
    const leftMs = this.untilMs - nowMs;
    if (leftMs <= 0) this.hide();
    else this.panel.stay(leftMs, obstacle);
  }

  hide(): void {
    this.panel.release();
  }

  dispose(): void {
    this.panel.dispose();
  }
}
