import * as THREE from 'three';
import { Tag } from './tag.ts';

/**
 * Short messages about things in the room: each stands above the thing it is from, and only a player who is
 * near sees it. Nothing here follows the head (ui/notices.ts is for what is meant for the player alone).
 * Each page judges for its own player, so two players may not see the same.
 */

export interface MessageSource {
  /** The things the message is about: ids of entities. Near any of them is near enough. */
  things: readonly string[];
  /** Holding or having pressed one of these counts as near, too. Default: `things`. */
  mine?: readonly string[];
}

/** Seen from this near, on the floor plan, and until the player is this far again. */
export const NEAR_M = 2.5;
export const FAR_M = 3;
/** How long a message lasts, seen or not. */
export const MESSAGE_MS = 8000;
/** How long after it was last held or pressed a thing still counts as the player's. */
const ENGAGED_MS = 8000;
/** A tag each, and so a draw call each. */
const MAX_MESSAGES = 4;
const STYLE = { size: 0.034, wrapEm: 22, maxLines: 6 } as const;
/** From the middle of a thing to the lower edge of its message, and between two messages. */
const ABOVE_M = 0.2;
const GAP_M = 0.02;

export interface NearRoom {
  /** Where a thing is; null when there is no such thing. */
  at(id: string): readonly number[] | null;
  /** This player holds it. */
  holds(id: string): boolean;
}

interface Message {
  text: string;
  source: MessageSource;
  /** Where its things were when it was said: a thing may be gone a moment later. */
  places: ReadonlyArray<readonly number[]>;
  untilMs: number;
  tag: Tag | null;
  onSeen: (() => void) | undefined;
}

const flat = (a: readonly number[], head: THREE.Vector3): number => Math.hypot(a[0] - head.x, a[2] - head.z);

export class NearMessages {
  readonly group = new THREE.Group();
  private messages: Message[] = [];
  private readonly engaged = new Map<string, number>();

  constructor(private readonly room: NearRoom) {
    this.group.name = 'near-messages';
    this.group.userData.passing = true;
  }

  /** What of it shows now. */
  get shown(): string[] {
    return this.messages.filter((m) => m.tag).map((m) => m.text);
  }

  /** The player pressed something of this thing's, such as a button of the window on it. */
  touched(id: string, nowMs: number): void {
    this.engaged.set(id, nowMs);
  }

  /** `onSeen`: called once, the first time the player is near enough to see it. */
  post(text: string, source: MessageSource, nowMs: number, onSeen?: () => void): void {
    const places = source.things.map((id) => this.room.at(id)).filter((at) => at !== null).map((at) => [...at]);
    const same = this.messages.find((m) => m.text === text);
    if (same) {
      same.untilMs = nowMs + MESSAGE_MS;
      same.source = source;
      same.places = places;
      return;
    }
    this.messages.push({ text, source, places, untilMs: nowMs + MESSAGE_MS, tag: null, onSeen });
    while (this.messages.length > MAX_MESSAGES) this.hide(this.messages.shift()!);
  }

  /** Once a frame. */
  update(nowMs: number, head: THREE.Vector3): void {
    this.messages = this.messages.filter((m) => {
      if (nowMs < m.untilMs) return true;
      this.hide(m);
      return false;
    });
    const stacked = new Map<string, number>();
    for (const message of this.messages) {
      let nearest: readonly number[] | null = null;
      for (const at of message.places) if (!nearest || flat(at, head) < flat(nearest, head)) nearest = at;
      const near = nearest !== null && (flat(nearest, head) <= (message.tag ? FAR_M : NEAR_M) || this.isEngaged(message.source, nowMs));
      if (!near) {
        this.hide(message);
        continue;
      }
      if (!message.tag) {
        const tag = new Tag(STYLE);
        tag.show({ text: message.text });
        this.group.add(tag.mesh);
        message.tag = tag;
        message.onSeen?.();
        message.onSeen = undefined;
      }
      const key = nearest!.join();
      const bottom = stacked.get(key) ?? nearest![1] + ABOVE_M;
      message.tag.mesh.position.set(nearest![0], bottom + message.tag.height / 2, nearest![2]);
      message.tag.face(head);
      stacked.set(key, bottom + message.tag.height + GAP_M);
    }
  }

  dispose(): void {
    for (const message of this.messages) this.hide(message);
    this.messages = [];
    this.group.removeFromParent();
  }

  private isEngaged(source: MessageSource, nowMs: number): boolean {
    let engaged = false;
    for (const id of source.mine ?? source.things) {
      if (this.room.holds(id)) this.engaged.set(id, nowMs);
      if (nowMs - (this.engaged.get(id) ?? -Infinity) < ENGAGED_MS) engaged = true;
    }
    return engaged;
  }

  private hide(message: Message): void {
    if (!message.tag) return;
    message.tag.mesh.removeFromParent();
    message.tag.dispose();
    message.tag = null;
  }
}
