import * as THREE from 'three';
import type { GraphicsProfile } from '../scene/graphicsProfile.ts';
import type { ScenePanel } from '../scene/lobbyScene.ts';
import { PanelStack } from '../scene/panelStack.ts';
import { chatRows, type ChatMessage, type ChatRow } from './agentChat.ts';
import { wrapLabel } from './worldView.ts';

const DISTANCE_M = 1.3;
const TEXT_HEIGHT_M = 0.03;
const WIDTH_EM = 27;
/** Rows of conversation that show at once; the rest is scrolled to. */
export const WINDOW_ROWS = 14;
const LINE_EM = 1.32;
const HEADER_EM = 2.5;
const FOOT_EM = 0.7;
/** The middle of a window, below the eyes. */
const BELOW_EYES_M = 0.12;
/** Where the windows open, as turns from straight ahead (radians, positive to the player's right), in the order they come. */
const PLACES = [0, 0.72, -0.72, 1.44, -1.44, 2.16, -2.16, 2.88, -2.88];
const FAMILY = '-apple-system, "Segoe UI", Roboto, sans-serif';

/** What one window shows. */
export interface ChatWindowView {
  /** Which conversation it is of; one window may stand for all there is (`''`). */
  key: string;
  title: string;
  /** What its agent is doing, in a word or two; may be empty. */
  mark: string;
  /** The player talks to this one. */
  selected: boolean;
  chat: readonly ChatMessage[];
}

/** The part of a window at `u`,`v` (0..1 from its top left). */
export type WindowPart = 'close' | 'bar' | 'body';

/** `headerFrac`: how much of the height the bar at the top takes; `closeFrac`: how much of the width its close button. */
export function windowPart(u: number, v: number, headerFrac: number, closeFrac: number): WindowPart {
  if (v >= headerFrac) return 'body';
  return u >= 1 - closeFrac ? 'close' : 'bar';
}

/**
 * How far a list of `rows` rows is scrolled up from its end after a scroll by `dy` rows (positive towards the end),
 * when `shown` rows show at once. 0: the newest row is at the bottom.
 */
export function scrolledUp(up: number, dy: number, rows: number, shown: number): number {
  return Math.min(Math.max(0, rows - shown), Math.max(0, up - dy));
}

interface WindowCallbacks {
  onSelect(key: string): void;
  onClose(key: string): void;
}

/**
 * One conversation as a window in the room: every message whole, scrolled with the stick while pointing at it,
 * moved by its bar, and pressed to make it the one the player talks to.
 */
class ChatWindow implements ScenePanel {
  readonly group = new THREE.Group();
  private readonly em: number;
  private readonly canvas: HTMLCanvasElement | null;
  private readonly mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial> | null = null;
  private texture: THREE.CanvasTexture | null = null;
  private view: ChatWindowView;
  private rows: ChatRow[] = [];
  /** Rows scrolled up from the end; a fraction while the stick is held. */
  private up = 0;
  private hitU = 0;
  private hitV = 0;
  private over: WindowPart | null = null;
  private pressed: WindowPart | null = null;
  /** Held by its bar: how far along the ray, and where on the window. */
  private drag: { dist: number; x: number; y: number } | null = null;
  private dirty = true;
  /** How far the pointer's ray last went to reach the window. */
  private lastDist = DISTANCE_M;
  private readonly tmpA = new THREE.Vector3();
  private readonly tmpB = new THREE.Vector3();
  private readonly tmpC = new THREE.Vector3();
  private readonly tmpD = new THREE.Vector3();

