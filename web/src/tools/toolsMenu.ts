/**
 * The tools menu: a small panel worn on the wrist, with one row per room tool. It appears when
 * the player raises a wrist and looks at it; pointing at a row with the other hand and pulling
 * the trigger (or pinching) switches that tool on or off for both players. Only its wearer
 * sees it. It sits in front of the room's other grabbable objects (the game table): the scene
 * talks to this menu, and the menu passes on whatever is not meant for it.
 */

import * as THREE from 'three';

export type ToolSource = 'left' | 'right' | 'flat';

/** What the menu passes pointing and grabbing on to (the game table). */
export interface ToolsMenuInner {
  aim(source: ToolSource, origin: THREE.Vector3, direction: THREE.Vector3): number | null;
  clearAim(source: ToolSource): void;
  setLocalHand(hand: 'left' | 'right', position: THREE.Vector3 | null, quaternion: THREE.Quaternion | null): void;
  press(source: ToolSource): boolean;
  release(source: ToolSource): void;
  releaseAll(): void;
}

export interface ToolItem {
  id: string;
  label: string;
  on: boolean;
}

export const PANEL_W = 0.34;
export const HEADER_H = 0.06;
export const ROW_H = 0.07;

export function panelHeight(rowCount: number): number {
  return HEADER_H + Math.max(1, rowCount) * ROW_H;
}

/**
 * Where a ray meets a panel, in the panel's own space (centred on its origin, facing +Z).
 * Returns the distance along the ray and the row under it (-1 on the header), or null when
 * the ray misses the panel or comes from behind it.
 */
export function panelHit(
  origin: { x: number; y: number; z: number },
  dir: { x: number; y: number; z: number },
  rowCount: number,
): { distance: number; row: number } | null {
  if (dir.z >= -1e-6 || origin.z <= 0) return null;
  const t = -origin.z / dir.z;
  const x = origin.x + dir.x * t;
  const y = origin.y + dir.y * t;
  const h = panelHeight(rowCount);
  if (Math.abs(x) > PANEL_W / 2 || Math.abs(y) > h / 2) return null;
  const fromTop = h / 2 - y;
  const row = fromTop < HEADER_H ? -1 : Math.min(rowCount - 1, Math.floor((fromTop - HEADER_H) / ROW_H));
  return { distance: t, row };
}

/** The panel is drawn at PANEL_W and worn at this scale (about 19 cm wide). */
export const WRIST_SCALE = 0.55;
/** The panel floats this far above the wrist so the hand does not cover it. */
const WRIST_LIFT_M = 0.1;

type Vec3 = { x: number; y: number; z: number };

/**
 * Whether the wrist menu should show: the wrist is raised close to the face and roughly where
 * the player is looking. Once showing it stays until the wrist clearly leaves, so it does not
 * flicker at the edge.
 */
export function wristMenuVisible(head: Vec3, forward: Vec3, wrist: Vec3, wasVisible: boolean): boolean {
  const dx = wrist.x - head.x;
  const dy = wrist.y - head.y;
  const dz = wrist.z - head.z;
  const dist = Math.hypot(dx, dy, dz);
  if (dist < 0.12) return false;
  const cos = (dx * forward.x + dy * forward.y + dz * forward.z) / (dist * (Math.hypot(forward.x, forward.y, forward.z) || 1));
  return wasVisible ? dist < 0.75 && cos > 0.64 : dist < 0.6 && cos > 0.8;
}

const CANVAS_PX_PER_M = 1500;

interface Panel {
  mesh: THREE.Mesh;
  canvas: HTMLCanvasElement;
  texture: THREE.CanvasTexture;
  inverse: THREE.Matrix4;
}

interface WristPose {
  pos: THREE.Vector3;
  tracked: boolean;
}

export class ToolsMenu implements ToolsMenuInner {
  readonly group = new THREE.Group();
  /** False while the game table is switched off: nothing is passed on to it. */
  innerEnabled = true;

