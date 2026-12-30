import * as THREE from 'three';
import type { ScenePanel } from '../ui/scenePanel.ts';
import { PanelStack } from '../scene/panelStack.ts';
import { windowMovable, type Movable } from '../ui/movable.ts';
import { CHAT_WINDOW_KEY, type ControlMessage } from '../protocol/packets.ts';
import { mergeLines, type SharedWindow } from './chatShare.ts';
import type { ChatWindow, ChatWindowHost } from './chatWindowImpl.ts';
import type { ChatWindowView } from './chatWindowTypes.ts';

export type { ChatWindowView };

/**
 * The conversations' windows: which are open, shared and where. A window itself is made of the common components
 * (chatWindowImpl.ts), which the page fetches when there is a first conversation to show, as it does the rest of
 * the room's windows (roomUi.ts).
 */

const DISTANCE_M = 1.3;
/** The middle of a window, below the eyes. */
const BELOW_EYES_M = 0.12;
/** Where the windows of no body open, as turns from straight ahead (radians, positive to the player's right), in the order they come. */
const PLACES = [0, 0.72, -0.72, 1.44, -1.44, 2.16, -2.16, 2.88, -2.88];
/** After a failed fetch, it is not tried again on its own sooner than this. */
const RETRY_MS = 30_000;
/** `update` of a window wants the head only for one that follows a thing, which none of these does. */
const NO_HEAD = new THREE.Vector3();

/** The key a shared window has for the other player: only the hosted agent's conversations have keys of their own there. */
export const sharedKey = (key: string): string => (CHAT_WINDOW_KEY.test(key) ? key : '');

/** Where the player is as a window opens, and where the body it belongs to is. All in the room frame. */
export interface WindowPlace {
  head: THREE.Vector3;
  forward: THREE.Vector3;
  /** The body's eyes; without one the window opens around the player. */
  anchor?: THREE.Vector3 | null | undefined;
}

let impl: typeof import('./chatWindowImpl.ts') | null = null;
let loading: Promise<void> | null = null;
let failedAt = -Infinity;

/** Fetches what draws a window. */
export function loadChatWindows(): Promise<void> {
  loading ??= import('./chatWindowImpl.ts').then(
    (module) => {
      impl = module;
    },
    (err: unknown) => {
      loading = null; // The next call tries again.
      failedAt = performance.now();
      console.warn('[vr-lobby] the conversation windows are not available:', err);
      throw err;
    },
  );
  return loading;
}

const mayRetry = (): boolean => !loading && performance.now() - failedAt > RETRY_MS;

/**
 * The conversations with the player's agents as windows in the room, for VR, where the page around the canvas
 * cannot be seen. Each belongs to one agent: it opens beside that agent's body, stays where it is in the room when
 * the body moves, and can be carried elsewhere by its gizmo (place/), whose menu also has its share switch.
 */
export class ChatWindows implements ScenePanel {
  readonly group = new THREE.Group();
  private readonly windows: ChatWindow[] = [];
  private readonly stack = new PanelStack(() => this.windows.map((w) => w.window));
  /** Opened before what draws them was there: where each is to stand. */
  private readonly asked = new Map<string, WindowPlace>();
  /** Those the player keeps to themselves. The other player sees all others. */
  private readonly privateKeys = new Set<string>();
  /** As large as the player made each, and what they had it show; a window that comes back has both again. */
  private readonly sizes = new Map<string, [number, number]>();
  private readonly shows = new Map<string, { thoughts: boolean; log: boolean }>();
  private views: readonly ChatWindowView[] = [];
  private readonly host: ChatWindowHost;
  private readonly moving = new WeakMap<ChatWindow, Movable>();
  private readonly selected: (key: string) => void;

  constructor(callbacks: {
    onSelect(key: string): void;
    onStop?(key: string): void;
    onResume?(key: string): void;
    onDesktop?(key: string): void;
    onCome?(key: string): void;
    onPanel?(key: string): void;
    onLink?(href: string, label: string): void;
  }) {
    this.group.name = 'agent-chats';
    this.group.visible = false;
    this.selected = (key) => callbacks.onSelect(key);
    this.host = {
      shared: (key) => this.isShared(key),
      onSelect: (key) => callbacks.onSelect(key),
      onClose: (key) => this.close(key),
      onStop: (key) => callbacks.onStop?.(key),
      onResume: (key) => callbacks.onResume?.(key),
      onDesktop: (key) => callbacks.onDesktop?.(key),
      onCome: (key) => callbacks.onCome?.(key),
      onPanel: (key) => callbacks.onPanel?.(key),
      onScroll: () => undefined,
      ...(callbacks.onLink ? { onLink: (href, label) => callbacks.onLink?.(href, label) } : {}),
    };
  }

