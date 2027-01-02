/** What the door (door.ts) and what is behind it (panels.ts) share. */
import type * as THREE from 'three';

/** One conversation, as the op `talk_show` tells it. */
export interface TalkView {
  id: string;
  between: readonly [string, string];
  /** The conversations of the page's own personas that take part. */
  convos: readonly string[];
  started_ms: number;
  lines: ReadonlyArray<{ from: string; text: string }>;
  ended?: true;
  /** Who is to speak next; null once it is over. */
  turn: string | null;
}

/** A conversation an agent took part in, for the menu of its gizmo. */
export interface TalkChoice {
  id: string;
  label: string;
  open: boolean;
  toggle(): void;
}

export interface TalkStage {
  scene: THREE.Scene;
  getListenerPose(): { pos: THREE.Vector3; forward: THREE.Vector3 };
}
