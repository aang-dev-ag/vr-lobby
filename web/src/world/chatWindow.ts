import * as THREE from 'three';
import type { GraphicsProfile } from '../scene/graphicsProfile.ts';
import type { ScenePanel } from '../scene/lobbyScene.ts';
import { openSpot } from '../scene/openSpot.ts';
import { PanelStack } from '../scene/panelStack.ts';
import { createCanvasMaterial, createCanvasTexture, setCanvasMaterialMap } from '../ui/canvasMaterial.ts';
import { CHAT_WINDOW_COLS, CHAT_WINDOW_KEY, CHAT_WINDOW_ROWS, type ChatWindowLine, type ControlMessage } from '../protocol/packets.ts';
import { chatRows, type ChatMessage, type ChatRow } from './agentChat.ts';
import type { TraceEntry } from './agentTrace.ts';
import { mergeLines, type SharedWindow } from './chatShare.ts';
import { wrapLabel } from './worldView.ts';

const DISTANCE_M = 1.3;
/** How a window that belongs to a body stands: its near edge this far beside the body, and this much nearer the player. */
const BESIDE_M = 0.22;
const NEARER_M = 0.1;
const TEXT_HEIGHT_M = 0.03;
const WIDTH_EM = 26;
/** Rows of conversation that show at once; the rest is scrolled to. */
export const WINDOW_ROWS = 12;
const LINE_EM = 1.32;
const HEADER_EM = 2.5;
/** The row of buttons under the bar, of one's own windows. */
const CHIPS_EM = 1.9;
/** Of one entry of thoughts or of the log, the last rows. */
const TRACE_ROWS = 40;
const FOOT_EM = 0.7;
/** The middle of a window, below the eyes. */
const BELOW_EYES_M = 0.12;
/** Where the windows of no body open, as turns from straight ahead (radians, positive to the player's right), in the order they come. */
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
  /** What its agent thought and did, shown where the reader asks for it (world/agentTrace.ts). Never shown to others. */
  trace?: readonly TraceEntry[];
  /** Its agent does not say what it thinks. */
  noThoughts?: boolean;
  /** Its agent has a panel of its own: whether that is open, or changed since it was last seen. */
  panel?: 'closed' | 'open' | 'changed';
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

/** A button of the row under the bar. */
export type Chip = 'thoughts' | 'log' | 'come' | 'panel' | 'desktop';

/** The part of a window at `u`,`v` (0..1 from its top left). */
export type WindowPart = 'close' | 'share' | 'bar' | 'body' | 'resize' | Chip;

const CHIP_EM: Record<Chip, number> = { thoughts: 5.4, log: 3.2, come: 5.2, panel: 4.4, desktop: 5.6 };
/** Left of the first button. */
const CHIPS_LEFT_EM = 0.6;

/** The buttons of the row under the bar and where each is, in letters' heights from the left of a window `widthEm` wide. */
export function chipsOf(view: Pick<ChatWindowView, 'panel' | 'canDesktop'>, widthEm: number): Array<{ chip: Chip; from: number; to: number }> {
  const chips: Chip[] = ['thoughts', 'log', 'come', ...(view.panel ? (['panel'] as const) : []), ...(view.canDesktop ? (['desktop'] as const) : [])];
  // A narrow window has them narrower.
  const scale = Math.min(1, (widthEm - 2 * CHIPS_LEFT_EM) / chips.reduce((sum, c) => sum + CHIP_EM[c], 0));
  let at = CHIPS_LEFT_EM;
  return chips.map((chip) => {
    const from = at;
    at += CHIP_EM[chip] * scale;
    return { chip, from, to: at };
  });
}

/**
 * `headerFrac`: how much of the height the bar at the top takes, and `chipsFrac` the row of buttons under it;
 * `closeFrac`: how much of the width the bar's close button; `shareFrac`: the button left of that, which shows the
 * window to the other player or hides it from them; `chips`: the buttons of the row, from the left.
 */
export function windowPart(
  u: number, v: number, headerFrac: number, closeFrac: number, shareFrac = 0, chipsFrac = 0, chips: ReadonlyArray<{ chip: Chip; from: number; to: number }> = [],
): WindowPart {
  if (v >= headerFrac + chipsFrac) return 'body';
  if (v >= headerFrac) return chips.find((c) => u >= c.from && u < c.to)?.chip ?? 'body';
  if (u >= 1 - closeFrac) return 'close';
  return u >= 1 - closeFrac - shareFrac ? 'share' : 'bar';
}

