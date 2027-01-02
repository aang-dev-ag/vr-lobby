/**
 * The screens in the room: any number of each player's. It owns their meshes, where they stand, what a ray
 * is on and the layers the headset composes them in.
 */
import * as THREE from 'three';
import { SHARED_EYE_HEIGHT_M } from '../avatar/spatialTemplate.ts';
import type { VideoSources } from '../ui/video.ts';
import { aboveFloor, clampPlacement, defaultPlacement, facing, resizedWidth, tilted, type Placement } from './layout.ts';
import {
  VirtualScreen,
  type ScreenCanvas,
  type ScreenChrome,
  type ScreenFilterMode,
  type ScreenPart,
} from './virtualScreen.ts';

export type ScreenOwner = 'local' | 'remote';

/** A screen as it is to be shown. */
export interface RoomScreen {
  id: string;
  stream: MediaStream | null;
  /** One of this page's canvases, shown directly in place of `stream`. */
  canvasSource?: ScreenCanvas | undefined;
  label: string;
  /** Null: its default place. */
  placement: Placement | null;
  /** It turns to this player, wherever they are. */
  turns?: boolean | undefined;
  /** The owner's corner and mark; only for one's own screens. */
  chrome?: ScreenChrome | undefined;
  /** Width / height, where it is known before the picture is. */
  aspect?: number | undefined;
}

export interface ScreenTarget {
  owner: ScreenOwner;
  id: string;
  part: ScreenPart;
  u: number;
  v: number;
  distance: number;
}

/** A screen whose corner one ray holds. */
export interface ScreenHold {
  id: string;
  /** How far along the ray it is. */
  distance: number;
}

/** A headset composes only so many layers; screens beyond these are drawn with the room. */
const MAX_QUAD_LAYERS = 8;

interface Entry {
  owner: ScreenOwner;
  id: string;
  screen: VirtualScreen;
  stream: MediaStream | null;
  canvas: ScreenCanvas | null;
  placement: Placement | null;
  turns: boolean;
}

/**
 * What the screens that show something are called where a window asks for a video (`ui/video.ts`):
 * `my-screen` and `friend-screen` for the first of each, `my-screen:<id>`, `friend-screen:<id>`, and
 * `bridge:<source>` for one the lobby bridge forwards. Agents are told these, so no title is in them, and
 * an id of a friend's that is not a plain one is left out.
 */
export function screenVideoNames<T extends { id: string }>(local: readonly T[], remote: readonly T[]): Array<[string, T]> {
  const named = (screens: readonly T[], owner: 'my-screen' | 'friend-screen'): Array<[string, T]> =>
    screens.flatMap((screen, i): Array<[string, T]> => {
      const first: Array<[string, T]> = i === 0 ? [[owner, screen]] : [];
      if (!/^[A-Za-z0-9_-]{1,40}$/.test(screen.id)) return first;
      const forwarded = owner === 'my-screen' && screen.id.startsWith('b-');
      return [...first, [forwarded ? `bridge:${screen.id.slice(2)}` : `${owner}:${screen.id}`, screen]];
    });
  return [...named(local, 'my-screen'), ...named(remote, 'friend-screen')];
}

export class ScreenRoom implements VideoSources {
  readonly group = new THREE.Group();
  /** Ids of one's own screens that take clicks. */
  readonly controllable = new Set<string>();
  /** The friend's screens that are panels we may press (screen/panelGuest.ts). */
  readonly usable = new Set<string>();
  private readonly screens: Record<ScreenOwner, Entry[]> = { local: [], remote: [] };
  private seatIndex = 0;
  private maxAnisotropy: number;
  /** Screens came or went since the layers were made. */
  layersDirty = false;
  /** Elements the friend is shown as screens, so that where they point shows on them. */
  elements: { placeDot(dot: THREE.Object3D, id: string, u: number, v: number): boolean } | null = null;

  constructor(
    maxAnisotropy: number,
    private sharpness = 0.45,
    private filter: ScreenFilterMode = 'fast',
  ) {
    this.maxAnisotropy = maxAnisotropy;
  }

  setQuality(opts: { maxAnisotropy: number; sharpness: number; filter: ScreenFilterMode }): void {
    this.maxAnisotropy = opts.maxAnisotropy;
    this.sharpness = opts.sharpness;
    this.filter = opts.filter;
    for (const entry of this.all()) entry.screen.setQuality(opts);
  }