  constructor(view: ChatWindowView, profile: Pick<GraphicsProfile, 'id'> | undefined, private readonly callbacks: WindowCallbacks) {
    this.view = view;
    this.group.name = `agent-chat-${view.key}`;
    this.em = profile?.id === 'steam-frame' ? 34 : 44;
    this.canvas = typeof document === 'undefined' ? null : document.createElement('canvas');
    if (!this.canvas) return;
    const { em } = this;
    this.canvas.width = Math.ceil(em * (WIDTH_EM + 2));
    this.canvas.height = Math.ceil(em * (HEADER_EM + WINDOW_ROWS * LINE_EM + FOOT_EM));
    this.texture = new THREE.CanvasTexture(this.canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      // Seen through whatever stands in between, like the captions: it is there to be read.
      new THREE.MeshBasicMaterial({ map: this.texture, transparent: true, depthTest: false, depthWrite: false }),
    );
    this.mesh.renderOrder = 19;
    const metres = TEXT_HEIGHT_M / em;
    this.mesh.scale.set(this.canvas.width * metres, this.canvas.height * metres, 1);
    this.group.add(this.mesh);
    this.layout();
  }

  get key(): string {
    return this.view.key;
  }

  private get headerFrac(): number {
    return this.canvas ? (this.em * HEADER_EM) / this.canvas.height : 0;
  }

  private get closeFrac(): number {
    return this.canvas ? (this.em * 2.6) / this.canvas.width : 0;
  }

  /** `turn`: radians to the player's right of `forward`. All in the frame of the group's parent. */
  place(head: THREE.Vector3, forward: THREE.Vector3, turn: number): void {
    const flat = Math.hypot(forward.x, forward.z);
    const x = flat > 1e-3 ? forward.x / flat : 0;
    const z = flat > 1e-3 ? forward.z / flat : -1;
    const cos = Math.cos(turn);
    const sin = Math.sin(turn);
    this.group.position.set(head.x + (x * cos - z * sin) * DISTANCE_M, head.y - BELOW_EYES_M, head.z + (x * sin + z * cos) * DISTANCE_M);
    this.group.lookAt(head.x, this.group.position.y, head.z);
  }

  set(view: ChatWindowView): void {
    const before = this.view;
    this.view = view;
    if (view.chat !== before.chat) this.layout();
    else if (view.title !== before.title || view.mark !== before.mark || view.selected !== before.selected) this.dirty = true;
  }

  private layout(): void {
    const ctx = this.canvas?.getContext('2d');
    if (!ctx) return;
    ctx.font = `500 ${this.em}px ${FAMILY}`;
    const before = this.rows.length;
    this.rows = chatRows(this.view.chat, (text) => wrapLabel(text, (s) => ctx.measureText(s).width, this.em * WIDTH_EM));
    // A reader who scrolled up stays where they were; one at the end follows what is new.
    if (this.up > 0) this.up = scrolledUp(this.up + (this.rows.length - before), 0, this.rows.length, WINDOW_ROWS);
    this.dirty = true;
  }

  /** Paints if what it shows changed. Call once a frame while it is visible. */
  update(): void {
    if (this.dirty && this.group.visible) this.draw();
  }

  intersect(origin: THREE.Vector3, direction: THREE.Vector3, holding = false): number | null {
    if (!this.mesh || !this.group.visible) return null;
    if (holding && this.drag) return this.drag.dist;
    this.mesh.updateWorldMatrix(true, false);
    const m = this.mesh.matrixWorld;
    const right = this.tmpA.setFromMatrixColumn(m, 0);
    const up = this.tmpB.setFromMatrixColumn(m, 1);
    const normal = this.tmpC.setFromMatrixColumn(m, 2);
    const offset = this.tmpD.setFromMatrixPosition(m).sub(origin);
    const facing = direction.dot(normal);
    const dist = facing < -1e-4 ? offset.dot(normal) / facing : -1;
    if (dist <= 0) return null;
    offset.multiplyScalar(-1).addScaledVector(direction, dist);
    this.hitU = offset.dot(right) / right.lengthSq() + 0.5;
    this.hitV = 0.5 - offset.dot(up) / up.lengthSq();
    return this.hitU >= 0 && this.hitU <= 1 && this.hitV >= 0 && this.hitV <= 1 ? dist : null;
  }

