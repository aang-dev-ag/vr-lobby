import type { Movable } from '../ui/movable.ts';
import type { Shareable } from '../ui/share.ts';
import type { MessageSource } from '../ui/nearMessages.ts';
import type * as THREE from 'three';
import type { ScenePanel } from '../ui/scenePanel.ts';
import type { VideoSources } from '../ui/video.ts';

/** What `roomUi.ts`, the small door in the page, and `roomUiImpl.ts` behind it share. */

/** Things to try from the wrist menu or the page, without an agent. */
export type Example = 'table' | 'bowling' | 'window' | 'clear';

/** What of the room's scene it needs. */
export interface RoomUiStage {
  scene: THREE.Scene;
  getListenerPose(): { pos: THREE.Vector3; forward: THREE.Vector3 };
  readonly inVR: boolean;
  /** The screens a window can show by name. */
  readonly screens?: VideoSources;
  /** Called when the player presses a clickable link inside a room window. */
  readonly onLink?: (href: string, label: string) => void;
}

export const OPS = ['window_help', 'window_show', 'window_patch', 'window_close', 'window_list', 'world_build'] as const;
export type Op = (args: Record<string, unknown>) => Promise<unknown>;
export type RoomUiOps = Record<(typeof OPS)[number], Op>;

/** What of the room's people the UI needs to know, to show what is said only where it belongs. */
export interface RoomPresence {
  /** This player holds the thing. */
  holds(id: string): boolean;
  /** Where the window of this agent opens instead of in front of the player; null for in front. */
  agentSpot(by: string): readonly [number, number, number] | null;
}

export interface RoomUiImpl {
  /** Takes the pointer, with the room's other panels. */
  readonly panel: ScenePanel;
  readonly ops: RoomUiOps;
  readonly note: (text: string) => void;
  /** A message about things in the room: shown above them, to a player who is near. `onPage`: for one without a headset, once it shows. */
  readonly near: (text: string, source: MessageSource, onPage?: () => void) => void;
  example(which: Example): void;
  preload(): void;
  /** What of it the friend can be shown (ui/share.ts). */
  elements(): Iterable<Shareable>;
  /** Its windows, for their gizmos (place/). */
  movables(): readonly Movable[];
  update(dtSec: number): void;
  dispose(): void;
}

export interface RoomUi extends RoomUiImpl {
  /** Left out of the agent's pictures of the room: what the page tells the player. */
  readonly hidden: THREE.Object3D;
}