  get visible(): boolean {
    return this.windows.length + this.asked.size > 0;
  }

  isOpen(key: string): boolean {
    return this.asked.has(key) || this.windows.some((w) => w.key === key);
  }

  /** Opens the window of `key`, if there is such a conversation. An open one is left where it stands. */
  open(key: string, place: WindowPlace): boolean {
    if (!this.views.some((v) => v.key === key)) return false;
    if (this.isOpen(key)) return true;
    this.asked.set(key, { head: place.head.clone(), forward: place.forward.clone(), anchor: place.anchor?.clone() });
    this.group.visible = true;
    this.make();
    return true;
  }

  /** Makes the windows that were asked for, now or once what draws them has arrived. */
  private make(): void {
    if (this.asked.size === 0) return;
    if (!impl) {
      loadChatWindows().then(
        () => this.make(),
        // They did not open: a press asks again.
        () => {
          this.asked.clear();
          this.group.visible = this.windows.length > 0;
        },
      );
      return;
    }
    for (const [key, place] of this.asked) {
      const view = this.views.find((v) => v.key === key);
      if (!view) continue;
      const made = new impl.ChatWindow(view, this.host, { size: this.sizes.get(key), show: this.shows.get(key) });
      const { window } = made;
      if (place.anchor) window.beside(place.anchor, place.head, this.windows.map((w) => w.window.group.position));
      else window.openIn(place.head, place.forward, PLACES[this.windows.length % PLACES.length]!, { distance: DISTANCE_M, below: BELOW_EYES_M, lowest: Infinity });
      this.group.add(window.group);
      this.windows.push(made);
    }
    this.asked.clear();
    this.group.visible = this.windows.length > 0;
  }

  close(key: string): void {
    this.asked.delete(key);
    const at = this.windows.findIndex((w) => w.key === key);
    if (at >= 0) {
      // The pointer may be on it: the stack is left empty-handed.
      this.stack.clearAim();
      this.stack.release();
      this.drop(this.windows.splice(at, 1)[0]!);
    }
    this.group.visible = this.visible;
  }

  hide(): void {
    for (const key of [...this.windows.map((w) => w.key), ...this.asked.keys()]) this.close(key);
  }

  set(views: readonly ChatWindowView[]): void {
    this.views = views;
    // Fetched ahead, so that the first window opens as it is asked for.
    if (views.length > 0 && !impl && mayRetry()) loadChatWindows().catch(() => undefined);
    for (const key of [...this.asked.keys()]) if (!views.some((v) => v.key === key)) this.close(key);
    for (const w of [...this.windows]) {
      const view = views.find((v) => v.key === w.key);
      if (!view) this.close(w.key);
      else w.set(view);
    }
  }

  isShared(key: string): boolean {
    if (this.privateKeys.has(key)) return false;
    // The other player has one window for all that has no key of its own there: the one that was opened last.
    const there = this.windows.filter((w) => sharedKey(w.key) === sharedKey(key) && !this.privateKeys.has(w.key)).at(-1);
    return !there || there.key === key || !this.isOpen(key);
  }

  setShared(key: string, on: boolean): void {
    if (!on) {
      this.privateKeys.add(key);
      return;
    }
    this.privateKeys.delete(key);
    for (const { key: other } of this.windows) if (other !== key && sharedKey(other) === sharedKey(key)) this.privateKeys.add(other);
  }

  /** What of the agent's own business the window of `key` shows, or will when it opens. */
  showOf(key: string): { thoughts: boolean; log: boolean } {
    return this.windows.find((w) => w.key === key)?.show ?? this.shows.get(key) ?? { thoughts: false, log: false };
  }

  setShow(key: string, which: 'thoughts' | 'log', on: boolean): void {
    const open = this.windows.find((w) => w.key === key);
    if (open) open.setShow(which, on);
    else this.shows.set(key, { ...this.showOf(key), [which]: on });
  }

  /** What the player moves them by. */
  movables(): Movable[] {
    return this.windows.map((w) => {
      let movable = this.moving.get(w);
      if (!movable) this.moving.set(w, (movable = this.movableOf(w)));
      return movable;
    });
  }

  private movableOf(w: ChatWindow): Movable {
    const { key } = w;
    return windowMovable(w.window, {
      key: `chat:${key}`,
      title: () => w.title,
      sharing: { shared: () => this.isShared(key), set: (on) => this.setShared(key, on) },
      options: () => [{ kind: 'button', id: 'close', label: 'Close', style: 'danger', press: () => this.close(key) }],
      // Taking it says "this one" as well as pressing it does.
      moved: () => this.selected(key),
    });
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
    this.windows.find((w) => this.isShared(w.key) && sharedKey(w.key) === key)?.setScroll(up);
  }