  setSeat(seatIndex: number): void {
    this.seatIndex = seatIndex;
    this.arrange();
  }

  /** Replaces one side's screens. Those that stay keep their mesh and their video. */
  set(owner: ScreenOwner, list: readonly RoomScreen[]): void {
    const before = new Map(this.screens[owner].map((e) => [e.id, e]));
    this.screens[owner] = list.map((want) => {
      let entry = before.get(want.id);
      before.delete(want.id);
      if (!entry) {
        const screen = new VirtualScreen({
          label: want.label,
          widthM: 1.92,
          heightM: 1.08,
          maxAnisotropy: this.maxAnisotropy,
          sharpness: this.sharpness,
          filter: this.filter,
        });
        this.group.add(screen.group);
        entry = { owner, id: want.id, screen, stream: null, canvas: null, placement: null, turns: false };
        this.layersDirty = true;
      }
      const canvas = want.canvasSource ?? null;
      if (entry.stream !== want.stream || entry.canvas !== canvas) {
        entry.stream = want.stream;
        entry.canvas = canvas;
        if (canvas) entry.screen.setCanvas(canvas, want.label);
        else entry.screen.setStream(want.stream, want.label);
        this.layersDirty = true;
      }
      if (want.aspect) entry.screen.setAspect(want.aspect);
      entry.screen.setStatusText(want.stream ? want.label : 'Waiting for video…');
      entry.screen.setChrome(want.chrome ?? null);
      entry.placement = want.placement;
      entry.turns = want.turns === true;
      return entry;
    });
    for (const gone of before.values()) {
      this.group.remove(gone.screen.group);
      gone.screen.dispose();
      this.layersDirty = true;
    }
    this.arrange();
  }

  private arrange(): void {
    for (const owner of ['local', 'remote'] as const) {
      // The host's screens are on the left (in front of seat 0) and the guest's on the right.
      const side = (owner === 'local') === (this.seatIndex === 0) ? -1 : 1;
      this.screens[owner].forEach((entry, index) => {
        this.apply(entry, entry.placement ?? defaultPlacement(side, index, SHARED_EYE_HEIGHT_M));
      });
    }
  }

  private apply(entry: Entry, p: Placement): void {
    const { group } = entry.screen;
    entry.screen.setWidth(p.size);
    const moved = group.position.x !== p.pos[0] || group.position.y !== p.pos[1] || group.position.z !== p.pos[2];
    if (moved || group.rotation.y !== p.yaw || group.rotation.x !== p.pitch) entry.screen.layoutDirty = true;
    group.position.set(p.pos[0], p.pos[1], p.pos[2]);
    group.rotation.set(p.pitch, p.yaw, 0, 'YXZ');
  }

  /** Once a frame: those that turn to whoever looks at them turn to `head`. */
  face(head: THREE.Vector3): void {
    for (const entry of this.screens.remote) {
      if (entry.turns && entry.placement) this.apply(entry, { ...entry.placement, ...facing(entry.placement.pos, head.toArray()) });
    }
  }

  private find(owner: ScreenOwner, id: string): Entry | undefined {
    return this.screens[owner].find((e) => e.id === id);
  }

  get(owner: ScreenOwner, id: string): VirtualScreen | null {
    return this.find(owner, id)?.screen ?? null;
  }

  private *all(): Iterable<Entry> {
    yield* this.screens.remote;
    yield* this.screens.local;
  }

  private named(): Array<[string, Entry]> {
    const showing = (owner: ScreenOwner): Entry[] => this.screens[owner].filter((e) => e.screen.isSharing && !e.screen.isCanvas);
    return screenVideoNames(showing('local'), showing('remote'));
  }

  videoNames(): string[] {
    return this.named().map(([name]) => name);
  }

  videoNamed(name: string): HTMLVideoElement | null {
    return this.named().find(([n]) => n === name)?.[1].screen.video ?? null;
  }

  /** Where a screen stands now. */
  placementOf(owner: ScreenOwner, id: string): Placement | null {
    const entry = this.find(owner, id);
    if (!entry) return null;
    const { position, rotation } = entry.screen.group;
    return { pos: [position.x, position.y, position.z], yaw: rotation.y, pitch: rotation.x, size: entry.screen.widthM };
  }

