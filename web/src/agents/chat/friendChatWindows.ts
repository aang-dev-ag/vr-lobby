/** The windows another player shares with this one. Fetched when they first share one (sharedChats.ts). */
import * as THREE from 'three';
import type { ControlMessage } from '../../protocol/controlMessages.ts';
import { PanelStack } from '../../scene/panelStack.ts';
import type { ScenePanel } from '../../ui/scenePanel.ts';
import { mergeLines } from './chatShare.ts';
import { ChatWindow, type ChatWindowHost } from './chatWindowImpl.ts';
import type { ChatWindowView } from './chatWindowTypes.ts';

/** About as many as a player opens around themself. */
const MAX_THEIRS = 9;
/** `update` of a window wants the head only for one that follows a thing, which none of these does. */
const NO_HEAD = new THREE.Vector3();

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
    if (!before && this.told.size >= MAX_THEIRS) return;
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

  /** Makes or changes the window of `key`. */
  private make(key: string): void {
    const theirs = this.told.get(key);
    if (!theirs) return;
    let w = this.windows.get(key);
    if (w) w.set(theirs.view);
    else {
      w = new ChatWindow(theirs.view, this.host);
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