  aim(origin: THREE.Vector3, direction: THREE.Vector3): number | null {
    if (this.drag && this.mesh) {
      // Carried at the distance it was taken at, upright, and turned to whoever carries it.
      const grab = this.tmpA.copy(origin).addScaledVector(direction, this.drag.dist);
      this.group.position.copy(grab);
      this.group.lookAt(origin.x, grab.y, origin.z);
      this.group.updateMatrixWorld(true);
      const right = this.tmpB.setFromMatrixColumn(this.group.matrixWorld, 0).normalize();
      this.group.position.addScaledVector(right, -this.drag.x);
      this.group.position.y -= this.drag.y;
      return this.drag.dist;
    }
    const dist = this.intersect(origin, direction);
    if (dist !== null) this.lastDist = dist;
    const over = dist === null ? null : windowPart(this.hitU, this.hitV, this.headerFrac, this.closeFrac);
    if (over !== this.over) this.dirty = true;
    this.over = over;
    return dist;
  }

  clearAim(): void {
    if (this.over !== null) this.dirty = true;
    this.over = null;
  }

  press(): boolean {
    if (this.over === null || !this.mesh) return false;
    this.pressed = this.over;
    if (this.over === 'bar') {
      this.drag = { dist: this.lastDist, x: (this.hitU - 0.5) * this.mesh.scale.x, y: (0.5 - this.hitV) * this.mesh.scale.y };
    }
    this.dirty = true;
    return true;
  }

  release(): void {
    const was = this.pressed;
    const moved = this.drag !== null;
    this.pressed = null;
    this.drag = null;
    this.dirty = true;
    if (was === 'close' && this.over === 'close') this.callbacks.onClose(this.key);
    // Taking it by the bar says "this one" as well as pressing it does.
    else if (was !== null && (moved || this.over === was)) this.callbacks.onSelect(this.key);
  }

  /** `dy` in panel pixels, positive towards the end. */
  scroll(dy: number): void {
    const next = scrolledUp(this.up, dy / (this.em * LINE_EM), this.rows.length, WINDOW_ROWS);
    if (next === this.up) return;
    this.up = next;
    this.dirty = true;
  }

  dispose(): void {
    this.mesh?.geometry.dispose();
    this.mesh?.material.dispose();
    this.texture?.dispose();
    this.group.removeFromParent();
  }

  private draw(): void {
    const { canvas, em, texture, view } = this;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx || !texture) return;
    this.dirty = false;
    const W = canvas.width;
    const H = canvas.height;
    const lineHeight = em * LINE_EM;
    const left = em;
    const top = em * HEADER_EM;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = 'rgba(9, 18, 32, 0.96)';
    ctx.beginPath();
    ctx.roundRect(0, 0, W, H, em * 0.6);
    ctx.fill();
    // The one the player talks to has a bright edge; the others a faint one.
    ctx.lineWidth = view.selected ? em * 0.16 : em * 0.06;
    ctx.strokeStyle = view.selected ? '#38bdf8' : 'rgba(186, 212, 238, 0.35)';
    ctx.beginPath();
    ctx.roundRect(ctx.lineWidth / 2, ctx.lineWidth / 2, W - ctx.lineWidth, H - ctx.lineWidth, em * 0.6);
    ctx.stroke();

