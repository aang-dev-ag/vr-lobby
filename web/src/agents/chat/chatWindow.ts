import * as THREE from 'three';
import type { ScenePanel } from '../../ui/scenePanel.ts';
import type { UiWindow } from '../../ui/window.ts';
import { PanelStack } from '../../scene/panelStack.ts';
import { windowMovable, type Movable } from '../../ui/movable.ts';
import { CHAT_WINDOW_KEY } from '../../protocol/controlMessages.ts';
import type { ChatWindow, ChatWindowHost } from './chatWindowImpl.ts';
import type { ChatShow, ChatWindowView, SharedWindow } from './chatWindowTypes.ts';
import { keepsAny, type KeptStore } from '../../live/keptStore.ts';
import { onRoom, roomNow } from '../../shared/roomNow.ts';
import { keptKey, readKeptKey } from '../../world/rooms/roomIds.ts';
import type { KeptChatWindow, KeptRecords, WindowPose } from '../../live/keptWindows.ts';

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

/** The key a shared window has for the other player: only the hosted agent's conversations have keys of their own there. */
export const sharedKey = (key: string): string => (CHAT_WINDOW_KEY.test(key) ? key : '');

/** Where the player is as a window opens, in the room frame. */
export interface WindowPlace {
  head: THREE.Vector3;
  forward: THREE.Vector3;
  /** It comes back after a reload of the page: it stands where it was left, wherever the player and the body are now. */
  kept?: WindowPose;
}

/** The bodies the windows hang over. */
export interface ChatBodies {
  /** The puppet of the agent `key`, as the other player is told of it; undefined while it has none in this room. */
  puppetOf(key: string): string | undefined;
  /** Writes where the lower edge of a window over that puppet may be; false while it is not drawn. */
  over(puppet: string, out: THREE.Vector3): boolean;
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
 * cannot be seen. They stay in the room they were opened in, and each room has a window of its own for a
 * conversation (docs/ROOMS.md). Each belongs to one agent: it hangs over the head of that agent's body, goes with it and turns
 * to each player, until it is carried elsewhere by its gizmo (place/), whose menu also has its share switch. There it
 * stays; closed, it is back over the head, and closed there it is gone until it is opened again.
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
  private readonly shows = new Map<string, ChatShow>();
  private readonly sharedScrolls = new Map<string, boolean>();
  private views: readonly ChatWindowView[] = [];
  private readonly host: ChatWindowHost;
  private readonly moving = new WeakMap<ChatWindow, Movable>();
  private readonly selected: (key: string) => void;
  /** What each conversation's window is kept under (`ChatWindowView.home`), also once the conversation is gone. */
  private readonly homes = new Map<string, string>();
  private records: KeptRecords<KeptChatWindow> | null = null;
  /** The windows of conversations that are kept under nothing yet, by their room and key: for this page only. */
  private readonly homeless = new Map<string, KeptChatWindow>();
  private room = roomNow();
  /** The player's, as of the last frame. */
  private readonly head = new THREE.Vector3();
  private readonly stopListening: () => void;

  /** `keptIn`: where the browser keeps how the windows stood and which were open, across a reload of the page (live/keptWindows.ts). */
  constructor(callbacks: {
    onSelect(key: string): void;
    onStop?(key: string): void;
    onResume?(key: string): void;
    onCome?(key: string): void;
    onPanel?(key: string): void;
    onRefresh?(key: string): void;
    onLink?(href: string, label: string): void;
  }, private readonly keptIn?: KeptStore, private readonly bodies?: ChatBodies) {
    this.group.name = 'agent-chats';
    this.group.visible = false;
    this.selected = (key) => callbacks.onSelect(key);
    this.stopListening = onRoom((room) => this.enter(room));
    this.host = {
      shared: (key) => this.isShared(key),
      onToggleShare: (key) => this.setShared(key, !this.isShared(key)),
      onSharedScroll: (key, on) => {
        this.sharedScrolls.set(key, on);
        this.keepAll(key);
      },
      onSelect: (key) => callbacks.onSelect(key),
      onClose: (key) => this.close(key),
      onStop: (key) => callbacks.onStop?.(key),
      onResume: (key) => callbacks.onResume?.(key),
      onCome: (key) => callbacks.onCome?.(key),
      onPanel: (key) => callbacks.onPanel?.(key),
      onRefresh: (key) => callbacks.onRefresh?.(key),
      onScroll: () => undefined,
      onResize: (key) => this.keepAll(key),
      ...(callbacks.onLink ? { onLink: (href, label) => callbacks.onLink?.(href, label) } : {}),
    };
  }

  /** The players went to another room: the windows of the one they left stay there, and those of this one are back. */
  private enter(room: string): void {
    for (const key of [...this.windows.map((w) => w.key), ...this.asked.keys()]) this.remove(key, true);
    this.room = room;
    this.restore();
  }

  /** What is kept of the windows; null until what reads it has come, with what draws them. */
  private get places(): KeptRecords<KeptChatWindow> | null {
    if (!this.records && this.keptIn && impl) this.records = impl.keptChatWindows(this.keptIn);
    return this.records;
  }

