import * as THREE from 'three';
import { defaultMeasure } from '../ui/fonts.ts';
import type { GuestInput } from '../ui/guest.ts';
import { windowMovable, type Movable, type ThingOption } from '../ui/movable.ts';
import type { Shareable } from '../ui/share.ts';
import { spareCanvas } from '../ui/surface.ts';
import type { UiWindow } from '../ui/window.ts';
import { PANEL_PX, VIEW_PX } from './panelContent.ts';
import { PanelModel, type PanelCallbacks } from './panelModel.ts';

/** The lobby drawer's pose: this wide, this far ahead of the head, its middle this far below the eyes. */
const WIDTH_M = 0.8;
export const DISTANCE_M = 1.15;
const BELOW_EYES_M = 0.06;
/** A panel that grows while it is open grows downwards, but its lower edge, with a question's buttons, stays in reach. */
const LOWEST_BELOW_EYES_M = 0.75;
export const METRES_PER_PX = WIDTH_M / PANEL_PX;

/** From further away, or this far off to a side (30°), the small print of the header is not counted on. */
const READABLE_M = 1.6;
const READABLE_COS = Math.cos(Math.PI / 6);

/** Whether a control has something to do shows on it, so it is part of what was shown; what it does is not. */
const presence = (_key: string, value: unknown): unknown => (typeof value === 'function' ? true : value);

/** A window has no thing to follow here. */
const NO_HEAD = new THREE.Vector3();

export interface AgentPanelOptions {
  /** Leaves the panel's own close button out. */
  noClose?: boolean;
  /** Stands a copy in the room that stays there, also after a reload (screen/pinnedPanels.ts). */
  keep?: () => void;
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
 * The panel a player's agent wrote for them, as a window in the room (ui/window.ts) and as a canvas for the
 * page. One canvas serves both: it is what the window paints, and it is `flatCanvas`, which the page may put
 * into a container of its own. It is painted again only when what it shows changed; while the panel is
 * neither open in the room nor shown on the page nothing is painted.
 *
 * The window and what lays it out are fetched only once there is something to show, so that a lobby without
 * a hosted agent does not load them. Until they are there nothing is shown and no pointer finds it.
 *
 * In the room it appears in front of the player and stays put there, until they move it by its gizmo.
 * Both players see and use it, until the one whose agent it is switches Shared off: the friend has a picture of it
 * and presses that. What the agent may do on its owner's computer is its owner's alone to answer (`ownerOnly`).
 */
export class AgentPanel {
  readonly group = new THREE.Group();
  readonly model: PanelModel;
  /** The panel's picture, or null where there is no DOM. */
  readonly flatCanvas: HTMLCanvasElement | null;

  private readonly callbacks: Partial<PanelCallbacks>;
  private readonly measure;
  private window: UiWindow | null = null;
  private loading: Promise<void> | null = null;
  private disposed = false;
  private flat = false;
  private mirror = false;
  /** The model's version the window has, and what its content then was. */
  private synced = 0;
  private signature = '';
  private from: PanelPlace | null = null;
  private readonly keep: (() => void) | undefined;
  private moving: Movable | null = null;

  private readonly tmpNormal = new THREE.Vector3();
  private readonly tmpPos = new THREE.Vector3();

  constructor(callbacks: Partial<PanelCallbacks> = {}, options: AgentPanelOptions = {}) {
    this.callbacks = callbacks;
    this.keep = options.keep;
    this.group.name = 'agent-panel';
    this.group.visible = false;
    this.flatCanvas = spareCanvas();
    this.measure = defaultMeasure();
    this.model = new PanelModel(this.measure, callbacks, options.noClose !== undefined ? { noClose: options.noClose } : {});
  }

  /** Fetches the window, once. Everything here works without waiting for it. */
  load(): Promise<void> {
    this.loading ??= import('../ui/window.ts').then(
      ({ UiWindow }) => {
        if (this.disposed) return;
        this.window = new UiWindow({
          canvas: this.flatCanvas,
          measure: this.measure,
          widthPx: PANEL_PX,
          viewPx: VIEW_PX,
          metresPerPx: METRES_PER_PX,
          resizable: false,
          pressable: () => !this.model.guarded,
          onClose: () => this.callbacks.onClose?.(),
        });
        this.window.shareByDefault(true);
        this.group.add(this.window.group);
        this.moving = windowMovable(this.window, {
          key: 'agent-panel',
          title: () => 'Your agent’s panel',
          sharing: { shared: () => this.window!.shared, set: (on) => this.window!.share(on) },
          options: () => this.menuOptions(),
        });
        if (this.from && this.group.visible) this.stand(this.from);
        this.update();
      },
      (err: unknown) => {
        // Asked for again the next time it is opened.
        this.loading = null;
        console.warn('Agent panel: its window could not be loaded', err);
      },
    );
    return this.loading;
  }