    // The bar: what it is, what its agent does, and the button that puts it away.
    if (this.over === 'bar' || this.drag) {
      ctx.fillStyle = 'rgba(56, 189, 248, 0.14)';
      ctx.beginPath();
      ctx.roundRect(em * 0.2, em * 0.2, W - em * 0.4, top - em * 0.4, em * 0.45);
      ctx.fill();
    }
    ctx.textBaseline = 'middle';
    const closeW = em * 2.6;
    ctx.textAlign = 'center';
    ctx.font = `600 ${em}px ${FAMILY}`;
    ctx.fillStyle = this.over === 'close' ? '#fca5a5' : 'rgba(186, 212, 238, 0.8)';
    ctx.fillText('✕', W - closeW / 2, em * 1.25);
    ctx.textAlign = 'right';
    ctx.font = `600 ${em * 0.7}px ${FAMILY}`;
    const tag = view.selected ? 'talking to this' : this.over === 'body' ? 'press to talk to this' : view.mark;
    ctx.fillStyle = view.selected ? '#38bdf8' : view.mark === 'asks you' && this.over !== 'body' ? '#fbbf24' : 'rgba(186, 212, 238, 0.75)';
    const tagW = tag ? ctx.measureText(tag).width + em * 0.8 : 0;
    if (tag) ctx.fillText(tag, W - closeW, em * 1.28);
    ctx.textAlign = 'left';
    ctx.font = `600 ${em * 0.82}px ${FAMILY}`;
    ctx.fillStyle = view.selected ? '#eaf3fc' : 'rgba(186, 212, 238, 0.95)';
    const titleW = W - left - closeW - tagW;
    let title = view.title;
    while (title.length > 1 && ctx.measureText(title).width > titleW) title = `${title.slice(0, -2).trimEnd()}…`;
    ctx.fillText(title, left, em * 1.25);
    ctx.fillStyle = 'rgba(186, 212, 238, 0.25)';
    ctx.fillRect(left, em * 2.05, W - 2 * left, 2);

    // The lines, the newest at the bottom unless the reader went up.
    const { rows } = this;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, top, W, WINDOW_ROWS * lineHeight);
    ctx.clip();
    if (rows.length === 0) {
      ctx.font = `500 ${em}px ${FAMILY}`;
      ctx.fillStyle = 'rgba(206, 226, 246, 0.8)';
      ctx.fillText('Nothing said here yet. Hold A or X and speak,', left, top + lineHeight * 0.5);
      ctx.fillText('or talk from the wrist menu.', left, top + lineHeight * 1.5);
    }
    const end = top + WINDOW_ROWS * lineHeight + this.up * lineHeight;
    for (let i = rows.length - 1; i >= 0; i--) {
      const y = end - (rows.length - i - 0.5) * lineHeight;
      if (y > top + WINDOW_ROWS * lineHeight + lineHeight) continue;
      if (y < top - lineHeight) break;
      const row = rows[i];
      if (row.kind === 'who') {
        ctx.font = `600 ${em * 0.8}px ${FAMILY}`;
        ctx.fillStyle = row.failed ? '#fbbf24' : row.agent ? '#5eead4' : '#93c5fd';
        ctx.fillText(row.text, left, y + em * 0.14, W - 2 * left);
      } else {
        ctx.font = `500 ${em}px ${FAMILY}`;
        ctx.fillStyle = row.failed ? 'rgba(234, 243, 252, 0.6)' : '#eaf3fc';
        ctx.fillText(row.text, left, y, W - 2 * left);
      }
    }
    ctx.restore();
    // How much there is, and where in it the window is.
    if (rows.length > WINDOW_ROWS) {
      const track = WINDOW_ROWS * lineHeight;
      const bar = Math.max(em, (track * WINDOW_ROWS) / rows.length);
      const at = (track - bar) * (1 - this.up / (rows.length - WINDOW_ROWS));
      ctx.fillStyle = 'rgba(186, 212, 238, 0.45)';
      ctx.beginPath();
      ctx.roundRect(W - em * 0.45, top + at, em * 0.18, bar, em * 0.09);
      ctx.fill();
    }
    texture.needsUpdate = true;
  }
}

/**
 * The conversations with the player's agents as windows in the room, for VR, where the page around the canvas
 * cannot be seen: one for each conversation that is open. Opened from the wrist menu; they appear around the
 * player and stay where they are put. One draw call for each while they show.
 */
