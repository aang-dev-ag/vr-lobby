/** What the door (door.ts) and what is behind it (panels.ts) share. */
import type * as THREE from 'three';
import type { UiWindow } from '../../ui/window.ts';

/** One conversation, as the op `talk_show` tells it. */
export interface TalkView {
  id: string;
  between: readonly string[];
  /** The conversations of the page's own personas that take part. */
  convos: readonly string[];
  started_ms: number;
  lines: ReadonlyArray<{ from: string; text: string }>;
  ended?: true;
  /** Who is in it now, as the page finds their bodies (world/puppets/who.ts); not told of one from before the page was loaded. */
  here?: ReadonlyArray<{ convo?: string; friend?: string }>;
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
  /** The panel hangs over this one now: writes where its lower edge may be; false where it has no body in this room. */
  over(who: { convo?: string; friend?: string }, out: THREE.Vector3): boolean;
  /** What hangs over heads already: the panels of the agents themselves. */
  hanging(): Iterable<UiWindow>;
  getListenerPose(): { pos: THREE.Vector3; forward: THREE.Vector3 };
}
