import * as THREE from 'three';
import { openSpot } from '../scene/openSpot.ts';
import { canvasMeasure, roughMeasure } from '../ui/fonts.ts';
import { dirtyKey, drawPanel } from './draw.ts';
import type { PanelLayout } from './layout.ts';
import { PanelModel, type PanelCallbacks } from './panelModel.ts';
import { PANEL_WIDTH } from './types.ts';

/** The lobby drawer's pose: this wide, this far ahead of the head, its middle this far below the eyes. */
const WIDTH_M = 0.8;
export const DISTANCE_M = 1.15;
const BELOW_EYES_M = 0.06;
/** A panel that grows while it is open grows downwards, but its lower edge, with a question's buttons, stays in reach. */
const LOWEST_BELOW_EYES_M = 0.75;
export const METRES_PER_PX = WIDTH_M / PANEL_WIDTH;

/** From further away, or this far off to a side (30°), the small print of the header is not counted on. */
const READABLE_M = 1.6;
const READABLE_COS = Math.cos(Math.PI / 6);

/** Where the middle of an open panel is, in height: it hangs from `top` unless its lower edge would get out of reach. */
export function panelMiddleY(top: number, eyes: number, height: number): number {
  return Math.max(top - height / 2, eyes - LOWEST_BELOW_EYES_M + height / 2);
}

export interface AgentPanelOptions {
  /** Canvas pixels per logical pixel; 1 unless the panel should be sharper than 1024 across. */
  pixelScale?: number;
  /** Leaves the panel's own close button out. */
  noClose?: boolean;
}

export interface PanelScreenshot {
  mime: 'image/png';
  data_b64: string;
  width: number;
  height: number;
}

/** Where the player was and looked when the panel opened: opened from there again, it stands in the same place. */
export interface PanelPlace {
  head: [number, number, number];
  forward: [number, number, number];
}

/**
 * The panel a player's agent wrote for them, as a thing in the room and as a canvas for the page.
 * One canvas serves both: it is the texture of `mesh` and it is `flatCanvas`, which the page may put
 * into a container of its own. It is painted again only when what it shows changed, and then
 * uploaded once; while the panel is neither open in the room nor shown on the page nothing is painted.
 *
 * In the room it appears in front of the player and stays put there, like the conversation panel.
 * Only the player whose agent it is has it: nothing here goes to the friend.
 */
export class AgentPanel {
  readonly group = new THREE.Group();
  readonly mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
  readonly model: PanelModel;
  /** The panel's picture, or null where there is no DOM. */
  readonly flatCanvas: HTMLCanvasElement | null;

  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly pixelScale: number;
  private texture: THREE.CanvasTexture | null = null;
  private flat = false;
  private mirror = false;
  /** Counts the paintings, for whoever copies the picture. */
  paints = 0;
  private drawnVersion = -1;
  private drawnKey = '';
  private drawnLayout: PanelLayout | null = null;
  /** Height of the panel's upper edge in the room: it grows downwards from there. */
  private topY = 0;
  private eyesY = 0;
  private from: PanelPlace | null = null;
  private aimU = 0;
  private aimV = 0;
  private aimed = false;
  /** Where `intersect` last met the panel's plane. */
  private hitU = 0;
  private hitV = 0;

  private readonly tmpRight = new THREE.Vector3();
  private readonly tmpUp = new THREE.Vector3();
  private readonly tmpNormal = new THREE.Vector3();
  private readonly tmpPos = new THREE.Vector3();

