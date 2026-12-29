/**
 * The board of changes in the room: what arrived with the page's updates, newest first. It opens by itself
 * in VR when there is something this player has not closed it on yet. Each page draws its own.
 */
import * as THREE from 'three';
import type { ScenePanel } from '../scene/lobbyScene.ts';
import { wrapLabel } from '../world/worldView.ts';
import { Announcer, type AnnouncerOptions } from './announcer.ts';
import { unseenChanges, type Change } from './log.ts';

declare const __CHANGES__: readonly Change[] | undefined;

const BUILD_CHANGES: readonly Change[] = typeof __CHANGES__ === 'undefined' ? [] : __CHANGES__;

export const SEEN_KEY = 'vr-lobby.changesSeen';

const W = 1024;
const H = 1024;
const WIDTH_M = 0.7;
const HEIGHT_M = (WIDTH_M * H) / W;
const DISTANCE_M = 1.3;
/** To the left of straight ahead, so that it does not stand in front of the friend. */
const ASIDE_RAD = (24 * Math.PI) / 180;
const BELOW_EYES_M = 0.08;

const PAD = 40;
const LIST_TOP = 120;
const FOOTER_Y = H - 120;
const FONT = '"Segoe UI", system-ui, sans-serif';
/** How far a thumbstick or wheel has to scroll to turn a page, in pixels. */
const SCROLL_PAGE_PX = 220;

type Button = 'newer' | 'older' | 'close';
const BUTTONS: Readonly<Record<Button, { x: number; w: number; label: string }>> = {
  newer: { x: PAD, w: 260, label: '◀ Newer' },
  older: { x: PAD + 280, w: 260, label: 'Older ▶' },
  close: { x: W - PAD - 260, w: 260, label: 'Close' },
};
const BUTTON_H = 84;

interface Line {
  text: string;
  font: string;
  color: string;
  height: number;
}

function lines(ctx: CanvasRenderingContext2D, change: Change, fresh: boolean): Line[] {
  const wrap = (text: string, font: string, color: string, height: number, max: number): Line[] => {
    ctx.font = `${font} ${FONT}`;
    const out = wrapLabel(text, (s) => ctx.measureText(s).width, W - 2 * PAD - 24);
    if (out.length > max) {
      out.length = max;
      out[max - 1] += ' …';
    }
    return out.map((t) => ({ text: t, font, color, height }));
  };
  const when = new Date(change.at).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  return [
    ...wrap(change.title, '600 34px', fresh ? '#bbf7d0' : '#eaf3fc', 44, 3),
    ...(change.tryIt ? wrap(`Try: ${change.tryIt}`, '30px', '#7dd3fc', 40, 4) : []),
    ...wrap(`${fresh ? 'New · ' : ''}${change.who} · ${when}`, '26px', 'rgba(186, 212, 238, 0.85)', 36, 1),
  ];
}

export interface BoardOptions {
  changes?: readonly Change[];
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  /** Given, a live update that brings changes is also announced aloud. */
  announce?: AnnouncerOptions;
}

export class ChangeBoard implements ScenePanel {
  private readonly changes: readonly Change[];
  private readonly storage: Pick<Storage, 'getItem' | 'setItem'> | null;
  readonly group = new THREE.Group();
  private readonly canvas = document.createElement('canvas');
  private readonly texture: THREE.CanvasTexture;
  private readonly mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
  private hovered: Button | null = null;
  /** The index of the first change of each page shown so far; the last is the page that is up. */
  private starts = [0];
  private next = 0;
  private scrolled = 0;
  private fresh = 0;
  /** Waiting for a moment to open by itself. */
  private pending: boolean;
  private readonly announcer: Announcer | null;

  /** `updated`: this build took over from an older one, so there is news even to a player never seen before. */
  constructor(
    updated: boolean,
    private readonly pose: () => { pos: THREE.Vector3; forward: THREE.Vector3 },
    { changes = BUILD_CHANGES, storage = safeStorage(), announce }: BoardOptions = {},
  ) {
    this.changes = changes;
    this.storage = storage;
    this.announcer = announce ? new Announcer(updated, changes[0], announce, storage) : null;
    this.group.name = 'change-board';
    this.group.visible = false;
    this.canvas.width = W;
    this.canvas.height = H;
    this.texture = new THREE.CanvasTexture(this.canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.anisotropy = 4;
    this.mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(WIDTH_M, HEIGHT_M),
      new THREE.MeshBasicMaterial({ map: this.texture, transparent: true, depthTest: false, depthWrite: false, toneMapped: false }),
    );
    this.mesh.renderOrder = 17;
    this.group.add(this.mesh);
    const seen = this.seen;
    this.pending = changes.length > 0 && (seen ? unseenChanges(changes, seen).length > 0 : updated);
    // A first visit has no news: what is there now is where the news starts from.
    if (!seen && !updated) this.markSeen();
  }

  get visible(): boolean {
    return this.group.visible;
  }

  /** There are changes this player has not looked at. */
  get unread(): boolean {
    return !this.visible && (this.pending || unseenChanges(this.changes, this.seen).length > 0);
  }

  private get seen(): string | null {
    try {
      return this.storage?.getItem(SEEN_KEY) || null;
    } catch {
      return null;
    }
  }

  private markSeen(): void {
    const newest = this.changes[0];
    if (!newest) return;
    try {
      this.storage?.setItem(SEEN_KEY, newest.id);
    } catch {
      // Private browsing: the board will say "new" again next time.
    }
  }