export class ChatWindows implements ScenePanel {
  readonly group = new THREE.Group();
  private readonly windows: ChatWindow[] = [];
  private readonly stack = new PanelStack(() => this.windows);
  /** Put away by their own button; they come back when the windows are opened again. */
  private readonly away = new Set<string>();
  private views: readonly ChatWindowView[] = [];
  private head = new THREE.Vector3();
  private forward = new THREE.Vector3(0, 0, -1);
  private first = 0;
  private shown = false;

  constructor(
    private readonly profile: Pick<GraphicsProfile, 'id'> | undefined,
    private readonly callbacks: { onSelect(key: string): void; onAllClosed(): void },
  ) {
    this.group.name = 'agent-chats';
    this.group.visible = false;
  }

  get visible(): boolean {
    return this.shown;
  }

  /** `head` and `forward` in the room frame. `skipAhead`: something else stands straight ahead already. */
  show(head: THREE.Vector3, forward: THREE.Vector3, skipAhead = false): void {
    this.head.copy(head);
    this.forward.copy(forward);
    this.first = skipAhead ? 1 : 0;
    this.shown = true;
    this.group.visible = true;
    this.away.clear();
    for (const w of this.windows.splice(0)) w.dispose();
    this.sync();
  }

  hide(): void {
    this.shown = false;
    this.group.visible = false;
    this.stack.clearAim();
    this.stack.release();
  }

  set(views: readonly ChatWindowView[]): void {
    this.views = views;
    if (this.shown) this.sync();
  }

  /** A window for every view that is not put away, each where it was; a new one in the next free place. */
  private sync(): void {
    for (let i = this.windows.length - 1; i >= 0; i--) {
      const w = this.windows[i];
      if (this.views.some((v) => v.key === w.key) && !this.away.has(w.key)) continue;
      this.windows.splice(i, 1);
      w.dispose();
    }
    for (const view of this.views) {
      if (this.away.has(view.key)) continue;
      const open = this.windows.find((w) => w.key === view.key);
      if (open) {
        open.set(view);
        continue;
      }
      const made = new ChatWindow(view, this.profile, {
        onSelect: (key) => this.callbacks.onSelect(key),
        onClose: (key) => {
          this.away.add(key);
          this.sync();
          if (this.windows.length === 0) {
            this.hide();
            this.callbacks.onAllClosed();
          }
        },
      });
      made.place(this.head, this.forward, PLACES[(this.first + this.windows.length) % PLACES.length]);
      this.windows.push(made);
      this.group.add(made.group);
    }
  }

  /**
   * Whether the player has the window of this conversation before their eyes: it shows, and stands within `withinRad`
   * of where they look. `head` and `forward` in the room frame.
   */
  looksAt(key: string, head: THREE.Vector3, forward: THREE.Vector3, withinRad = 0.6): boolean {
    const w = this.shown ? this.windows.find((x) => x.key === key) : undefined;
    if (!w) return false;
    const to = w.group.position.clone().sub(head);
    const len = to.length() * forward.length();
    return len > 0 && Math.acos(Math.min(1, Math.max(-1, to.dot(forward) / len))) <= withinRad;
  }

  /** Call once a frame. */
  update(): void {
    if (this.shown) for (const w of this.windows) w.update();
  }

  intersect(origin: THREE.Vector3, direction: THREE.Vector3, holding = false): number | null {
    return this.shown ? this.stack.intersect(origin, direction, holding) : null;
  }

  aim(origin: THREE.Vector3, direction: THREE.Vector3): number | null {
    if (!this.shown) return null;
    return this.stack.aim(origin, direction);
  }

  clearAim(): void {
    this.stack.clearAim();
  }

  press(): boolean {
    return this.shown && this.stack.press();
  }

  release(): void {
    this.stack.release();
  }

  scroll(dy: number): void {
    this.stack.scroll(dy);
  }

  dispose(): void {
    for (const w of this.windows.splice(0)) w.dispose();
    this.group.removeFromParent();
  }
}