  /** Agents that are deleted for good: what is kept of their windows goes with them, as their bodies' places do. */
  forget(homes: ReadonlySet<string>): void {
    if (!this.keptIn || !keepsAny(this.keptIn)) return;
    loadChatWindows().then(() => {
      for (const [id] of this.places?.entries() ?? []) if (homes.has(id.slice(id.indexOf('|') + 1))) this.places?.delete(id);
    }, () => undefined);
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
    this.asked.set(key, { head: place.head.clone(), forward: place.forward.clone() });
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
      const before = this.keptOf(key);
      const made = new impl.ChatWindow(view, this.host, {
        size: before?.size ?? this.sizes.get(key),
        show: this.shows.get(key) ?? before?.show,
        sharedScroll: this.sharedScrolls.get(key) ?? before?.sharedScroll,
      });
      const { window } = made;
      if (place.kept) {
        window.setPose(place.kept.pos, place.kept.yaw);
        if (before?.private) this.privateKeys.add(key);
      } else window.openIn(place.head, place.forward, PLACES[this.windows.length % PLACES.length]!, { distance: DISTANCE_M, below: BELOW_EYES_M, lowest: Infinity });
      if (!place.kept || !before?.moved) this.hang(made, place.head);
      this.group.add(window.group);
      this.windows.push(made);
      this.keep(made, true);
    }
    this.asked.clear();
    this.group.visible = this.windows.length > 0;
  }

  /** Over the head of its agent's body, with which it goes from now on; one without a body stays where it is until there is one. */
  private hang(w: ChatWindow, head: THREE.Vector3): void {
    const { bodies } = this;
    if (!bodies) return;
    w.window.follow((out) => {
      const puppet = bodies.puppetOf(w.key);
      return puppet !== undefined && bodies.over(puppet, out);
    }, head, 'tilt');
  }

  /** The player closes the window of `key`: one they had put elsewhere goes back over its agent's head, where that has a body. */
  close(key: string): void {
    const w = this.windows.find((o) => o.key === key);
    if (!w || w.window.follows || this.bodies?.puppetOf(key) === undefined) return this.putAway(key);
    this.stack.clearAim();
    this.stack.release();
    this.hang(w, this.head);
    this.keep(w, true);
  }

  /** The player puts the window of `key` away: it stays closed, also after a reload of the page. */
  putAway(key: string): void {
    this.remove(key, false);
  }

  /** The body of `key` is taken out of the room: a window over its head goes with it. */
  bodyGone(key: string): void {
    if (this.windows.some((w) => w.key === key && w.window.follows)) this.putAway(key);
  }

  /** Takes the window of `key` out of the room. `open`: it is to be there again when its conversation is, as its conversation went and not the player's wish. */
  private remove(key: string, open: boolean): void {
    this.asked.delete(key);
    const at = this.windows.findIndex((w) => w.key === key);
    if (at >= 0) {
      // The pointer may be on it: the stack is left empty-handed.
      this.stack.clearAim();
      this.stack.release();
      const w = this.windows.splice(at, 1)[0]!;
      this.keep(w, open);
      this.drop(w);
    }
    this.group.visible = this.visible;
  }

  private keptOf(key: string): KeptChatWindow | undefined {
    const home = this.homes.get(key);
    return (home === undefined ? undefined : this.places?.get(keptKey(this.room, home))) ?? this.homeless.get(keptKey(this.room, key));
  }

  /** Writes down where a window stands and how it is, for the page that follows this one. */
  private keep(w: ChatWindow, open: boolean): void {
    const home = this.homes.get(w.key);
    const record: KeptChatWindow = {
      ...w.pose(),
      open,
      ...(this.bodies && !w.window.follows ? { moved: true } : {}),
      size: w.size,
      show: { v: 2, ...w.show },
      ...(this.privateKeys.has(w.key) ? { private: true } : {}),
      ...(w.window.sharedScroll ? { sharedScroll: true } : {}),
    };
    if (home === undefined) return void this.homeless.set(keptKey(this.room, w.key), record);
    this.homeless.delete(keptKey(this.room, w.key));
    this.places?.set(keptKey(this.room, home), record);
  }

  /** Writes down the open windows as they are now, or the one of `key`: after what changes them without closing or moving one. */
  private keepAll(key?: string): void {
    for (const w of this.windows) if (key === undefined || w.key === key) this.keep(w, true);
  }

  hide(): void {
    for (const key of [...this.windows.map((w) => w.key), ...this.asked.keys()]) this.putAway(key);
  }

  set(views: readonly ChatWindowView[]): void {
    this.views = views;
    // Fetched ahead, so that the first window opens as it is asked for.
    if (views.length > 0 && !impl && mayRetry()) loadChatWindows().catch(() => undefined);
    for (const view of views) if (view.home !== undefined) this.homes.set(view.key, view.home);
    for (const key of [...this.asked.keys()]) if (!views.some((v) => v.key === key)) this.remove(key, true);
    for (const w of [...this.windows]) {
      const view = views.find((v) => v.key === w.key);
      // Its conversation is gone, as when the bridge is: the window is back where it stood when the conversation is.
      if (!view) this.remove(w.key, true);
      else w.set(view);
    }
    for (const key of [...this.homes.keys()]) if (!views.some((v) => v.key === key)) this.homes.delete(key);
    // Its key may be another conversation's the next time.
    for (const id of [...this.homeless.keys()]) if (!views.some((v) => readKeptKey(id).id === v.key)) this.homeless.delete(id);
    this.restore();
  }

  /** Opens the windows that were open when the page was last left, or when their conversation went, where they stood. */
  private restore(): void {
    if (!this.keptIn) return;
    if (!impl) {
      // Once what draws them is there; a fetch that failed is not asked for again with every look.
      if (mayRetry()) loadChatWindows().then(() => this.restore(), () => undefined);
      return;
    }
    for (const { key } of this.views) {
      const kept = this.keptOf(key);
      if (!kept?.open || this.isOpen(key)) continue;
      this.asked.set(key, { head: this.head, forward: this.head, kept: { pos: kept.pos, yaw: kept.yaw } });
    }
    if (this.asked.size === 0) return;
    this.group.visible = true;
    this.make();
  }

  isShared(key: string): boolean {
    if (this.privateKeys.has(key)) return false;
    // The other player has one window for all that has no key of its own there: the one that was opened last.
    const there = this.windows.filter((w) => sharedKey(w.key) === sharedKey(key) && !this.privateKeys.has(w.key)).at(-1);
    return !there || there.key === key || !this.isOpen(key);
  }

  setShared(key: string, on: boolean): void {
    if (!on) this.privateKeys.add(key);
    else {
      this.privateKeys.delete(key);
      for (const { key: other } of this.windows) if (other !== key && sharedKey(other) === sharedKey(key)) this.privateKeys.add(other);
    }
    for (const w of this.windows) if (w.key === key || sharedKey(w.key) === sharedKey(key)) w.refresh();
    this.keepAll();
  }

  /** What of the conversation the window of `key` shows, or will when it opens (all on by default). */
  showOf(key: string): ChatShow {
    return this.windows.find((w) => w.key === key)?.show ?? this.shows.get(key) ?? { chat: true, thoughts: true, log: true };
  }

  setShow(key: string, which: keyof ChatShow, on: boolean): void {
    const open = this.windows.find((w) => w.key === key);
    if (open) {
      open.setShow(which, on);
      this.keep(open, true);
    } else this.shows.set(key, { ...this.showOf(key), [which]: on });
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
      options: () => [
        w.window.follows || this.bodies?.puppetOf(key) === undefined
          ? { kind: 'button', id: 'close', label: 'Close', style: 'danger', press: () => this.close(key) }
          : { kind: 'button', id: 'close', label: 'Back over its head', closes: true, press: () => this.close(key) },
      ],
      // Taking it says "this one" as well as pressing it does.
      moved: () => {
        this.selected(key);
        this.keep(w, true);
      },
    });
  }

  private drop(w: ChatWindow): void {
    this.sizes.set(w.key, w.size);
    this.shows.set(w.key, { ...w.show });
    this.sharedScrolls.set(w.key, w.window.sharedScroll);
    w.dispose();
  }

  /** Where the window of a conversation stands, if it shows. */
  poseOf(key: string): { pos: [number, number, number]; yaw: number } | null {
    return this.windows.find((w) => w.key === key)?.pose() ?? null;
  }

  /** The other player scrolled their view of a window with shared scroll enabled: this one goes along. */
  applyScroll(key: string, up: number): void {
    const found = this.windows.find((w) => this.isShared(w.key) && sharedKey(w.key) === key);
    if (found?.window.sharedScroll) found.setScroll(up);
  }

  /** The windows the other player is to see now: those that are shared and show here. */
  sharedNow(): SharedWindow[] {
    return this.windows
      .filter((w) => this.isShared(w.key))
      .map((w) => ({
        key: sharedKey(w.key),
        title: w.title,
        status: w.status,
        sharedScroll: w.window.sharedScroll,
        chat: w.chat,
        trace: w.trace,
        size: w.size,
        up: w.scrollUp,
        topId: w.topId,
        ...(w.window.follows ? this.overOf(w.key) : {}),
        ...w.pose(),
      }));
  }

  private overOf(key: string): { over?: string } {
    const over = this.bodies?.puppetOf(key);
    return over === undefined ? {} : { over };
  }

  /** Those that hang over a head now. */
  *hanging(): Iterable<UiWindow> {
    for (const { window } of this.windows) if (window.follows) yield window;
  }

  /** Call once a frame, with the player's eyes in the room frame. */
  update(head: THREE.Vector3): void {
    this.head.copy(head);
    for (const w of this.windows) w.window.update(head);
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
    this.stopListening();
    this.asked.clear();
    for (const w of this.windows.splice(0)) w.dispose();
    this.group.removeFromParent();
  }
}
