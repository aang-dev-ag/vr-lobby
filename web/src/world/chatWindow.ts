import * as THREE from 'three';
import type { GraphicsProfile } from '../scene/graphicsProfile.ts';
import type { ScenePanel } from '../scene/lobbyScene.ts';
import { openSpot } from '../scene/openSpot.ts';
import { PanelStack } from '../scene/panelStack.ts';
import { createCanvasMaterial, createCanvasTexture, setCanvasMaterialMap } from '../ui/canvasMaterial.ts';
import { CHAT_WINDOW_COLS, CHAT_WINDOW_ROWS, type ChatWindowLine, type ControlMessage } from '../protocol/packets.ts';
import { chatRows, type ChatMessage, type ChatRow } from './agentChat.ts';
import { mergeLines, type SharedWindow } from './chatShare.ts';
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
  /** The other player sees it too: its owner switched that on with the button in its bar. */
  shared?: boolean;
  /** It can be handed to the Claude desktop app: the bar has a button for it. */
  canDesktop?: boolean;
  /** The desktop app has it: nothing can be asked in it here until that lets it go. */
  desktop?: boolean;
  /** Lights the bar's button, which calls the agent's puppet to where the window stands. Not set since every agent has one. */
  embodied?: boolean;
  /** Another player's window, shown here because they share it: their name. It is read, not talked to or moved. */
  owner?: string;
  /** What is said in another player's window, as they sent it; `chat` is empty then. */
  lines?: readonly ChatWindowLine[];
  /** Of another player's window: as wide and as tall as they made it, and scrolled as far up as theirs is. */
  size?: readonly [number, number];
  up?: number;
}

/** A size a window can have, nearest to the one asked for. */
export function windowSize(cols: number, rows: number): [number, number] {
  const within = (n: number, [lo, hi]: readonly [number, number]): number => Math.min(hi, Math.max(lo, Math.round(Number.isFinite(n) ? n : lo)));
  return [within(cols, CHAT_WINDOW_COLS), within(rows, CHAT_WINDOW_ROWS)];
}

/** The part of a window at `u`,`v` (0..1 from its top left). */
export type WindowPart = 'close' | 'share' | 'desktop' | 'embody' | 'bar' | 'body' | 'resize';

/**
 * `headerFrac`: how much of the height the bar at the top takes; `closeFrac`: how much of the width its close button;
 * `shareFrac`: the button left of that, which shows the window to the other player or hides it from them;
 * `desktopFrac`: the one left of that, which hands the conversation to the Claude desktop app;
 * `embodyFrac`: the one left of those, which gives its agent a body in the room.
 */
export function windowPart(u: number, v: number, headerFrac: number, closeFrac: number, shareFrac = 0, desktopFrac = 0, embodyFrac = 0): WindowPart {
  if (v >= headerFrac) return 'body';
  if (u >= 1 - closeFrac) return 'close';
  if (u >= 1 - closeFrac - shareFrac) return 'share';
  if (u >= 1 - closeFrac - shareFrac - desktopFrac) return 'desktop';
  return u >= 1 - closeFrac - shareFrac - desktopFrac - embodyFrac ? 'embody' : 'bar';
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
  onShare(key: string): void;
  onDesktop(key: string): void;
  onEmbody(key: string): void;
  /** The reader scrolled it. */
  onScroll?(key: string, up: number): void;
}

/** For so long after the reader scrolled, what the other player's window does is not followed: they are still at it. */
const OWN_SCROLL_MS = 500;
const GRIP_EM = 1.9;

const SHARE_EM = 5.4;
const DESKTOP_EM = 5.6;
const EMBODY_EM = 4.2;

/**
 * One conversation as a window in the room: every message whole, scrolled with the stick while pointing at it,
 * moved by its bar, and pressed to make it the one the player talks to.
 */