  /** Puts it where the player is looking from now. */
  show(): void {
    const { pos: head, forward } = this.pose();
    const flat = Math.atan2(forward.x, forward.z) || 0;
    const yaw = flat + ASIDE_RAD;
    this.mesh.position.set(head.x + Math.sin(yaw) * DISTANCE_M, head.y - BELOW_EYES_M, head.z + Math.cos(yaw) * DISTANCE_M);
    this.mesh.lookAt(head);
    this.fresh = unseenChanges(this.changes, this.seen).length;
    this.pending = false;
    this.starts = [0];
    this.group.visible = true;
    this.draw();
  }

  hide(): void {
    if (!this.visible) return;
    this.group.visible = false;
    this.hovered = null;
    this.markSeen();
  }

  toggle(): void {
    if (this.visible) this.hide();
    else this.show();
  }

  /** Once a frame; `seated`: false in the first frames of VR, before the player is at their seat. */
  update(inVR: boolean, seated: boolean, nowMs: number): void {
    this.announcer?.update(!inVR || seated, nowMs);
    if (inVR && seated && this.pending) this.show();
  }

  /** Where the ray meets the board, in its pixels. */
  private hit(origin: THREE.Vector3, direction: THREE.Vector3): { x: number; y: number; dist: number } | null {
    if (!this.visible) return null;
    this.mesh.updateMatrixWorld();
    const toLocal = this.mesh.matrixWorld.clone().invert();
    const o = origin.clone().applyMatrix4(toLocal);
    const d = direction.clone().transformDirection(toLocal);
    if (d.z > -1e-4 || o.z <= 0) return null;
    const dist = -o.z / d.z;
    const x = ((o.x + d.x * dist) / WIDTH_M + 0.5) * W;
    const y = (0.5 - (o.y + d.y * dist) / HEIGHT_M) * H;
    return x >= 0 && x <= W && y >= 0 && y <= H ? { x, y, dist } : null;
  }

  private enabled(button: Button): boolean {
    if (button === 'newer') return this.starts.length > 1;
    return button === 'close' || this.next < this.changes.length;
  }

  intersect(origin: THREE.Vector3, direction: THREE.Vector3): number | null {
    return this.hit(origin, direction)?.dist ?? null;
  }

  aim(origin: THREE.Vector3, direction: THREE.Vector3): number | null {
    const at = this.hit(origin, direction);
    const button =
      at && at.y >= FOOTER_Y && at.y <= FOOTER_Y + BUTTON_H
        ? ((Object.keys(BUTTONS) as Button[]).find((b) => at.x >= BUTTONS[b].x && at.x <= BUTTONS[b].x + BUTTONS[b].w) ?? null)
        : null;
    this.hover(button && this.enabled(button) ? button : null);
    return at?.dist ?? null;
  }

  clearAim(): void {
    this.hover(null);
  }

  private hover(button: Button | null): void {
    if (button === this.hovered) return;
    this.hovered = button;
    if (this.visible) this.draw();
  }

  press(): boolean {
    if (this.hovered === 'close') this.hide();
    else if (this.hovered) this.turn(this.hovered);
    else return false;
    return true;
  }

  release(): void {}

  scroll(dy: number): void {
    this.scrolled += dy;
    if (Math.abs(this.scrolled) < SCROLL_PAGE_PX) return;
    this.turn(this.scrolled > 0 ? 'older' : 'newer');
    this.scrolled = 0;
  }

  private turn(to: 'newer' | 'older'): void {
    if (!this.visible || !this.enabled(to)) return;
    if (to === 'older') this.starts.push(this.next);
    else this.starts.pop();
    if (!this.enabled(to)) this.hovered = null;
    this.draw();
  }

  dispose(): void {
    this.group.removeFromParent();
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
    this.texture.dispose();
  }

  private draw(): void {
    const ctx = this.canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, W, H);
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillStyle = 'rgba(10, 18, 30, 0.94)';
    ctx.beginPath();
    ctx.roundRect(0, 0, W, H, 36);
    ctx.fill();
    ctx.font = `600 46px ${FONT}`;
    ctx.fillStyle = '#eaf3fc';
    ctx.fillText('What’s new', PAD, 64);

    let y = LIST_TOP;
    let i = this.starts[this.starts.length - 1];
    for (; i < this.changes.length; i++) {
      const block = lines(ctx, this.changes[i], i < this.fresh);
      const height = block.reduce((sum, line) => sum + line.height, 0);
      // The first of a page is drawn whatever its height, so that every page moves on.
      if (y + height > FOOTER_Y - 16 && i > this.starts[this.starts.length - 1]) break;
      for (const line of block) {
        ctx.font = `${line.font} ${FONT}`;
        ctx.fillStyle = line.color;
        ctx.fillText(line.text, PAD, y + line.height / 2, W - 2 * PAD);
        y += line.height;
      }
      y += 28;
    }
    this.next = i;
    if (this.changes.length === 0) {
      ctx.font = `30px ${FONT}`;
      ctx.fillStyle = 'rgba(186, 212, 238, 0.85)';
      ctx.fillText('This build does not say what changed.', PAD, LIST_TOP + 40);
    }

    ctx.textAlign = 'center';
    ctx.font = `600 32px ${FONT}`;
    for (const name of Object.keys(BUTTONS) as Button[]) {
      const { x, w, label } = BUTTONS[name];
      ctx.globalAlpha = this.enabled(name) ? 1 : 0.35;
      ctx.beginPath();
      ctx.roundRect(x, FOOTER_Y, w, BUTTON_H, 18);
      ctx.fillStyle = this.hovered === name ? '#24405c' : '#152438';
      ctx.fill();
      if (this.hovered === name) {
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 6;
        ctx.stroke();
      }
      ctx.fillStyle = '#eaf3fc';
      ctx.fillText(label, x + w / 2, FOOTER_Y + BUTTON_H / 2);
    }
    ctx.globalAlpha = 1;
    this.texture.needsUpdate = true;
  }
}

/** `localStorage`, which a browser may refuse even to name. */
function safeStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}