  private menuOptions(): ThingOption[] {
    const options: ThingOption[] = [];
    if (this.keep) options.push({ kind: 'button', id: 'keep', label: 'Keep it in the room', press: this.keep });
    if (!this.model.content().noClose) options.push({ kind: 'button', id: 'close', label: 'Close', style: 'danger', press: () => this.callbacks.onClose?.() });
    return options;
  }

  /** What the player moves it by, while it is open. */
  movables(): readonly Movable[] {
    return this.group.visible && this.moving ? [this.moving] : [];
  }

  /** It, while the friend is shown it (ui/share.ts). */
  elements(): readonly Shareable[] {
    return this.group.visible && this.window?.shared ? [this.window] : [];
  }

  /** Whether the panel is open in the room. */
  get visible(): boolean {
    return this.group.visible;
  }

  /** The plane it is drawn on, or null until the window is there. */
  get mesh(): THREE.Mesh | null {
    return this.window?.mesh ?? null;
  }

  /** How often it was painted, for whoever copies the picture. */
  get paints(): number {
    return this.window?.paints ?? 0;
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
    if (mirrored) this.update();
  }

  /** Where it was opened from, or null while it is closed. */
  get place(): PanelPlace | null {
    return this.group.visible ? this.from : null;
  }

  /** What it takes up in the room while it is open, for what must not lie over it. */
  get obstacle(): { position: THREE.Vector3; width: number; top: number } | null {
    if (!this.group.visible || !this.window) return null;
    const { position } = this.window.group;
    return { position, width: this.window.widthM, top: position.y + this.window.heightM / 2 };
  }

  /**
   * Whether all of `text`, an answer of the agent, is in front of the player on the panel: they stand
   * where they can read it and look its way.
   */
  showsReply(text: string, head: THREE.Vector3, forward: THREE.Vector3): boolean {
    if (!this.group.visible || !this.window) return false;
    const { position, quaternion } = this.window.group;
    const to = this.tmpPos.copy(position).sub(head).setY(0);
    const dist = to.length();
    const ahead = to.dot(forward) / (dist * Math.hypot(forward.x, forward.z) || 1);
    const facing = -to.dot(this.tmpNormal.set(0, 0, 1).applyQuaternion(quaternion)) / (dist || 1);
    return dist <= READABLE_M && ahead >= READABLE_COS && facing >= READABLE_COS && this.model.showsReply(text);
  }

  /** Opens the panel in front of the player. `head` and `forward` in the frame of the group's parent, with +Y up. */
  open(head: THREE.Vector3, forward: THREE.Vector3): void {
    this.from = { head: head.toArray(), forward: forward.toArray() };
    this.group.visible = true;
    this.model.shown();
    if (this.window) this.stand(this.from);
    else void this.load();
  }

  /** In front of where the player was, straight ahead at their height also when they look at their wrist. */
  private stand({ head, forward }: PanelPlace): void {
    this.sync();
    this.window!.openIn(new THREE.Vector3(...head), new THREE.Vector3(...forward), 0, { distance: DISTANCE_M, below: BELOW_EYES_M, lowest: LOWEST_BELOW_EYES_M });
    this.update();
  }

  /** Hides the panel in the room. The agent goes on. */
  close(): void {
    this.group.visible = false;
    this.clearAim();
    this.release();
  }

  /** Gives the window what the model says, so that what is pointed at is what there is. */
  private sync(): void {
    // Again if the window, given new content, let go of a slider: the model has then changed once more.
    while (this.window && this.synced !== this.model.version) {
      this.synced = this.model.version;
      const content = this.model.content();
      // Not all that changes in the model shows: then nothing is painted or uploaded.
      const signature = JSON.stringify(content, presence);
      if (signature === this.signature) return;
      this.signature = signature;
      this.window.setContent(content);
    }
  }