class ChatWindow implements ScenePanel {
  readonly group = new THREE.Group();
  private readonly em: number;
  private readonly canvas: HTMLCanvasElement | null;
  private readonly mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial> | null = null;
  /** How wide the text is, in letters' heights, and how many rows of it show. */
  private cols = WIDTH_EM;
  private shownRows = WINDOW_ROWS;
  /** Held by the grip in its corner. */
  private sizing = false;
  private scrolledAt = -Infinity;
  /** The id of the newest line of another player's window, as it was last laid out. */
  private lastLine: number | undefined;
  private texture: THREE.CanvasTexture | null = null;
  private view: ChatWindowView;
  private rows: ChatRow[] = [];
  /** For each message of `view.chat`, the row it begins at. */
  private starts: number[] = [];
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
    this.mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      // A thing in the room: a person or an object in front of it hides it, and it hides what is behind it.
      // Its clear corners write no depth, so what is behind them still shows.
      createCanvasMaterial({ alphaTest: 0.5 }),
    );
    this.group.add(this.mesh);
    if (view.size) [this.cols, this.shownRows] = windowSize(view.size[0], view.size[1]);
    this.fit();
    this.layout();
    if (view.up !== undefined) this.setScroll(view.up);
  }

  /** Makes the picture and the plane it is on as large as the window is. */
  private fit(): void {
    const { canvas, em, mesh } = this;
    if (!canvas || !mesh) return;
    canvas.width = Math.ceil(em * (this.cols + 2));
    canvas.height = Math.ceil(em * (HEADER_EM + this.shownRows * LINE_EM + FOOT_EM));
    // A texture keeps the size it first had.
    this.texture?.dispose();
    this.texture = createCanvasTexture(canvas, 1);
    setCanvasMaterialMap(mesh.material, this.texture);
    const metres = TEXT_HEIGHT_M / em;
    mesh.scale.set(canvas.width * metres, canvas.height * metres, 1);
    this.dirty = true;
  }

  get size(): [number, number] {
    return [this.cols, this.shownRows];
  }

  /**
   * @param anchored  Its top left corner stays where it is, as when it is pulled by the grip; otherwise its middle.
   * @returns Whether that changed it.
   */
  resize(cols: number, rows: number, anchored = false): boolean {
    [cols, rows] = windowSize(cols, rows);
    if (!this.mesh || (cols === this.cols && rows === this.shownRows)) return false;
    const w = this.mesh.scale.x;
    const h = this.mesh.scale.y;
    this.cols = cols;
    this.shownRows = rows;
    this.fit();
    if (anchored) {
      const right = this.tmpA.set(1, 0, 0).applyQuaternion(this.group.quaternion);
      this.group.position.addScaledVector(right, (this.mesh.scale.x - w) / 2);
      this.group.position.y -= (this.mesh.scale.y - h) / 2;
    }
    this.layout();
    this.up = scrolledUp(this.up, 0, this.rows.length, this.shownRows);
    return true;
  }

  /** The id of the message at the top of what shows; null when there is none. */
  get topId(): number | null {
    const row = Math.max(0, Math.floor(this.rows.length - this.shownRows - this.up));
    let at = -1;
    for (let i = 0; i < this.starts.length && this.starts[i] <= row; i++) at = i;
    return this.view.chat[Math.max(0, at)]?.id ?? null;
  }

  /** Rows scrolled up from the newest line. */
  get scrollUp(): number {
    return this.up;
  }

  setScroll(up: number): void {
    const next = scrolledUp(up, 0, this.rows.length, this.shownRows);
    if (next === this.up) return;
    this.up = next;
    this.dirty = true;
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

  private get shareFrac(): number {
    return this.canvas ? (this.em * SHARE_EM) / this.canvas.width : 0;
  }

  private get desktopFrac(): number {
    return this.canvas && this.view.canDesktop ? (this.em * DESKTOP_EM) / this.canvas.width : 0;
  }

  private get embodyFrac(): number {
    return this.canvas ? (this.em * EMBODY_EM) / this.canvas.width : 0;
  }

  /** The part under the pointer. Another player's window has no buttons and is not taken by its bar. */
  private partAt(): WindowPart {
    if (this.view.owner !== undefined || !this.canvas) return 'body';
    const grip = this.em * GRIP_EM;
    if (this.hitU >= 1 - grip / this.canvas.width && this.hitV >= 1 - grip / this.canvas.height) return 'resize';
    return windowPart(this.hitU, this.hitV, this.headerFrac, this.closeFrac, this.shareFrac, this.desktopFrac, this.embodyFrac);
  }

  /** Where it stands: in the frame of the group's parent, turned by `yaw` about the vertical. */
  pose(): { pos: [number, number, number]; yaw: number } {
    const { position } = this.group;
    const normal = this.tmpA.set(0, 0, 1).applyQuaternion(this.group.quaternion);
    return { pos: [position.x, position.y, position.z], yaw: Math.atan2(normal.x, normal.z) };
  }

  setPose(pos: readonly [number, number, number], yaw: number): void {
    this.group.position.set(pos[0], pos[1], pos[2]);
    this.group.rotation.set(0, yaw, 0);
  }

  get chat(): readonly ChatMessage[] {
    return this.view.chat;
  }

  get title(): string {
    return this.view.title;
  }

  /** `turn`: radians to the player's right of `forward`. All in the frame of the group's parent. */
  place(head: THREE.Vector3, forward: THREE.Vector3, turn: number): void {
    const flat = Math.hypot(forward.x, forward.z);
    const x = flat > 1e-3 ? forward.x / flat : 0;
    const z = flat > 1e-3 ? forward.z / flat : -1;
    const y = head.y - BELOW_EYES_M;
    const { x: width, y: height } = this.mesh?.scale ?? { x: 0, y: 0 };
    const spot = openSpot(this.group, { head, forward, turn, distance: DISTANCE_M, y, width, height });
    const cos = Math.cos(spot.turn);
    const sin = Math.sin(spot.turn);
    this.group.position.set(head.x + (x * cos - z * sin) * spot.distance, y, head.z + (x * sin + z * cos) * spot.distance);
    this.group.lookAt(head.x, this.group.position.y, head.z);
  }

  set(view: ChatWindowView): void {
    const before = this.view;
    this.view = view;
    if (view.size && this.resize(view.size[0], view.size[1])) {
      // Laid out anew already.
    } else if (view.chat !== before.chat || view.lines !== before.lines) this.layout();
    else if (view.title !== before.title || view.mark !== before.mark || view.selected !== before.selected || view.shared !== before.shared || view.owner !== before.owner || view.desktop !== before.desktop || view.canDesktop !== before.canDesktop || view.embodied !== before.embodied) this.dirty = true;
    // Where the other player has theirs, unless the reader is scrolling this one themself. Also when more lines came: it may not have reached that far before.
    if (view.up !== undefined && (view.up !== before.up || view.lines !== before.lines) && performance.now() - this.scrolledAt > OWN_SCROLL_MS) this.setScroll(view.up);
  }

  private layout(): void {
    const ctx = this.canvas?.getContext('2d');
    if (!ctx) return;
    ctx.font = `500 ${this.em}px ${FAMILY}`;
    const before = this.rows.length;
    const wrap = (text: string): string[] => wrapLabel(text, (s) => ctx.measureText(s).width, this.em * this.cols);
    const { lines } = this.view;
    this.rows = lines
      ? lines.flatMap((l) => [{ kind: 'who' as const, text: l.who, agent: l.agent, failed: false }, ...wrap(l.text).map((text) => ({ kind: 'text' as const, text, agent: l.agent, failed: false }))])
      : chatRows(this.view.chat, wrap);
    this.starts = [];
    if (!lines) {
      this.rows.forEach((row, i) => {
        if (row.kind === 'who') this.starts.push(i);
      });
    }
    // Lines from further back that joined another player's window do not move what the reader looks at.
    const joined = lines !== undefined && this.lastLine !== undefined && lines.at(-1)?.id === this.lastLine;
    this.lastLine = lines?.at(-1)?.id;
    if (joined) {
      this.dirty = true;
      return;
    }
    // A reader who scrolled up stays where they were; one at the end follows what is new.
    if (this.up > 0) this.up = scrolledUp(this.up + (this.rows.length - before), 0, this.rows.length, this.shownRows);
    this.dirty = true;
  }

  /** Paints if what it shows changed. Call once a frame while it is visible. */
  update(): void {
    if (this.dirty && this.group.visible) this.draw();
  }

  intersect(origin: THREE.Vector3, direction: THREE.Vector3, holding = false): number | null {
    if (!this.mesh || !this.group.visible) return null;
    if (holding && this.drag) return this.drag.dist;
    if (holding && this.sizing) return this.lastDist;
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
    if (this.sizing && this.mesh) {
      // The corner goes where the pointer is, also beyond the edge; the corner opposite stays.
      this.sizing = false;
      this.intersect(origin, direction);
      this.sizing = true;
      const wide = (this.hitU * this.mesh.scale.x) / TEXT_HEIGHT_M;
      const tall = (this.hitV * this.mesh.scale.y) / TEXT_HEIGHT_M;
      this.resize(wide - 2, (tall - HEADER_EM - FOOT_EM) / LINE_EM, true);
      return this.lastDist;
    }
    const dist = this.intersect(origin, direction);
    if (dist !== null) this.lastDist = dist;
    const over = dist === null ? null : this.partAt();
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
    if (this.over === 'resize') this.sizing = true;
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
    this.sizing = false;
    this.dirty = true;
    if (this.view.owner !== undefined || was === 'resize') return;
    if (was === 'close' && this.over === 'close') this.callbacks.onClose(this.key);
    else if (was === 'share') {
      if (this.over === 'share') this.callbacks.onShare(this.key);
    } else if (was === 'desktop') {
      if (this.over === 'desktop') this.callbacks.onDesktop(this.key);
    } else if (was === 'embody') {
      if (this.over === 'embody') this.callbacks.onEmbody(this.key);
    }
    // Taking it by the bar says "this one" as well as pressing it does.
    else if (was !== null && (moved || this.over === was)) this.callbacks.onSelect(this.key);
  }

  /** `dy` in panel pixels, positive towards the end. */
  scroll(dy: number): void {
    const next = scrolledUp(this.up, dy / (this.em * LINE_EM), this.rows.length, this.shownRows);
    if (next === this.up) return;
    this.up = next;
    this.dirty = true;
    this.scrolledAt = performance.now();
    this.callbacks.onScroll?.(this.key, next);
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
    const WINDOW_ROWS = this.shownRows;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = 'rgba(9, 18, 32, 0.96)';
    ctx.beginPath();
    ctx.roundRect(0, 0, W, H, em * 0.6);
    ctx.fill();
    // The one the player talks to has a bright edge; the others a faint one.
    const theirs = view.owner !== undefined;
    ctx.lineWidth = view.selected ? em * 0.16 : em * 0.06;
    ctx.strokeStyle = theirs ? 'rgba(196, 181, 253, 0.7)' : view.selected ? '#38bdf8' : 'rgba(186, 212, 238, 0.35)';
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
    // Another player's window has no buttons: it says whose it is.
    const desktopW = !theirs && view.canDesktop ? em * DESKTOP_EM : 0;
    const closeW = theirs ? em : em * 2.6 + em * SHARE_EM + desktopW + em * EMBODY_EM;
    ctx.textAlign = 'center';
    if (!theirs) {
      ctx.font = `600 ${em}px ${FAMILY}`;
      ctx.fillStyle = this.over === 'close' ? '#fca5a5' : 'rgba(186, 212, 238, 0.8)';
      ctx.fillText('✕', W - em * 1.3, em * 1.25);
      // Who else sees it: only the player, until they press this.
      const shareX = W - em * 2.6 - em * SHARE_EM;
      ctx.fillStyle = view.shared ? 'rgba(251, 191, 36, 0.22)' : this.over === 'share' ? 'rgba(56, 189, 248, 0.2)' : 'rgba(186, 212, 238, 0.1)';
      ctx.beginPath();
      ctx.roundRect(shareX + em * 0.2, em * 0.45, em * SHARE_EM - em * 0.4, em * 1.6, em * 0.8);
      ctx.fill();
      ctx.font = `600 ${em * 0.66}px ${FAMILY}`;
      ctx.fillStyle = view.shared ? '#fbbf24' : 'rgba(206, 226, 246, 0.9)';
      ctx.fillText(view.shared ? '● shared' : 'only you', shareX + (em * SHARE_EM) / 2, em * 1.28);
      // Where it is worked on: here, until the player hands it to the Claude desktop app.
      if (desktopW) {
        const deskX = shareX - desktopW;
        ctx.fillStyle = view.desktop ? 'rgba(167, 139, 250, 0.26)' : this.over === 'desktop' ? 'rgba(56, 189, 248, 0.2)' : 'rgba(186, 212, 238, 0.1)';
        ctx.beginPath();
        ctx.roundRect(deskX + em * 0.2, em * 0.45, desktopW - em * 0.4, em * 1.6, em * 0.8);
        ctx.fill();
        ctx.fillStyle = view.desktop ? '#c4b5fd' : 'rgba(206, 226, 246, 0.9)';
        ctx.fillText(view.desktop ? '● desktop' : 'to desktop', deskX + desktopW / 2, em * 1.28);
      }
      // Its agent as a figure in the room, which both players see.
      const bodyW = em * EMBODY_EM;
      const bodyX = shareX - desktopW - bodyW;
      ctx.fillStyle = view.embodied ? 'rgba(127, 227, 255, 0.24)' : this.over === 'embody' ? 'rgba(56, 189, 248, 0.2)' : 'rgba(186, 212, 238, 0.1)';
      ctx.beginPath();
      ctx.roundRect(bodyX + em * 0.2, em * 0.45, bodyW - em * 0.4, em * 1.6, em * 0.8);
      ctx.fill();
      ctx.fillStyle = view.embodied ? '#7fe3ff' : 'rgba(206, 226, 246, 0.9)';
      ctx.fillText(view.embodied ? '● body' : 'body', bodyX + bodyW / 2, em * 1.28);
    }
    ctx.textAlign = 'right';
    ctx.font = `600 ${em * 0.7}px ${FAMILY}`;
    const tag = theirs ? `shared by ${view.owner}` : view.selected ? 'talking to this' : this.over === 'body' ? 'press to talk to this' : this.over === 'share' ? (view.shared ? 'press to hide it from others' : 'press to show it to others') : this.over === 'embody' ? 'press to call its puppet here' : this.over === 'desktop' ? (view.desktop ? 'archive it there to have it back' : 'press to open it in the Claude app') : view.mark;
    ctx.fillStyle = theirs ? '#c4b5fd' : view.selected ? '#38bdf8' : view.mark === 'asks you' && this.over !== 'body' ? '#fbbf24' : 'rgba(186, 212, 238, 0.75)';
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
      ctx.fillText(theirs ? 'Nothing said here yet.' : 'Nothing said here yet. Hold A or X and speak,', left, top + lineHeight * 0.5);
      if (!theirs) ctx.fillText('or talk from the wrist menu.', left, top + lineHeight * 1.5);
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
    // The grip in the corner: pulled, it makes the window larger or smaller.
    if (!theirs) {
      const hot = this.over === 'resize' || this.sizing;
      ctx.strokeStyle = hot ? '#38bdf8' : 'rgba(186, 212, 238, 0.6)';
      ctx.lineWidth = em * (hot ? 0.14 : 0.09);
      ctx.lineCap = 'round';
      for (const d of [0.45, 0.85, 1.25]) {
        ctx.beginPath();
        ctx.moveTo(W - em * 0.3, H - em * (0.3 + d));
        ctx.lineTo(W - em * (0.3 + d), H - em * 0.3);
        ctx.stroke();
      }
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
  /** Those the player shows to the other player. None, until they press the button of one. */
  private readonly sharedKeys = new Set<string>();
  /** As large as the player made each; a window that comes back is that large again. */
  private readonly sizes = new Map<string, [number, number]>();
  private views: readonly ChatWindowView[] = [];
  private head = new THREE.Vector3();
  private forward = new THREE.Vector3(0, 0, -1);
  private first = 0;
  private shown = false;

  constructor(
    private readonly profile: Pick<GraphicsProfile, 'id'> | undefined,
    private readonly callbacks: { onSelect(key: string): void; onAllClosed(): void; onDesktop?(key: string): void; onEmbody?(key: string): void },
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
    for (const w of this.windows.splice(0)) this.drop(w);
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
      this.drop(w);
    }
    for (const view of this.views) {
      if (this.away.has(view.key)) continue;
      const open = this.windows.find((w) => w.key === view.key);
      const shown = { ...view, shared: this.sharedKeys.has(view.key) };
      if (open) {
        open.set(shown);
        continue;
      }
      const made = new ChatWindow(shown, this.profile, {
        onSelect: (key) => this.callbacks.onSelect(key),
        onShare: (key) => {
          if (!this.sharedKeys.delete(key)) this.sharedKeys.add(key);
          this.sync();
        },
        onDesktop: (key) => this.callbacks.onDesktop?.(key),
        onEmbody: (key) => this.callbacks.onEmbody?.(key),
        onClose: (key) => {
          this.away.add(key);
          this.sync();
          if (this.windows.length === 0) {
            this.hide();
            this.callbacks.onAllClosed();
          }
        },
      });
      const size = this.sizes.get(view.key);
      if (size) made.resize(size[0], size[1]);
      this.group.add(made.group);
      made.place(this.head, this.forward, PLACES[(this.first + this.windows.length) % PLACES.length]);
      this.windows.push(made);
    }
  }

  private drop(w: ChatWindow): void {
    this.sizes.set(w.key, w.size);
    w.dispose();
  }

  /** Where the window of a conversation stands, if it shows. */
  poseOf(key: string): { pos: [number, number, number]; yaw: number } | null {
    return (this.shown ? this.windows.find((w) => w.key === key)?.pose() : undefined) ?? null;
  }

  /** Puts one window away, as its own button does, or brings it back. */
  setAway(key: string, away: boolean): void {
    if (away ? this.away.has(key) : !this.away.delete(key)) return;
    if (away) this.away.add(key);
    if (this.shown) this.sync();
  }

  /** The other player scrolled their view of a window that is shared with them: this one goes along. */
  applyScroll(key: string, up: number): void {
    if (this.shown && this.sharedKeys.has(key)) this.windows.find((w) => w.key === key)?.setScroll(up);
  }

  /** The windows the other player is to see now: those that are shared and show here. A window that is put away is not seen by anyone. */
  sharedNow(): SharedWindow[] {
    if (!this.shown) return [];
    return this.windows.filter((w) => this.sharedKeys.has(w.key)).map((w) => ({ key: w.key, title: w.title, chat: w.chat, size: w.size, up: w.scrollUp, topId: w.topId, ...w.pose() }));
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

/**
 * The windows the other player shares, as they stand in the room: read and scrolled here, but theirs. They show
 * whether or not the player's own windows do.
 */
export class FriendChatWindows implements ScenePanel {
  readonly group = new THREE.Group();
  private readonly windows: ChatWindow[] = [];
  private readonly stack = new PanelStack(() => this.windows);
  private readonly views = new Map<string, ChatWindowView>();
  /** Scrolled here, and not yet told to their owner. */
  private readonly scrolled = new Map<string, number>();
  private toldAt = -Infinity;

  constructor(private readonly profile: Pick<GraphicsProfile, 'id'> | undefined) {
    this.group.name = 'friend-chats';
  }

  get count(): number {
    return this.windows.length;
  }

  /** A `chat_window` message of the other player, already checked. `owner`: their name. */
  apply(message: Extract<ControlMessage, { type: 'chat_window' }>, owner: string): void {
    const at = this.windows.findIndex((w) => w.key === message.key);
    if (!message.open || !message.pos || message.yaw === undefined) {
      if (at >= 0) this.windows.splice(at, 1)[0].dispose();
      this.views.delete(message.key);
      return;
    }
    const before = this.views.get(message.key);
    const size = message.size ?? before?.size;
    const up = message.up ?? before?.up;
    const view: ChatWindowView = {
      key: message.key, title: message.title ?? '', mark: '', selected: false, chat: before?.chat ?? [], owner,
      lines: message.lines ? mergeLines(before?.lines ?? [], message.lines, message.older === true) : before?.lines ?? [],
      ...(size !== undefined ? { size } : {}),
      ...(up !== undefined ? { up } : {}),
    };
    this.views.set(message.key, view);
    let w = this.windows[at];
    if (w) w.set(view);
    else {
      if (this.windows.length >= PLACES.length) return; // No more than the player themself can open.

      w = new ChatWindow(view, this.profile, {
        onSelect: () => undefined,
        onClose: () => undefined,
        onShare: () => undefined,
        onDesktop: () => undefined,
        onEmbody: () => undefined,
        onScroll: (key, up) => this.scrolled.set(key, up),
      });
      this.windows.push(w);
      this.group.add(w.group);
    }
    w.setPose(message.pos, message.yaw);
  }

  /** What the reader scrolled since this was last asked, for the windows' owner: at most 10 times a second. */
  takeScrolls(nowMs: number): Array<{ key: string; up: number }> {
    if (this.scrolled.size === 0 || nowMs - this.toldAt < 100) return [];
    this.toldAt = nowMs;
    const out = [...this.scrolled].map(([key, up]) => ({ key, up: Math.round(up * 100) / 100 }));
    this.scrolled.clear();
    return out;
  }

  /** The other player has gone. */
  clear(): void {
    this.scrolled.clear();
    for (const w of this.windows.splice(0)) w.dispose();
    this.views.clear();
    this.stack.clearAim();
    this.stack.release();
  }

  /** Call once a frame. */
  update(): void {
    for (const w of this.windows) w.update();
  }

  intersect(origin: THREE.Vector3, direction: THREE.Vector3, holding = false): number | null {
    return this.stack.intersect(origin, direction, holding);
  }

  aim(origin: THREE.Vector3, direction: THREE.Vector3): number | null {
    return this.stack.aim(origin, direction);
  }

  clearAim(): void {
    this.stack.clearAim();
  }

  press(): boolean {
    return this.stack.press();
  }

  release(): void {
    this.stack.release();
  }

  scroll(dy: number): void {
    this.stack.scroll(dy);
  }

  dispose(): void {
    this.clear();
    this.group.removeFromParent();
  }
}