/** The conversation as rows, with what the agent thought and did between its lines where the reader asked for that. */
export function windowRows(
  chat: readonly ChatMessage[], trace: readonly TraceEntry[], show: { thoughts: boolean; log: boolean }, wrap: (text: string) => string[], noThoughts = false,
): ChatRow[] {
  const shown = trace.filter((e) => (e.kind === 'thought' ? show.thoughts : show.log));
  const rows: ChatRow[] = [];
  let next = 0;
  const upTo = (atMs: number): void => {
    for (; next < shown.length && shown[next].at_ms <= atMs; next++) {
      const e = shown[next];
      const kind = e.kind === 'thought' ? ('thought' as const) : ('log' as const);
      const lines = e.text.split('\n').flatMap((line) => (line.trim() ? wrap(line) : []));
      rows.push(...lines.slice(-TRACE_ROWS).map((text) => ({ kind, text, agent: true, failed: e.kind === 'error' })));
    }
  };
  for (const message of chat) {
    upTo(message.at_ms);
    rows.push(...chatRows([message], wrap));
  }
  upTo(Infinity);
  // Asked for and not there: said, so that the button does not seem to do nothing.
  const none = (kind: 'thought' | 'log', text: string): void => {
    if (!rows.some((r) => r.kind === kind)) rows.push(...wrap(text).map((t) => ({ kind, text: t, agent: true, failed: false })));
  };
  if (show.thoughts) none('thought', noThoughts ? 'This agent does not say what it thinks.' : 'No thoughts heard from this agent yet.');
  if (show.log) none('log', 'Nothing in the log yet.');
  return rows;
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
  onCome(key: string): void;
  onPanel(key: string): void;
  /** The reader scrolled it. */
  onScroll?(key: string, up: number): void;
}

/** For so long after the reader scrolled, what the other player's window does is not followed: they are still at it. */
const OWN_SCROLL_MS = 500;
const GRIP_EM = 1.9;

