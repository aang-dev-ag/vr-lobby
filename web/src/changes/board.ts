/**
 * The board of changes: what arrived with the page's updates, newest first. It stands at a fixed place in
 * the room, the same for both players, for them to walk up to. Each page draws its own, and marks what its
 * player has not yet said they read.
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
const WIDTH_M = 0.9;
const HEIGHT_M = (WIDTH_M * H) / W;
/** Where it stands: left of the desk and clear of the screens, turned towards the seats. */
export const BOARD_POSITION: Readonly<[number, number, number]> = [-2.6, 1.45, 1.15];
const BOARD_YAW_RAD = Math.atan2(2.6, 0.8);
const POST_M = 0.04;
/** For moving it: it stands on its group's origin. */
export const BOARD_BOUNDS: Readonly<{ width: number; height: number; depth: number }> = { width: WIDTH_M, height: BOARD_POSITION[1] + HEIGHT_M / 2, depth: 0.12 };

/** Of the sheet's corners, in the same pixels as the canvas. */
const CORNER_PX = 36;

const PAD = 40;
const LIST_TOP = 120;
const FOOTER_Y = H - 120;
const FONT = '"Segoe UI", system-ui, sans-serif';
/** How far a thumbstick or wheel has to scroll to turn a page, in pixels. */
const SCROLL_PAGE_PX = 220;

type Button = 'newer' | 'older' | 'read';
const BUTTONS: Readonly<Record<Button, { x: number; w: number; label: string }>> = {
  newer: { x: PAD, w: 260, label: '◀ Newer' },
  older: { x: PAD + 280, w: 260, label: 'Older ▶' },
  read: { x: W - PAD - 260, w: 260, label: 'Mark read' },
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

export interface BoardOptions {
  changes?: readonly Change[];
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  /** Given, a live update that brings changes is also announced aloud. */
  announce?: AnnouncerOptions;
}

export class ChangeBoard implements ScenePanel {
  readonly group = new THREE.Group();
  private readonly changes: readonly Change[];
  private readonly storage: Pick<Storage, 'getItem' | 'setItem'> | null;
  private readonly announcer: Announcer | null;
  private readonly canvas = document.createElement('canvas');
  private readonly texture: THREE.CanvasTexture;
  private readonly mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
  /** The sheet's other side: plain, so that nothing shows through it and no text reads backwards. */
  private readonly back: THREE.Mesh<THREE.ShapeGeometry, THREE.MeshBasicMaterial>;
  private readonly postGeometry: THREE.BoxGeometry;
  private readonly postMaterial = new THREE.MeshBasicMaterial({ color: 0x1e3a56 });
  private hovered: Button | null = null;
  /** The index of the first change of each page shown so far; the last is the page that is up. */
  private starts = [0];
  private next = 0;
  private scrolled = 0;
  /** How many of the newest changes are marked as new. */
  private fresh: number;

  /** `updated`: this build took over from an older one, so it has something to announce. */
  constructor(updated: boolean, { changes = BUILD_CHANGES, storage = safeStorage(), announce }: BoardOptions = {}) {
    this.changes = changes;
    this.storage = storage;
    this.announcer = announce ? new Announcer(updated, changes[0], announce, storage) : null;
    this.group.name = 'change-board';
    const [x, y, z] = BOARD_POSITION;
    this.group.position.set(x, 0, z);
    this.group.rotation.y = BOARD_YAW_RAD;
    this.canvas.width = W;
    this.canvas.height = H;
    this.texture = new THREE.CanvasTexture(this.canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.anisotropy = 4;
    this.mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(WIDTH_M, HEIGHT_M),
      new THREE.MeshBasicMaterial({ map: this.texture, transparent: true, toneMapped: false }),
    );
    this.mesh.position.y = y;
    this.back = new THREE.Mesh(
      new THREE.ShapeGeometry(sheetShape()),
      new THREE.MeshBasicMaterial({ color: 0x0a121e, toneMapped: false }),
    );
    this.back.position.y = y;
    this.back.rotation.y = Math.PI;
    // Two posts to the floor, behind the sheet, so that it stands in the room and does not hang in it.
    const post = y + HEIGHT_M / 2;
    this.postGeometry = new THREE.BoxGeometry(POST_M, post, POST_M);
    for (const side of [-1, 1]) {
      const leg = new THREE.Mesh(this.postGeometry, this.postMaterial);
      leg.position.set(side * (WIDTH_M / 2 - POST_M), post / 2, -POST_M);
      this.group.add(leg);
    }
    this.group.add(this.back, this.mesh);
    const seen = this.seen;
    this.fresh = unseenChanges(changes, seen).length;
    // A first visit has no news: what is there now is where the news starts from.
    if (!seen) this.markRead();
    this.draw();
  }

  private get seen(): string | null {
    try {
      return this.storage?.getItem(SEEN_KEY) || null;
    } catch {
      return null;
    }
  }

  private markRead(): void {
    this.fresh = 0;
    const newest = this.changes[0];
    if (!newest) return;
    try {
      this.storage?.setItem(SEEN_KEY, newest.id);
    } catch {
      // Private browsing: the board will say "new" again next time.
    }
  }

  /** Once a frame. `ready`: the player is where they will hear and see an announcement. */
  update(ready: boolean, nowMs: number): void {
    this.announcer?.update(ready, nowMs);
  }

  /** Where the ray meets the board, in its pixels. */
  private hit(origin: THREE.Vector3, direction: THREE.Vector3): { x: number; y: number; dist: number } | null {
    this.mesh.updateWorldMatrix(true, false);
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
    if (button === 'read') return this.fresh > 0;
    return this.next < this.changes.length;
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
    this.draw();
  }

  press(): boolean {
    if (!this.hovered) return false;
    if (this.hovered === 'read') {
      this.markRead();
      this.hovered = null;
      this.draw();
    } else {
      this.turn(this.hovered);
    }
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
    if (!this.enabled(to)) return;
    if (to === 'older') this.starts.push(this.next);
    else this.starts.pop();
    if (!this.enabled(to)) this.hovered = null;
    this.draw();
  }

  dispose(): void {
    this.group.removeFromParent();
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
    this.back.geometry.dispose();
    this.back.material.dispose();
    this.postGeometry.dispose();
    this.postMaterial.dispose();
    this.texture.dispose();
  }

  private draw(): void {
    const ctx = this.canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, W, H);
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillStyle = '#0a121e';
    ctx.beginPath();
    ctx.roundRect(0, 0, W, H, CORNER_PX);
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

/** The sheet's outline, in metres, about its middle. */
function sheetShape(): THREE.Shape {
  const r = (CORNER_PX / W) * WIDTH_M;
  const x = WIDTH_M / 2 - r;
  const y = HEIGHT_M / 2 - r;
  return new THREE.Shape()
    .absarc(x, y, r, 0, Math.PI / 2, false)
    .absarc(-x, y, r, Math.PI / 2, Math.PI, false)
    .absarc(-x, -y, r, Math.PI, Math.PI * 1.5, false)
    .absarc(x, -y, r, Math.PI * 1.5, Math.PI * 2, false);
}

/** `localStorage`, which a browser may refuse even to name. */
function safeStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}