  private readonly panels: Panel[] = [];
  private items: ToolItem[] = [];
  private readonly aims = new Map<ToolSource, string>();
  private drawnKey = '';
  private readonly wrists: Record<'left' | 'right', WristPose> = {
    left: { pos: new THREE.Vector3(), tracked: false },
    right: { pos: new THREE.Vector3(), tracked: false },
  };
  /** The wrist the panel is on right now, or null while it is not showing. */
  private mount: 'left' | 'right' | null = null;
  private readonly tmpOrigin = new THREE.Vector3();
  private readonly tmpDir = new THREE.Vector3();

  constructor(
    private readonly inner: ToolsMenuInner,
    private readonly onToggle: (id: string) => void,
    items: ToolItem[],
  ) {
    this.group.name = 'tools-menu';
    this.items = items.map((i) => ({ ...i }));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(PANEL_W * CANVAS_PX_PER_M);
    canvas.height = Math.round(panelHeight(this.items.length) * CANVAS_PX_PER_M);
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    const mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(PANEL_W, panelHeight(this.items.length)),
      // Drawn over the hand and the room so the wearer can always read it.
      new THREE.MeshBasicMaterial({ map: texture, transparent: true, depthTest: false }),
    );
    mesh.renderOrder = 9;
    mesh.scale.setScalar(WRIST_SCALE);
    mesh.visible = false;
    this.group.add(mesh);
    this.panels.push({ mesh, canvas, texture, inverse: new THREE.Matrix4() });
    this.draw();
  }

  /** True while the panel is showing on a wrist. */
  get showing(): boolean {
    return this.mount !== null;
  }

  /**
   * Call every frame with the player's head. Puts the panel on a raised wrist the player is
   * looking at (the left one first), facing the head, or hides it.
   */
  update(head: THREE.Vector3, forward: THREE.Vector3): void {
    const panel = this.panels[0];
    let next: 'left' | 'right' | null = null;
    for (const hand of this.mount === 'right' ? (['right', 'left'] as const) : (['left', 'right'] as const)) {
      const wrist = this.wrists[hand];
      if (wrist.tracked && wristMenuVisible(head, forward, wrist.pos, this.mount === hand)) {
        next = hand;
        break;
      }
    }
    if (next !== this.mount) {
      this.mount = next;
      if (this.aims.size > 0) {
        this.aims.clear();
        this.draw();
      }
    }
    panel.mesh.visible = next !== null;
    if (next === null) return;
    panel.mesh.position.copy(this.wrists[next].pos);
    panel.mesh.position.y += WRIST_LIFT_M;
    panel.mesh.lookAt(head);
    panel.mesh.updateMatrixWorld(true);
    panel.inverse.copy(panel.mesh.matrixWorld).invert();
  }

  setItem(id: string, on: boolean): void {
    const item = this.items.find((i) => i.id === id);
    if (!item || item.on === on) return;
    item.on = on;
    this.draw();
  }

  /** World position of a row's centre while the panel is showing, for automated tests. */
  rowWorldPosition(id: string): number[] | null {
    const row = this.items.findIndex((i) => i.id === id);
    const panel = this.panels[0];
    if (row < 0 || this.mount === null) return null;
    const y = panelHeight(this.items.length) / 2 - HEADER_H - (row + 0.5) * ROW_H;
    return new THREE.Vector3(0, y, 0).applyMatrix4(panel.mesh.matrixWorld).toArray();
  }

  private draw(): void {
    const hovered = new Set(this.aims.values());
    const key = this.items.map((i) => `${i.id}:${i.on}:${hovered.has(i.id)}`).join('|');
    if (key === this.drawnKey) return;
    this.drawnKey = key;
    for (const panel of this.panels) {
      const ctx = panel.canvas.getContext('2d');
      if (!ctx) continue;
      const w = panel.canvas.width;
      const h = panel.canvas.height;
      const px = (m: number): number => m * CANVAS_PX_PER_M;
      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = 'rgba(13, 19, 28, 0.92)';
      ctx.beginPath();
      ctx.roundRect(0, 0, w, h, px(0.016));
      ctx.fill();
      ctx.fillStyle = '#9fb3c8';
      ctx.font = `600 ${px(0.024)}px system-ui, sans-serif`;
      ctx.textBaseline = 'middle';
      ctx.fillText('TOOLS', px(0.02), px(HEADER_H / 2));
      this.items.forEach((item, row) => {
        const top = px(HEADER_H + row * ROW_H);
        const rowH = px(ROW_H);
        if (hovered.has(item.id)) {
          ctx.fillStyle = 'rgba(125, 211, 252, 0.16)';
          ctx.fillRect(0, top, w, rowH);
        }
        ctx.fillStyle = '#e6edf5';
        ctx.font = `${px(0.028)}px system-ui, sans-serif`;
        ctx.fillText(item.label, px(0.02), top + rowH / 2);
        // The switch: a pill with the knob on the right when on.
        const pillW = px(0.075);
        const pillH = px(0.036);
        const pillX = w - px(0.02) - pillW;
        const pillY = top + (rowH - pillH) / 2;
        ctx.fillStyle = item.on ? '#34d399' : '#475569';
        ctx.beginPath();
        ctx.roundRect(pillX, pillY, pillW, pillH, pillH / 2);
        ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.arc(item.on ? pillX + pillW - pillH / 2 : pillX + pillH / 2, pillY + pillH / 2, pillH / 2 - px(0.004), 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#0d131c';
        ctx.font = `600 ${px(0.016)}px system-ui, sans-serif`;
        ctx.fillText(item.on ? 'ON' : 'OFF', item.on ? pillX + px(0.01) : pillX + pillH + px(0.002), pillY + pillH / 2);
      });
      panel.texture.needsUpdate = true;
    }
  }

  aim(source: ToolSource, origin: THREE.Vector3, direction: THREE.Vector3): number | null {
    let best: { distance: number; row: number } | null = null;
    // Only the other hand can point at the panel: not the one wearing it, and not the mouse.
    if (this.mount !== null && source !== 'flat' && source !== this.mount) {
      const panel = this.panels[0];
      this.tmpOrigin.copy(origin).applyMatrix4(panel.inverse);
      this.tmpDir.copy(direction).transformDirection(panel.inverse).normalize();
      const hit = panelHit(this.tmpOrigin, this.tmpDir, this.items.length);
      // panelHit measures in the panel's own (scaled-down) space.
      if (hit) best = { distance: hit.distance * WRIST_SCALE, row: hit.row };
    }
    const innerDist = this.innerEnabled ? this.inner.aim(source, origin, direction) : null;
    if (best && (innerDist === null || best.distance < innerDist)) {
      if (innerDist !== null) this.inner.clearAim(source);
      if (best.row >= 0) this.aims.set(source, this.items[best.row].id);
      else this.aims.delete(source);
      this.draw();
      return best.distance;
    }
    if (this.aims.delete(source)) this.draw();
    return innerDist;
  }

  clearAim(source: ToolSource): void {
    if (this.aims.delete(source)) this.draw();
    this.inner.clearAim(source);
  }

  setLocalHand(hand: 'left' | 'right', position: THREE.Vector3 | null, quaternion: THREE.Quaternion | null): void {
    this.wrists[hand].tracked = position !== null;
    if (position) this.wrists[hand].pos.copy(position);
    this.inner.setLocalHand(hand, position, quaternion);
  }

  press(source: ToolSource): boolean {
    const id = this.aims.get(source);
    if (id !== undefined) {
      this.onToggle(id);
      return true;
    }
    return this.innerEnabled ? this.inner.press(source) : false;
  }

  release(source: ToolSource): void {
    this.inner.release(source);
  }

  releaseAll(): void {
    this.inner.releaseAll();
  }

  dispose(): void {
    for (const panel of this.panels) {
      panel.mesh.geometry.dispose();
      (panel.mesh.material as THREE.Material).dispose();
      panel.texture.dispose();
    }
  }
}