  /** The windows the other player is to see now: those that are shared and show here. A window that is put away is not seen by anyone. */
  sharedNow(): SharedWindow[] {
    return this.windows.filter((w) => this.isShared(w.key)).map((w) => ({ key: sharedKey(w.key), title: w.title, chat: w.chat, size: w.size, up: w.scrollUp, topId: w.topId, ...w.pose() }));
  }

  /**
   * Whether the player has the window of this conversation before their eyes: it shows, and stands within `withinRad`
   * of where they look. `head` and `forward` in the room frame.
   */
  looksAt(key: string, head: THREE.Vector3, forward: THREE.Vector3, withinRad = 0.6): boolean {
    const w = this.windows.find((x) => x.key === key);
    if (!w) return false;
    const to = w.window.group.position.clone().sub(head);
    const len = to.length() * forward.length();
    return len > 0 && Math.acos(Math.min(1, Math.max(-1, to.dot(forward) / len))) <= withinRad;
  }

  /** Call once a frame. */
  update(): void {
    for (const w of this.windows) w.window.update(NO_HEAD);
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
    this.asked.clear();
    for (const w of this.windows.splice(0)) w.dispose();
    this.group.removeFromParent();
  }
}

/** A window another player shares, as they last told of it. */
interface Theirs {
  view: ChatWindowView;
  pos: [number, number, number];
  yaw: number;
}

/**
 * The windows the other player shares, as they stand in the room: read and scrolled here, but theirs. They show
 * whether or not the player's own windows do.
 */
export class FriendChatWindows implements ScenePanel {
  readonly group = new THREE.Group();
  private readonly told = new Map<string, Theirs>();
  private readonly windows = new Map<string, ChatWindow>();
  private readonly stack = new PanelStack(() => [...this.windows.values()].map((w) => w.window));
  /** Scrolled here, and not yet told to their owner. */
  private readonly scrolled = new Map<string, number>();
  private toldAt = -Infinity;
  private readonly host: ChatWindowHost;

  constructor(callbacks: { onLink?(href: string, label: string): void } = {}) {
    this.group.name = 'friend-chats';
    const none = (): void => undefined;
    this.host = {
      shared: () => false,
      onSelect: none,
      onClose: none,
      onStop: none,
      onResume: none,
      onDesktop: none,
      onCome: none,
      onPanel: none,
      onScroll: (key, up) => this.scrolled.set(key, up),
      ...(callbacks.onLink ? { onLink: (href, label) => callbacks.onLink?.(href, label) } : {}),
    };
  }

  get count(): number {
    return this.told.size;
  }

  /** A `chat_window` message of the other player, already checked. `owner`: their name. */
  apply(message: Extract<ControlMessage, { type: 'chat_window' }>, owner: string): void {
    const { key } = message;
    if (!message.open || !message.pos || message.yaw === undefined) {
      this.told.delete(key);
      this.windows.get(key)?.dispose();
      this.windows.delete(key);
      return;
    }
    const before = this.told.get(key)?.view;
    if (!before && this.told.size >= PLACES.length) return; // No more than the player themself can open.
    const size = message.size ?? before?.size;
    const up = message.up ?? before?.up;
    const view: ChatWindowView = {
      key, title: message.title ?? '', mark: '', selected: false, chat: before?.chat ?? [], owner,
      lines: message.lines ? mergeLines(before?.lines ?? [], message.lines, message.older === true) : before?.lines ?? [],
      ...(size !== undefined ? { size } : {}),
      ...(up !== undefined ? { up } : {}),
    };
    this.told.set(key, { view, pos: message.pos, yaw: message.yaw });
    this.make(key);
  }

  /** Makes or changes the window of `key`, now or once what draws it has arrived. */
  private make(key: string): void {
    const theirs = this.told.get(key);
    if (!theirs) return;
    if (!impl) {
      loadChatWindows().then(() => this.make(key), () => undefined);
      return;
    }
    let w = this.windows.get(key);
    if (w) w.set(theirs.view);
    else {
      w = new impl.ChatWindow(theirs.view, this.host);
      this.windows.set(key, w);
      this.group.add(w.window.group);
    }
    w.window.setPose(theirs.pos, theirs.yaw);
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
    this.told.clear();
    for (const w of this.windows.values()) w.dispose();
    this.windows.clear();
    this.stack.clearAim();
    this.stack.release();
  }

  /** Call once a frame. */
  update(): void {
    // One that could not be fetched: they may not tell of it again for long.
    if (this.told.size > this.windows.size && !impl && mayRetry()) for (const key of this.told.keys()) this.make(key);
    for (const w of this.windows.values()) w.window.update(NO_HEAD);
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