  hitTest(origin: THREE.Vector3, direction: THREE.Vector3): ScreenTarget | null {
    let best: ScreenTarget | null = null;
    for (const entry of this.all()) {
      const hit = entry.screen.intersectRay(origin, direction);
      if (hit && (!best || hit.distance < best.distance)) best = { owner: entry.owner, id: entry.id, ...hit };
    }
    return best;
  }

  /** Takes hold of the corner of one's own screen; null when `target` is not one. */
  grab(target: ScreenTarget, origin: THREE.Vector3, direction: THREE.Vector3): ScreenHold | null {
    if (target.owner !== 'local' || target.part !== 'resize') return null;
    const local = this.get('local', target.id)?.projectRay(origin, direction);
    return local ? { id: target.id, distance: local.distance } : null;
  }

  /** Follows the ray that holds a screen's corner. Returns where and how large it is now, or null when it is gone. */
  drag(hold: ScreenHold, origin: THREE.Vector3, direction: THREE.Vector3): Placement | null {
    const entry = this.find('local', hold.id);
    const now = this.placementOf('local', hold.id);
    if (!entry || !now) return null;
    const local = entry.screen.projectRay(origin, direction);
    return this.put(entry, local ? { ...now, size: resizedWidth(local.x, local.y, now.size / entry.screen.heightM) } : now);
  }

  /** One's own screen moved so that its middle is at `pos`, turned by `yaw`; its tilt and size stay. */
  moveTo(id: string, pos: Readonly<[number, number, number]>, yaw: number): Placement | null {
    const entry = this.find('local', id);
    const now = this.placementOf('local', id);
    return entry && now ? this.put(entry, aboveFloor({ ...now, pos: [...pos], yaw }, entry.screen.heightM)) : null;
  }

  private put(entry: Entry, placement: Placement): Placement {
    entry.placement = clampPlacement(placement);
    this.apply(entry, entry.placement);
    return entry.placement;
  }

  /** One's own screen, tilted a step; null when there is no such screen. */
  tilt(id: string, up: boolean): Placement | null {
    const entry = this.find('local', id);
    const now = this.placementOf('local', id);
    return entry && now ? this.put(entry, aboveFloor(tilted(now, up, entry.screen.heightM), entry.screen.heightM)) : null;
  }

  /** Where a screen that was let go of comes to rest: a resized one may have grown into the floor. */
  settle(id: string): Placement | null {
    const entry = this.find('local', id);
    const now = this.placementOf('local', id);
    return entry && now ? this.put(entry, aboveFloor(now, entry.screen.heightM)) : null;
  }

  /** Puts a dot on a screen; false when there is no such screen. */
  placeDot(dot: THREE.Object3D, owner: ScreenOwner, id: string, u: number, v: number): boolean {
    // A friend on an older build names no screen: it is their first.
    const screen = (this.find(owner, id) ?? (id === '' ? this.screens[owner][0] : undefined))?.screen;
    // What is not a screen here may be one of our elements the friend sees as one.
    if (!screen) return owner === 'local' && this.elements?.placeDot(dot, id, u, v) === true;
    dot.position.set((u - 0.5) * screen.widthM, (0.5 - v) * screen.heightM, 0.015);
    screen.group.updateMatrixWorld(true);
    screen.group.localToWorld(dot.position);
    return true;
  }

  update(renderer: THREE.WebGLRenderer, xrFrame: XRFrame | null, binding: XRWebGLBinding | null): void {
    for (const entry of this.all()) {
      entry.screen.update(renderer, xrFrame, binding);
      if (entry.screen.layerSizeDirty) {
        this.layersDirty = true;
        entry.screen.layerSizeDirty = false;
      }
    }
  }

  /** True while a friend's screen plays. */
  get remotePlaying(): boolean {
    return this.screens.remote.some((e) => e.screen.isSharing);
  }

  drawInScene(): () => void {
    const undo = [...this.all()].map((e) => e.screen.drawInScene());
    return () => undo.forEach((fn) => fn());
  }