const SHARE_EM = 5.4;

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
  /** Which of the agent's own business the reader asked to see. */
  readonly show = { thoughts: false, log: false };
  /** Where the body it belongs to was, when it last went along with it. */
  private anchor: THREE.Vector3 | null = null;
  /** Held by its bar: how far along the ray, and where on the window. */
  private drag: { dist: number; x: number; y: number } | null = null;
  private dirty = true;
  /** How far the pointer's ray last went to reach the window. */
  private lastDist = DISTANCE_M;
  private readonly tmpA = new THREE.Vector3();
  private readonly tmpB = new THREE.Vector3();
  private readonly tmpC = new THREE.Vector3();
  private readonly tmpD = new THREE.Vector3();

  constructor(view: ChatWindowView, profile: Pick<GraphicsProfile, 'id'> | undefined, private readonly callbacks: WindowCallbacks, show = { thoughts: false, log: false }) {
    this.view = view;
    Object.assign(this.show, show);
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
    canvas.height = Math.ceil(em * (this.topEm + this.shownRows * LINE_EM + FOOT_EM));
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

  /** How far down the lines begin, in letters' heights. */
  private get topEm(): number {
    return HEADER_EM + (this.view.owner === undefined ? CHIPS_EM : 0);
  }

  /** The part under the pointer. Another player's window has no buttons and is not taken by its bar. */
  private partAt(): WindowPart {
    const { canvas, em, view } = this;
    if (view.owner !== undefined || !canvas) return 'body';
    const grip = em * GRIP_EM;
    if (this.hitU >= 1 - grip / canvas.width && this.hitV >= 1 - grip / canvas.height) return 'resize';
    const widthEm = canvas.width / em;
    const chips = chipsOf(view, widthEm).map((c) => ({ chip: c.chip, from: c.from / widthEm, to: c.to / widthEm }));
    return windowPart(this.hitU, this.hitV, (em * HEADER_EM) / canvas.height, (em * 2.6) / canvas.width, (em * SHARE_EM) / canvas.width, (em * CHIPS_EM) / canvas.height, chips);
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

  /** Beside the body at `anchor`, on the side away from `taken`, turned to the player. All in the frame of the group's parent. */
  placeBeside(anchor: THREE.Vector3, head: THREE.Vector3, taken: ReadonlyArray<THREE.Vector3>): void {
    const dx = anchor.x - head.x;
    const dz = anchor.z - head.z;
    const len = Math.hypot(dx, dz) || 1;
    const half = (this.mesh?.scale.x ?? 0) / 2;
    const y = head.y - BELOW_EYES_M;
    const at = (side: 1 | -1): THREE.Vector3 =>
      new THREE.Vector3(anchor.x - (dz / len) * side * (half + BESIDE_M) - (dx / len) * NEARER_M, y, anchor.z + (dx / len) * side * (half + BESIDE_M) - (dz / len) * NEARER_M);
    const right = at(1);
    this.group.position.copy(taken.some((p) => Math.hypot(p.x - right.x, p.z - right.z) < half) ? at(-1) : right);
    this.group.lookAt(head.x, y, head.z);
    this.anchor = anchor.clone();
  }

  /** Goes where its body went, and turns to the player again. While it is carried, it stays in the hand. */
  follow(anchor: THREE.Vector3, head: THREE.Vector3): void {
    const before = this.anchor;
    if (!before) return;
    if (!this.drag && anchor.distanceToSquared(before) > 1e-8) {
      this.group.position.add(this.tmpA.subVectors(anchor, before));
      this.group.lookAt(head.x, this.group.position.y, head.z);
    }
    before.copy(anchor);
  }

  set(view: ChatWindowView): void {
    const before = this.view;
    this.view = view;
    if (view.size && this.resize(view.size[0], view.size[1])) {
      // Laid out anew already.
    } else if (view.chat !== before.chat || view.lines !== before.lines || view.trace !== before.trace) this.layout();
    else if (view.title !== before.title || view.mark !== before.mark || view.selected !== before.selected || view.shared !== before.shared || view.owner !== before.owner || view.desktop !== before.desktop || view.canDesktop !== before.canDesktop || view.panel !== before.panel) this.dirty = true;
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
      : windowRows(this.view.chat, this.view.trace ?? [], this.show, wrap, this.view.noThoughts);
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
      this.resize(wide - 2, (tall - this.topEm - FOOT_EM) / LINE_EM, true);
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
    } else if (was === 'thoughts' || was === 'log') {
      if (this.over !== was) return;
      this.show[was] = !this.show[was];
      // What was asked for is at the end, where it is looked at.
      this.up = 0;
      this.layout();
    } else if (was === 'desktop' || was === 'come' || was === 'panel') {
      if (this.over !== was) return;
      if (was === 'desktop') this.callbacks.onDesktop(this.key);
      else if (was === 'come') this.callbacks.onCome(this.key);
      else this.callbacks.onPanel(this.key);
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
    const top = em * this.topEm;
    const barH = em * HEADER_EM;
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
      ctx.roundRect(em * 0.2, em * 0.2, W - em * 0.4, barH - em * 0.4, em * 0.45);
      ctx.fill();
    }
    ctx.textBaseline = 'middle';
    // Another player's window has no buttons: it says whose it is.
    const closeW = theirs ? em : em * 2.6 + em * SHARE_EM;
    ctx.textAlign = 'center';
    if (!theirs) {
      ctx.font = `600 ${em}px ${FAMILY}`;
      ctx.fillStyle = this.over === 'close' ? '#fca5a5' : 'rgba(186, 212, 238, 0.8)';
      ctx.fillText('✕', W - em * 1.3, em * 1.25);
      const pill = (x: number, y: number, w: number, label: string, lit: string | null, hot: boolean, colour: string): void => {
        ctx.fillStyle = lit ?? (hot ? 'rgba(56, 189, 248, 0.2)' : 'rgba(186, 212, 238, 0.1)');
        ctx.beginPath();
        ctx.roundRect(x + em * 0.2, y, w - em * 0.4, em * 1.6, em * 0.8);
        ctx.fill();
        ctx.fillStyle = colour;
        ctx.fillText(label, x + w / 2, y + em * 0.83, w - em * 0.6);
      };
      ctx.font = `600 ${em * 0.66}px ${FAMILY}`;
      // Who else sees it: only the player, until they press this.
      pill(W - em * 2.6 - em * SHARE_EM, em * 0.45, em * SHARE_EM, view.shared ? '● shared' : 'only you', view.shared ? 'rgba(251, 191, 36, 0.22)' : null, this.over === 'share', view.shared ? '#fbbf24' : 'rgba(206, 226, 246, 0.9)');
      for (const { chip, from, to } of chipsOf(view, W / em)) {
        const on = chip === 'thoughts' || chip === 'log' ? this.show[chip] : chip === 'panel' ? view.panel === 'open' : chip === 'desktop' && view.desktop === true;
        const label = { thoughts: 'thoughts', log: 'log', come: 'call here', panel: view.panel === 'changed' ? '● panel' : 'panel', desktop: view.desktop ? 'on desktop' : 'to desktop' }[chip];
        const colour = chip === 'panel' && view.panel === 'changed' ? '#fbbf24' : on ? '#7fe3ff' : 'rgba(206, 226, 246, 0.9)';
        pill(from * em, barH - em * 0.15, (to - from) * em, label, on ? 'rgba(127, 227, 255, 0.24)' : null, this.over === chip, colour);
      }
    }
    ctx.textAlign = 'right';
    ctx.font = `600 ${em * 0.7}px ${FAMILY}`;
    const tag = theirs ? `shared by ${view.owner}` : view.selected ? 'talking to this' : this.over === 'body' ? 'press to talk to this' : this.over === 'share' ? (view.shared ? 'press to hide it from others' : 'press to show it to others') : this.over === 'desktop' ? (view.desktop ? 'archive it there to have it back' : 'press to open it in the Claude app') : view.mark;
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
      } else if (row.kind === 'thought') {
        ctx.font = `italic 500 ${em * 0.86}px ${FAMILY}`;
        ctx.fillStyle = 'rgba(196, 181, 253, 0.85)';
        ctx.fillText(row.text, left + em * 0.6, y, W - 2 * left - em * 0.6);
      } else if (row.kind === 'log') {
        ctx.font = `500 ${em * 0.72}px ui-monospace, Menlo, Consolas, monospace`;
        ctx.fillStyle = row.failed ? '#fbbf24' : 'rgba(186, 212, 238, 0.65)';
        ctx.fillText(row.text, left + em * 0.6, y, W - 2 * left - em * 0.6);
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

/** The key a shared window has for the other player: only the hosted agent's conversations have keys of their own there. */
export const sharedKey = (key: string): string => (CHAT_WINDOW_KEY.test(key) ? key : '');

/** Where the player is as a window opens, and where the body it belongs to is. All in the room frame. */
export interface WindowPlace {
  head: THREE.Vector3;
  forward: THREE.Vector3;
  /** The body's eyes; without one the window opens around the player. */
  anchor?: THREE.Vector3 | null | undefined;
}

/**
 * The conversations with the player's agents as windows in the room, for VR, where the page around the canvas
 * cannot be seen. Each belongs to one agent: it opens beside that agent's body, goes where the body goes, and can
 * be carried elsewhere by its bar. One draw call for each while they show.
 */
export class ChatWindows implements ScenePanel {
  readonly group = new THREE.Group();
  private readonly windows: ChatWindow[] = [];
  private readonly stack = new PanelStack(() => this.windows);
  /** Those the player shows to the other player. None, until they press the button of one. */
  private readonly sharedKeys = new Set<string>();
  /** As large as the player made each, and what they had it show; a window that comes back has both again. */
  private readonly sizes = new Map<string, [number, number]>();
  private readonly shows = new Map<string, { thoughts: boolean; log: boolean }>();
  private views: readonly ChatWindowView[] = [];

  constructor(
    private readonly profile: Pick<GraphicsProfile, 'id'> | undefined,
    private readonly callbacks: { onSelect(key: string): void; onDesktop?(key: string): void; onCome?(key: string): void; onPanel?(key: string): void },
  ) {
    this.group.name = 'agent-chats';
    this.group.visible = false;
  }

  get visible(): boolean {
    return this.windows.length > 0;
  }

  isOpen(key: string): boolean {
    return this.windows.some((w) => w.key === key);
  }

  /** Opens the window of `key`, if there is such a conversation. An open one is left where it stands. */
  open(key: string, place: WindowPlace): boolean {
    const view = this.views.find((v) => v.key === key);
    if (!view) return false;
    if (this.isOpen(key)) return true;
    const made = new ChatWindow({ ...view, shared: this.sharedKeys.has(key) }, this.profile, {
      onSelect: (k) => this.callbacks.onSelect(k),
      onShare: (k) => this.toggleShared(k),
      onDesktop: (k) => this.callbacks.onDesktop?.(k),
      onCome: (k) => this.callbacks.onCome?.(k),
      onPanel: (k) => this.callbacks.onPanel?.(k),
      onClose: (k) => this.close(k),
    }, this.shows.get(key));
    const size = this.sizes.get(key);
    if (size) made.resize(size[0], size[1]);
    this.group.add(made.group);
    if (place.anchor) made.placeBeside(place.anchor, place.head, this.windows.map((w) => w.group.position));
    else made.place(place.head, place.forward, PLACES[this.windows.length % PLACES.length]);
    this.windows.push(made);
    this.group.visible = true;
    return true;
  }

  close(key: string): void {
    const at = this.windows.findIndex((w) => w.key === key);
    if (at < 0) return;
    // The pointer may be on it: the stack is left empty-handed.
    this.stack.clearAim();
    this.stack.release();
    this.drop(this.windows.splice(at, 1)[0]);
    this.group.visible = this.windows.length > 0;
  }

  hide(): void {
    for (const w of [...this.windows]) this.close(w.key);
  }

  set(views: readonly ChatWindowView[]): void {
    this.views = views;
    for (const w of [...this.windows]) {
      const view = views.find((v) => v.key === w.key);
      if (!view) this.close(w.key);
      else w.set({ ...view, shared: this.sharedKeys.has(view.key) });
    }
  }

  /** Once a frame: each window goes where its body went. */
  follow(anchorOf: (key: string) => THREE.Vector3 | null, head: THREE.Vector3): void {
    for (const w of this.windows) {
      const anchor = anchorOf(w.key);
      if (anchor) w.follow(anchor, head);
    }
  }

  private toggleShared(key: string): void {
    if (!this.sharedKeys.delete(key)) {
      // The other player has one window for all that has no key of its own there.
      for (const other of this.sharedKeys) if (sharedKey(other) === sharedKey(key)) this.sharedKeys.delete(other);
      this.sharedKeys.add(key);
    }
    this.set(this.views);
  }

  private drop(w: ChatWindow): void {
    this.sizes.set(w.key, w.size);
    this.shows.set(w.key, { ...w.show });
    w.dispose();
  }

  /** Where the window of a conversation stands, if it shows. */
  poseOf(key: string): { pos: [number, number, number]; yaw: number } | null {
    return this.windows.find((w) => w.key === key)?.pose() ?? null;
  }

  /** The other player scrolled their view of a window that is shared with them: this one goes along. */
  applyScroll(key: string, up: number): void {
    this.windows.find((w) => this.sharedKeys.has(w.key) && sharedKey(w.key) === key)?.setScroll(up);
  }

  /** The windows the other player is to see now: those that are shared and show here. A window that is put away is not seen by anyone. */
  sharedNow(): SharedWindow[] {
    return this.windows.filter((w) => this.sharedKeys.has(w.key)).map((w) => ({ key: sharedKey(w.key), title: w.title, chat: w.chat, size: w.size, up: w.scrollUp, topId: w.topId, ...w.pose() }));
  }

  /**
   * Whether the player has the window of this conversation before their eyes: it shows, and stands within `withinRad`
   * of where they look. `head` and `forward` in the room frame.
   */
  looksAt(key: string, head: THREE.Vector3, forward: THREE.Vector3, withinRad = 0.6): boolean {
    const w = this.windows.find((x) => x.key === key);
    if (!w) return false;
    const to = w.group.position.clone().sub(head);
    const len = to.length() * forward.length();
    return len > 0 && Math.acos(Math.min(1, Math.max(-1, to.dot(forward) / len))) <= withinRad;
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
        onCome: () => undefined,
        onPanel: () => undefined,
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
