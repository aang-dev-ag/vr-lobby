import * as THREE from 'three';
import type { GraphicsProfile } from '../scene/graphicsProfile.ts';
import { wrapLabel } from './worldView.ts';

/** How long something the agent said stays readable, on the page and in VR. */
export const CAPTION_MS = 8000;

const FADE_MS = 600;
const DISTANCE_M = 1.2;
const BELOW_EYES_M = 0.22;
const TEXT_HEIGHT_M = 0.036;
const MAX_WIDTH_EM = 24;
/** A long caption is cut here in VR; the page shows all of it. */
const MAX_LINES = 12;

/** Between the upper edge of a panel and a caption above it. */
const GAP_M = 0.05;

/** A panel in the room that a caption must not lie over. */
export interface CaptionObstacle {
  /** The middle of it. */
  position: { x: number; z: number };
  /** Its width, and the height of its upper edge. */
  width: number;
  top: number;
}

/**
 * How high the middle of a caption has to be so that `head` sees it above `panel`; `usual` where the panel
 * is out of its way. `x`,`z` is where the caption stands, `width` and `height` are its size.
 */
export function captionHeight(
  usual: number,
  caption: { x: number; z: number; width: number; height: number },
  head: { x: number; y: number; z: number },
  panel: CaptionObstacle | null,
): number {
  if (!panel) return usual;
  const cx = caption.x - head.x;
  const cz = caption.z - head.z;
  const px = panel.position.x - head.x;
  const pz = panel.position.z - head.z;
  const captionDist = Math.hypot(cx, cz);
  const panelDist = Math.max(0.1, Math.hypot(px, pz));
  const apart = Math.abs(Math.atan2(cx * pz - cz * px, cx * px + cz * pz));
  if (apart > Math.atan(caption.width / 2 / captionDist) + Math.atan(panel.width / 2 / panelDist)) return usual;
  // The panel's edge as seen from the head, carried over to where the caption stands.
  const edge = head.y + ((panel.top - head.y) * captionDist) / panelDist;
  return Math.max(usual, edge + GAP_M + caption.height / 2);
}

/**
 * What the player's agent says, as a panel in the room: the page around the canvas cannot be seen in
 * VR. It appears in front of the player and stays put there, so it can be looked away from, above the
 * agent's panel if that is there. One draw
 * call while it shows, none otherwise.
 */
export class CaptionPanel {
  readonly group = new THREE.Group();
  private readonly geometry = new THREE.PlaneGeometry(1, 1);
  private readonly em: number;
  private mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial> | null = null;
  private untilMs = 0;
  /** Where the player's head was when it appeared. */
  private readonly head = new THREE.Vector3();

  constructor(profile?: Pick<GraphicsProfile, 'id'>) {
    this.group.name = 'agent-caption';
    this.group.userData.passing = true;
    this.em = profile?.id === 'steam-frame' ? 40 : 56;
  }

  get visible(): boolean {
    return this.mesh !== null;
  }

  /** `head` and `forward` in the room frame; `nowMs` on the clock of `update`. Replaces a caption that is still showing. */
  show(text: string, head: THREE.Vector3, forward: THREE.Vector3, nowMs: number, panel: CaptionObstacle | null = null): void {
    this.hide();
    const canvas = this.draw(text);
    if (!canvas) return;
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    const mesh = new THREE.Mesh(
      this.geometry,
      // Seen through whatever stands in between, like the pointer dots: it is there to be read.
      new THREE.MeshBasicMaterial({ map: texture, transparent: true, depthTest: false, depthWrite: false }),
    );
    mesh.renderOrder = 20;
    const metres = TEXT_HEIGHT_M / this.em;
    mesh.scale.set(canvas.width * metres, canvas.height * metres, 1);
    // Straight ahead at the player's height, also when they are looking at the floor or the sky.
    const flat = Math.hypot(forward.x, forward.z);
    const x = flat > 1e-3 ? forward.x / flat : 0;
    const z = flat > 1e-3 ? forward.z / flat : -1;
    mesh.position.set(head.x + x * DISTANCE_M, head.y - BELOW_EYES_M, head.z + z * DISTANCE_M);
    this.group.add(mesh);
    this.mesh = mesh;
    this.head.copy(head);
    this.keepClear(panel);
    this.untilMs = nowMs + CAPTION_MS;
  }

  /** `panel`: what it must not lie over now. It moves up for a panel that opens or grows, and stays there. */
  update(nowMs: number, panel: CaptionObstacle | null = null): void {
    if (!this.mesh) return;
    this.keepClear(panel);
    const leftMs = this.untilMs - nowMs;
    if (leftMs <= 0) this.hide();
    else this.mesh.material.opacity = Math.min(1, leftMs / FADE_MS);
  }

  private keepClear(panel: CaptionObstacle | null): void {
    const { position, scale } = this.mesh!;
    position.y = captionHeight(position.y, { x: position.x, z: position.z, width: scale.x, height: scale.y }, this.head, panel);
    this.mesh!.lookAt(this.head);
  }

  hide(): void {
    if (!this.mesh) return;
    this.group.remove(this.mesh);
    this.mesh.material.map?.dispose();
    this.mesh.material.dispose();
    this.mesh = null;
  }

  dispose(): void {
    this.hide();
    this.geometry.dispose();
    this.group.removeFromParent();
  }

  private draw(text: string): HTMLCanvasElement | null {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    const { em } = this;
    const font = `500 ${em}px -apple-system, "Segoe UI", Roboto, sans-serif`;
    ctx.font = font;
    const lines = wrapLabel(text, (s) => ctx.measureText(s).width, em * MAX_WIDTH_EM);
    if (lines.length === 0) return null;
    if (lines.length > MAX_LINES) {
      lines.length = MAX_LINES;
      lines[MAX_LINES - 1] += ' …';
    }
    const pad = em * 0.7;
    const lineHeight = em * 1.3;
    canvas.width = Math.ceil(Math.max(...lines.map((s) => ctx.measureText(s).width)) + pad * 2);
    canvas.height = Math.ceil(lines.length * lineHeight + pad * 1.4);
    ctx.font = font; // Resizing the canvas reset it.
    ctx.fillStyle = 'rgba(11, 22, 38, 0.86)';
    ctx.beginPath();
    ctx.roundRect(0, 0, canvas.width, canvas.height, em * 0.5);
    ctx.fill();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#eaf3fc';
    lines.forEach((s, i) => ctx.fillText(s, canvas.width / 2, pad * 0.7 + (i + 0.5) * lineHeight));
    return canvas;
  }
}