  /** New quad layers for the screens that play, the farthest first: a later one covers an earlier one. */
  createLayers(binding: XRWebGLBinding, refSpace: XRReferenceSpace, refFromWorld: THREE.Matrix4, head: THREE.Vector3): XRLayer[] {
    this.clearLayers();
    this.layersDirty = false;
    const distance = (e: Entry): number => e.screen.group.position.distanceToSquared(head);
    const nearest = [...this.all()].filter((e) => e.screen.isSharing && !e.screen.isCanvas).sort((a, b) => distance(a) - distance(b));
    const layers: XRLayer[] = [];
    for (const entry of nearest.slice(0, MAX_QUAD_LAYERS).reverse()) {
      const layer = entry.screen.tryCreateXRLayer(binding, refSpace, refFromWorld);
      if (layer) layers.push(layer);
    }
    return layers;
  }

  clearLayers(): void {
    for (const entry of this.all()) entry.screen.clearXRLayer();
  }

  /** `all`: the play space moved; otherwise only screens that did. */
  syncLayers(refFromWorld: () => THREE.Matrix4, all: boolean): void {
    for (const entry of this.all()) {
      if (all || entry.screen.layoutDirty) entry.screen.syncXRLayerTransform(refFromWorld());
    }
  }

  /** What each screen shows and where its corner is, for automated tests. */
  describe(camera: THREE.Camera, rect: DOMRect): unknown[] {
    return [...this.all()].map(({ owner, id, screen }) => {
      const at = (x: number, y: number): { x: number; y: number } => {
        screen.group.updateMatrixWorld(true);
        const p = screen.group.localToWorld(new THREE.Vector3(x, y, 0)).project(camera);
        return { x: rect.left + ((p.x + 1) / 2) * rect.width, y: rect.top + ((1 - p.y) / 2) * rect.height };
      };
      return {
        owner,
        id,
        playing: screen.isCanvas || (screen.isSharing && screen.video.videoWidth > 0 && screen.video.currentTime > 0),
        frames: screen.video.getVideoPlaybackQuality?.().totalVideoFrames ?? 0,
        video: [screen.video.videoWidth, screen.video.videoHeight],
        size: [screen.widthM, screen.heightM],
        pos: screen.group.position.toArray(),
        turn: [screen.group.rotation.y, screen.group.rotation.x],
        top: at(0, screen.heightM / 2),
        corner: at(screen.widthM / 2 + 0.06, -screen.heightM / 2 - 0.02),
      };
    });
  }

  /** World positions of the first screen of each side, for automated tests. */
  positions(): Record<ScreenOwner, number[] | null> {
    return {
      local: this.screens.local[0]?.screen.group.position.toArray() ?? null,
      remote: this.screens.remote[0]?.screen.group.position.toArray() ?? null,
    };
  }

  dispose(): void {
    for (const entry of this.all()) entry.screen.dispose();
  }
}

export interface ScreenHoldCallbacks {
  placed: (id: string, placement: Placement, done: boolean) => void;
}

/** The screens being resized, by the hand or the mouse that holds each corner (`side:button`). */
export class ScreenHolds {
  private readonly holds = new Map<string, ScreenHold>();
  /** A screen was put down, so the layers are to be ordered again. */
  moved = false;

  constructor(
    private readonly room: ScreenRoom,
    private readonly callbacks: ScreenHoldCallbacks,
  ) {}

  get size(): number {
    return this.holds.size;
  }

  has(source: string): boolean {
    return this.holds.has(`${source}:left`) || this.holds.has(`${source}:right`);
  }

  /** A button went down on the corner of one of our screens. */
  press(key: string, target: ScreenTarget, origin: THREE.Vector3, direction: THREE.Vector3): void {
    const hold = this.room.grab(target, origin, direction);
    if (hold) this.holds.set(key, hold);
  }

  /** Moves what `key` holds with its ray; returns how far along the ray it is held, or null. */
  drag(key: string, origin: THREE.Vector3, direction: THREE.Vector3): number | null {
    const hold = this.holds.get(key);
    if (!hold) return null;
    const placement = this.room.drag(hold, origin, direction);
    if (placement) this.callbacks.placed(hold.id, placement, false);
    return this.room.get('local', hold.id)?.projectRay(origin, direction)?.distance ?? null;
  }

  letGo(key: string): boolean {
    const hold = this.holds.get(key);
    if (!hold) return false;
    this.holds.delete(key);
    const placement = this.room.settle(hold.id);
    if (placement) this.callbacks.placed(hold.id, placement, true);
    this.moved = true;
    return true;
  }

  releaseAll(): void {
    for (const key of [...this.holds.keys()]) this.letGo(key);
  }
}
