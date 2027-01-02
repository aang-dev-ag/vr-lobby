/** The windows another player shares with this one. Fetched when they first share one (sharedChats.ts). */
import * as THREE from 'three';
import type { ControlMessage, ControlOf } from '../../protocol/controlMessages.ts';
import { PanelStack } from '../../scene/panelStack.ts';
import type { ScenePanel } from '../../ui/scenePanel.ts';
import type { UiWindow } from '../../ui/window.ts';
import { AgentTraces } from '../agentTrace.ts';
import { ChatWindow, type ChatWindowHost } from './chatWindowImpl.ts';
import { mergeLines, type ChatWindowView } from './chatWindowTypes.ts';

/** About as many as a player opens around themself. */
const MAX_THEIRS = 9;

/** A window another player shares, as they last told of it. */
interface Theirs {
  view: ChatWindowView;
  pos: [number, number, number];
  yaw: number;
  /** Their puppet whose head it hangs over. */
  over: string | undefined;
}

/**
 * The windows the other player shares, as they stand in the room: read and scrolled here, but theirs. They show
 * whether or not the player's own windows do.
 */
export class FriendChatWindows implements ScenePanel {
  readonly group = new THREE.Group();
  private readonly told = new Map<string, Theirs>();
  private readonly windows = new Map<string, ChatWindow>();
  private readonly traces = new AgentTraces();
  private readonly stack = new PanelStack(() => [...this.windows.values()].map((w) => w.window));
  /** Scrolled here while shared scroll is on, and not yet told to their owner. */
  private readonly scrolled = new Map<string, number>();
  /** Independent scroll reached near the oldest cached message id. */
  private readonly olderWanted = new Map<string, number>();
  private readonly olderAsked = new Map<string, number>();
  private toldAt = -Infinity;
  private olderAt = -Infinity;
  private readonly host: ChatWindowHost;

  private readonly head = new THREE.Vector3();

  /** `over`: writes where the lower edge of a window over that puppet of theirs may be; false while it is not drawn. */
  constructor(private readonly callbacks: { onLink?(href: string, label: string): void; over?(puppet: string, out: THREE.Vector3): boolean } = {}) {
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
      onScroll: (key, up) => {
        if (this.told.get(key)?.view.sharedScroll) this.scrolled.set(key, up);
      },
      onNeedOlder: (key) => this.noteOlder(key),
      ...(callbacks.onLink ? { onLink: (href, label) => callbacks.onLink?.(href, label) } : {}),
    };
  }

  private noteOlder(key: string): void {
    const w = this.windows.get(key);
    const oldest = w?.oldestLineId ?? null;
    const top = w?.topId ?? null;
    if (!w || oldest === null || top === null || top - oldest > 20 || this.olderAsked.get(key) === oldest) return;
    this.olderWanted.set(key, oldest);
  }

  get count(): number {
    return this.told.size;
  }

  /** A `chat_window` message of the other player, already checked. `owner`: their name. */
  apply(message: Extract<ControlMessage, { type: 'chat_window' }>, owner: string): void {
    const { key } = message;
    if (!message.open || !message.pos || message.yaw === undefined) {
      this.told.delete(key);
      this.olderWanted.delete(key);
      this.olderAsked.delete(key);
      this.traces.apply(key, [], true);
      this.windows.get(key)?.dispose();
      this.windows.delete(key);
      return;
    }
    const before = this.told.get(key)?.view;
    if (!before && this.told.size >= MAX_THEIRS) return;
    const size = message.size ?? before?.size;
    const sharedScroll =
      message.shared_scroll !== undefined
        ? message.shared_scroll
        : before?.sharedScroll !== undefined
          ? before.sharedScroll
          : message.up !== undefined;
    const up = sharedScroll ? (message.up ?? before?.up) : undefined;
    const mark = message.status ?? before?.mark ?? '';
    const view: ChatWindowView = {
      key,
      title: message.title ?? '',
      mark,
      selected: false,
      chat: before?.chat ?? [],
      trace: this.traces.get(key),
      owner,
      sharedScroll,
      lines: message.lines ? mergeLines(before?.lines ?? [], message.lines, message.older === true) : before?.lines ?? [],
      ...(size !== undefined ? { size } : {}),
      ...(up !== undefined ? { up } : {}),
    };
    this.told.set(key, { view, pos: message.pos, yaw: message.yaw, over: message.over });
    this.make(key);
  }

  /** A `chat_trace` message of the other player: updates thoughts, tool calls, notes and errors. */
  applyTrace(message: ControlOf<'chat_trace'>): void {
    const { key } = message;
    this.traces.apply(key, message.pieces.map((p) => (p.append ? { ...p, append: true as const } : { seq: p.seq, at_ms: p.at_ms, kind: p.kind, text: p.text })), message.reset === true);
    const theirs = this.told.get(key);
    if (!theirs) return;
    theirs.view = { ...theirs.view, trace: this.traces.get(key) };
    this.windows.get(key)?.set(theirs.view);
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
    const { over } = theirs;
    if (over === undefined || !this.callbacks.over) return w.window.setPose(theirs.pos, theirs.yaw);
    // Where that puppet is not drawn here yet, it is where they say.
    if (!w.window.follows) w.window.setPose(theirs.pos, theirs.yaw);
    w.window.follow((out) => this.callbacks.over?.(this.told.get(key)?.over ?? over, out) === true, this.head, 'tilt');
  }

  /** What the reader scrolled since this was last asked, for the windows' owner: at most 10 times a second. */
  takeScrolls(nowMs: number): Array<{ key: string; up: number }> {
    if (this.scrolled.size === 0 || nowMs - this.toldAt < 100) return [];
    this.toldAt = nowMs;
    const out = [...this.scrolled].map(([key, up]) => ({ key, up: Math.round(up * 100) / 100 }));
    this.scrolled.clear();
    return out;
  }

  /** Requests for older lines from independent scrolling (at most twice a second). */
  takeOlder(nowMs: number): Array<{ key: string; before: number }> {
    if (this.olderWanted.size === 0 || nowMs - this.olderAt < 500) return [];
    this.olderAt = nowMs;
    const out = [...this.olderWanted].map(([key, before]) => {
      this.olderAsked.set(key, before);
      return { key, before };
    });
    this.olderWanted.clear();
    return out;
  }

  /** The other player has gone. */
  clear(): void {
    this.scrolled.clear();
    this.olderWanted.clear();
    this.olderAsked.clear();
    this.traces.clear();
    this.told.clear();
    for (const w of this.windows.values()) w.dispose();
    this.windows.clear();
    this.stack.clearAim();
    this.stack.release();
  }

  /** Those that hang over a head now. */
  *hanging(): Iterable<UiWindow> {
    for (const { window } of this.windows.values()) if (window.follows) yield window;
  }

  /** Call once a frame, with the reader's eyes in the room frame. */
  update(head: THREE.Vector3): void {
    this.head.copy(head);
    for (const w of this.windows.values()) w.window.update(head);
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