  /**
   * Call once a frame. Paints and uploads only if what the panel shows changed; otherwise it compares
   * a few numbers and returns false.
   */
  update(_nowMs?: number): boolean {
    if (!this.window) {
      if (this.model.agent || this.model.panel || this.group.visible || this.flat || this.mirror) void this.load();
      return false;
    }
    if (!(this.group.visible || this.flat || this.mirror)) return false;
    this.sync();
    const before = this.window.paints;
    this.window.update(NO_HEAD);
    return this.window.paints !== before;
  }

  /**
   * How far along a ray the panel is, in world coordinates with `direction` of length 1, or null when the
   * ray misses it (or comes from behind). Points at nothing: with two hands, one may only be in the way.
   * `holding`: for the pointer that holds something on the panel. A slider it holds goes on beyond the edges.
   */
  intersect(origin: THREE.Vector3, direction: THREE.Vector3, holding = false): number | null {
    return this.group.visible ? (this.window?.intersect(origin, direction, holding) ?? null) : null;
  }

  /** Points at the panel along a ray, as `intersect`; a miss points at nothing. */
  aim(origin: THREE.Vector3, direction: THREE.Vector3): number | null {
    if (!this.group.visible) return null;
    this.sync();
    return this.window?.aim(origin, direction) ?? null;
  }

  /** The same for a hit on the panel's plane, `uv` from its lower left as a `THREE.Raycaster` gives it. */
  aimUv(uv: { x: number; y: number }): void {
    this.pointAt(uv.x, 1 - uv.y);
  }

  /** `u`,`v` from the panel's top left. */
  private pointAt(u: number, v: number): void {
    this.sync();
    const window = this.window;
    if (!window) return;
    window.pointAt({ x: u * window.size.widthPx, y: v * window.heightPx });
  }

  /** Nothing points at the panel any more. */
  clearAim(): void {
    this.window?.clearAim();
  }

  /** Trigger or pinch went down while pointing at the panel. False when nothing points at it. */
  press(): boolean {
    this.sync();
    return this.window?.press() ?? false;
  }

  /** Trigger or pinch was let go. */
  release(): void {
    this.sync();
    this.window?.release();
  }

  /** The friend uses the picture of it that stands in the room elsewhere (hostedPanelSource.ts). */
  guest(input: GuestInput): void {
    this.sync();
    this.window?.guest(input, true);
  }

  /** Scrolls the content, in canvas pixels. */
  scroll(dy: number): void {
    this.sync();
    this.window?.scroll(dy);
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
    /** Where the pointer is; off the canvas it points at nothing, unless it holds something. */
    const point = (e: PointerEvent): void => {
      const { u, v } = this.uvFromClient(e.clientX, e.clientY);
      if (this.window?.gripped || (u >= 0 && u <= 1 && v >= 0 && v <= 1)) this.pointAt(u, v);
      else this.window?.pointAt(null);
    };
    const move = (e: PointerEvent): void => {
      point(e);
      this.update();
    };
    const down = (e: PointerEvent): void => {
      if (e.button !== 0) return;
      canvas.setPointerCapture?.(e.pointerId);
      point(e);
      this.press();
      this.update();
      e.preventDefault();
    };
    const up = (): void => {
      this.release();
      this.update();
    };
    const leave = (): void => {
      if (!this.window?.gripped) this.window?.pointAt(null);
      this.update();
    };
    const cancel = (): void => {
      // Not a release: nothing is to happen.
      this.window?.pointAt(null);
      this.release();
      this.update();
    };
    const wheel = (e: WheelEvent): void => {
      const window = this.window;
      if (!window?.canScroll) return;
      const r = canvas.getBoundingClientRect();
      const lines = e.deltaMode === 1 ? 40 : 1;
      this.scroll(e.deltaY * lines * (r.height > 0 ? window.heightPx / r.height : 1));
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
   * Drawn onto a canvas of its own: no WebGL, and the panel need not be open.
   * Null where there is no canvas, or before the window is there.
   */
  screenshot(width: number): PanelScreenshot | null {
    this.sync();
    const canvas = this.window?.snapshot(Math.round(Math.min(1024, Math.max(256, Number.isFinite(width) ? width : 512))));
    if (!canvas) return null;
    const url = canvas.toDataURL('image/png');
    const comma = url.indexOf(',');
    if (!url.startsWith('data:image/png') || comma < 0) return null;
    return { mime: 'image/png', data_b64: url.slice(comma + 1), width: canvas.width, height: canvas.height };
  }

  dispose(): void {
    this.disposed = true;
    this.window?.dispose();
    this.group.removeFromParent();
  }
}