  constructor(callbacks: Partial<PanelCallbacks> = {}, options: AgentPanelOptions = {}) {
    this.group.name = 'agent-panel';
    this.group.visible = false;
    this.pixelScale = Math.min(2, Math.max(0.5, options.pixelScale ?? 1));
    this.flatCanvas = typeof document === 'undefined' ? null : document.createElement('canvas');
    this.ctx = this.flatCanvas?.getContext('2d') ?? null;
    // Text is measured on a canvas of its own, so that measuring never disturbs the picture.
    const ruler = typeof document === 'undefined' ? null : document.createElement('canvas').getContext('2d');
    this.model = new PanelModel(ruler ? canvasMeasure(ruler) : roughMeasure, callbacks, options.noClose !== undefined ? { noClose: options.noClose } : {});
    this.mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      // A thing in the room, like the conversations' windows: what stands in front of it hides it, and it hides
      // what is behind it. Its clear corners write no depth, so what is behind them still shows.
      new THREE.MeshBasicMaterial({ transparent: true, alphaTest: 0.5, toneMapped: false }),
    );
    this.mesh.scale.set(WIDTH_M, WIDTH_M / 2, 1);
    this.group.add(this.mesh);
  }

  /** Whether the panel is open in the room. */
  get visible(): boolean {
    return this.group.visible;
  }

  /** Whether the page shows `flatCanvas`: it is then kept up to date also while the panel is closed in the room. */
  get flatShown(): boolean {
    return this.flat;
  }

  set flatShown(shown: boolean) {
    if (shown && !this.flat) this.model.shown();
    this.flat = shown;
    if (shown) this.update();
  }

  /** Its picture stands in the room elsewhere, which keeps it painted. */
  set mirrored(mirrored: boolean) {
    if (mirrored && !this.mirror) this.model.shown();
    this.mirror = mirrored;
    this.drawnVersion = -1;
    if (mirrored) this.update();
  }

  /** Where it was opened from, or null while it is closed. */
  get place(): PanelPlace | null {
    return this.group.visible ? this.from : null;
  }

  /** What it takes up in the room while it is open, for what must not lie over it. */
  get obstacle(): { position: THREE.Vector3; width: number; top: number } | null {
    if (!this.group.visible) return null;
    const { position, scale } = this.mesh;
    return { position, width: scale.x, top: position.y + scale.y / 2 };
  }

  /**
   * Whether all of `text`, an answer of the agent, is in front of the player on the panel: they stand
   * where they can read it and look its way.
   */
  showsReply(text: string, head: THREE.Vector3, forward: THREE.Vector3): boolean {
    if (!this.group.visible) return false;
    const to = this.tmpPos.copy(this.mesh.position).sub(head).setY(0);
    const dist = to.length();
    const ahead = to.dot(forward) / (dist * Math.hypot(forward.x, forward.z) || 1);
    const facing = -to.dot(this.tmpNormal.set(0, 0, 1).applyQuaternion(this.mesh.quaternion)) / (dist || 1);
    return dist <= READABLE_M && ahead >= READABLE_COS && facing >= READABLE_COS && this.model.showsReply(text);
  }

  /** Opens the panel in front of the player. `head` and `forward` in the frame of the group's parent, with +Y up. */
  open(head: THREE.Vector3, forward: THREE.Vector3): void {
    // Straight ahead at the player's height, also when they are looking at their wrist.
    const flat = Math.hypot(forward.x, forward.z);
    const x = flat > 1e-3 ? forward.x / flat : 0;
    const z = flat > 1e-3 ? forward.z / flat : -1;
    const height = this.model.layout().height * METRES_PER_PX;
    this.eyesY = head.y;
    this.from = { head: head.toArray(), forward: forward.toArray() };
    this.topY = head.y - BELOW_EYES_M + height / 2;
    const y = this.topY - height / 2;
    const spot = openSpot(this.group, { head, forward, turn: 0, distance: DISTANCE_M, y, width: WIDTH_M, height });
    const cos = Math.cos(spot.turn);
    const sin = Math.sin(spot.turn);
    this.mesh.position.set(head.x + (x * cos - z * sin) * spot.distance, y, head.z + (x * sin + z * cos) * spot.distance);
    this.mesh.lookAt(head.x, this.mesh.position.y, head.z);
    this.mesh.scale.set(WIDTH_M, height, 1);
    this.group.visible = true;
    this.model.shown();
    this.drawnVersion = -1;
    this.update();
  }

  /** Hides the panel in the room. The agent goes on. */
  close(): void {
    this.group.visible = false;
    this.clearAim();
    this.model.pointerUp();
  }

  /**
   * Call once a frame. Paints and uploads only if what the panel shows changed; otherwise it compares
   * two numbers and returns false.
   */
  update(_nowMs?: number): boolean {
    if (!this.ctx || !(this.group.visible || this.flat || this.mirror)) return false;
    const version = this.model.version;
    if (version === this.drawnVersion) return false;
    this.drawnVersion = version;
    return this.paint();
  }

  /**
   * How far along a ray the panel is, in world coordinates with `direction` of length 1, or null when the
   * ray misses it (or comes from behind). Points at nothing: with two hands, one may only be in the way.
   * `holding`: for the pointer that holds something on the panel. A slider it holds goes on beyond the edges.
   */
  intersect(origin: THREE.Vector3, direction: THREE.Vector3, holding = false): number | null {
    if (!this.group.visible) return null;
    this.mesh.updateWorldMatrix(true, false);
    const m = this.mesh.matrixWorld;
    const right = this.tmpRight.setFromMatrixColumn(m, 0);
    const up = this.tmpUp.setFromMatrixColumn(m, 1);
    const normal = this.tmpNormal.setFromMatrixColumn(m, 2);
    const offset = this.tmpPos.setFromMatrixPosition(m).sub(origin);
    const facing = direction.dot(normal);
    const dist = facing < -1e-4 ? offset.dot(normal) / facing : -1;
    if (dist <= 0) return null;
    // From the panel's middle to where the ray meets it.
    offset.multiplyScalar(-1).addScaledVector(direction, dist);
    this.hitU = offset.dot(right) / right.lengthSq() + 0.5;
    this.hitV = 0.5 - offset.dot(up) / up.lengthSq();
    if (holding && this.model.sliding) return dist;
    return this.hitU >= 0 && this.hitU <= 1 && this.hitV >= 0 && this.hitV <= 1 ? dist : null;
  }

  /** Points at the panel along a ray, as `intersect`; a miss points at nothing. */
  aim(origin: THREE.Vector3, direction: THREE.Vector3): number | null {
    const dist = this.intersect(origin, direction, true);
    if (dist === null) {
      this.clearAim();
      return null;
    }
    this.aimU = this.hitU;
    this.aimV = this.hitV;
    this.aimed = true;
    this.model.pointerMove(this.aimU, this.aimV);
    return dist;
  }

  /** The same for a hit of a `THREE.Raycaster` on `mesh`: pass its `uv`. */
  aimUv(uv: { x: number; y: number }): void {
    this.aimU = uv.x;
    this.aimV = 1 - uv.y;
    this.aimed = true;
    this.model.pointerMove(this.aimU, this.aimV);
  }

  /** Nothing points at the panel any more. */
  clearAim(): void {
    if (!this.aimed) return;
    this.aimed = false;
    this.model.pointerLeave();
  }

  /** Trigger or pinch went down while pointing at the panel. False when nothing points at it. */
  press(): boolean {
    if (!this.aimed) return false;
    this.model.pointerDown(this.aimU, this.aimV);
    return true;
  }

  /** Trigger or pinch was let go. */
  release(): void {
    this.model.pointerUp();
  }

  /** Scrolls the content, in logical pixels (1024 across the panel). */
  scroll(dy: number): void {
    this.model.scroll(dy);
  }

  /** `u`,`v` on the panel of a pointer position on `flatCanvas`, however the page sized it. */
  uvFromClient(clientX: number, clientY: number): { u: number; v: number } {
    const r = this.flatCanvas?.getBoundingClientRect();
    if (!r || r.width <= 0 || r.height <= 0) return { u: -1, v: -1 };
    return { u: (clientX - r.left) / r.width, v: (clientY - r.top) / r.height };
  }

  /**
   * Makes `flatCanvas` answer to mouse, pen, touch and wheel. Returns what takes that away again.
   * The page still has to put the canvas somewhere and set `flatShown`.
   */
  bindFlatPointer(): () => void {
    const canvas = this.flatCanvas;
    if (!canvas) return () => {};
    const move = (e: PointerEvent): void => {
      const { u, v } = this.uvFromClient(e.clientX, e.clientY);
      // A held slider follows the pointer also outside the canvas.
      if (this.model.busy || (u >= 0 && u <= 1 && v >= 0 && v <= 1)) this.model.pointerMove(u, v);
      else this.model.pointerLeave();
      this.update();
    };
    const down = (e: PointerEvent): void => {
      if (e.button !== 0) return;
      const { u, v } = this.uvFromClient(e.clientX, e.clientY);
      canvas.setPointerCapture?.(e.pointerId);
      this.model.pointerDown(u, v);
      this.update();
      e.preventDefault();
    };
    const up = (): void => {
      this.model.pointerUp();
      this.update();
    };
    const leave = (): void => {
      if (!this.model.busy) this.model.pointerLeave();
      this.update();
    };
    const cancel = (): void => {
      // Not a release: nothing is to happen.
      this.model.pointerLeave();
      this.model.pointerUp();
      this.update();
    };
    const wheel = (e: WheelEvent): void => {
      const layout = this.model.layout();
      if (layout.maxScrollY <= 0) return;
      const r = canvas.getBoundingClientRect();
      const lines = e.deltaMode === 1 ? 40 : 1;
      this.model.scroll(e.deltaY * lines * (r.height > 0 ? layout.height / r.height : 1));
      this.update();
      e.preventDefault();
    };
    canvas.addEventListener('pointermove', move);
    canvas.addEventListener('pointerdown', down);
    canvas.addEventListener('pointerup', up);
    canvas.addEventListener('pointerleave', leave);
    canvas.addEventListener('pointercancel', cancel);
    canvas.addEventListener('wheel', wheel, { passive: false });
    canvas.style.touchAction = 'none';
    return () => {
      canvas.removeEventListener('pointermove', move);
      canvas.removeEventListener('pointerdown', down);
      canvas.removeEventListener('pointerup', up);
      canvas.removeEventListener('pointerleave', leave);
      canvas.removeEventListener('pointercancel', cancel);
      canvas.removeEventListener('wheel', wheel);
    };
  }

  /**
   * The panel as the player sees it, frame included, `width` pixels across (256–1024), as a PNG.
   * Painted from the layout onto a canvas of its own: no WebGL, and the panel need not be open.
   * Null where there is no canvas.
   */
  screenshot(width: number): PanelScreenshot | null {
    if (typeof document === 'undefined') return null;
    const layout = this.model.layout();
    const w = Math.round(Math.min(1024, Math.max(256, Number.isFinite(width) ? width : 512)));
    const scale = w / layout.width;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = Math.max(1, Math.round(layout.height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    drawPanel(ctx, layout, -1, -1, scale);
    const url = canvas.toDataURL('image/png');
    const comma = url.indexOf(',');
    if (!url.startsWith('data:image/png') || comma < 0) return null;
    return { mime: 'image/png', data_b64: url.slice(comma + 1), width: canvas.width, height: canvas.height };
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
    this.texture?.dispose();
    this.group.removeFromParent();
  }

  private paint(): boolean {
    const { ctx, flatCanvas: canvas, model } = this;
    if (!ctx || !canvas) return false;
    const layout = model.layout();
    const key = dirtyKey(layout, model.hover, model.pressed);
    if (key === this.drawnKey && layout.height === this.drawnLayout?.height) return false;
    this.drawnKey = key;
    this.drawnLayout = layout;
    const w = Math.round(layout.width * this.pixelScale);
    const h = Math.round(layout.height * this.pixelScale);
    if (canvas.width !== w || canvas.height !== h || !this.texture) {
      // A canvas that changed size needs a texture of its own.
      canvas.width = w;
      canvas.height = h;
      this.texture?.dispose();
      this.texture = new THREE.CanvasTexture(canvas);
      this.texture.colorSpace = THREE.SRGBColorSpace;
      this.texture.anisotropy = 4;
      this.mesh.material.map = this.texture;
      this.mesh.material.needsUpdate = true;
      const height = layout.height * METRES_PER_PX;
      this.mesh.scale.set(WIDTH_M, height, 1);
      if (this.group.visible) this.mesh.position.y = panelMiddleY(this.topY, this.eyesY, height);
    }
    drawPanel(ctx, layout, model.hover, model.pressed, this.pixelScale);
    this.texture.needsUpdate = true;
    this.paints++;
    return true;
  }
}
