/** The arranger and what stands in this room for it to move. Fetched after the page has started (room.ts). */
import * as THREE from 'three';
import { BOARD_BOUNDS, type ChangeBoard } from '../changes/board.ts';
import { SUMMARY_BOARD_BOUNDS, SUMMARY_PLACEMENT_KEY } from '../changes/summaryBounds.ts';
import { DESK_BOUNDS, DESK_PIVOT, type GameDesk } from '../games/gameDesk.ts';
import type { ControlMessage, PlacementItem } from '../protocol/packets.ts';
import type { LobbyScene } from '../scene/lobbyScene.ts';
import type { MarkdownBoard } from '../ui/markdownBoard.ts';
import { Arranger } from './arranger.ts';
import { furniture, isArrangeable, worldMovable, type Movable, type WorldMovableDeps } from './movables.ts';
import type { PlacementBook } from './placements.ts';

export { replace } from './movables.ts';

export interface RoomPlacementOptions {
  storage: Pick<Storage, 'getItem' | 'setItem'>;
  scene: Pick<LobbyScene, 'scene'>;
  desk: GameDesk;
  deskShown: () => boolean;
  /** Null until it has arrived (changes/deferredBoard.ts). */
  board: () => ChangeBoard | null;
  /** Null until it has arrived (changes/deferredBoard.ts). */
  summaryBoard?: () => MarkdownBoard | null;
  localPeerId: () => number;
  world: () => Pick<WorldMovableDeps, 'store' | 'runtime' | 'view'>;
  onGrab: (id: string) => void;
  send: (msg: ControlMessage) => void;
}

function standing(bounds: Readonly<{ width: number; height: number; depth: number }>): THREE.Box3 {
  const { width, height, depth } = bounds;
  return new THREE.Box3(new THREE.Vector3(-width / 2, 0, -depth / 2), new THREE.Vector3(width / 2, height, depth / 2));
}

export function createRoomArranger(options: RoomPlacementOptions, book: PlacementBook, moved: (item: PlacementItem) => void): Arranger {
  const { scene, desk } = options;
  const deskMovable = furniture('desk', desk.group, new THREE.Vector3(...DESK_PIVOT), standing(DESK_BOUNDS), DESK_BOUNDS.handle);
  let boardMovable: Movable | null = null;
  let summaryMovable: Movable | null = null;

  const made = new WeakMap<object, Map<string, Movable>>();
  /** The furniture and the scenery the agents made. */
  function movables(): Movable[] {
    const list: Movable[] = [];
    const board = options.board();
    if (board) list.push((boardMovable ??= furniture('board', board.group, new THREE.Vector3(), standing(BOARD_BOUNDS))));
    const summary = options.summaryBoard?.();
    if (summary) list.push((summaryMovable ??= furniture(SUMMARY_PLACEMENT_KEY, summary.group, new THREE.Vector3(), standing(SUMMARY_BOARD_BOUNDS))));
    if (options.deskShown()) list.push(deskMovable);
    const world = options.world();
    let known = made.get(world.store);
    if (!known) made.set(world.store, (known = new Map()));
    for (const entity of world.store.entities()) {
      if (!isArrangeable(entity)) continue;
      const { id } = entity;
      let movable = known.get(id);
      if (!movable) known.set(id, (movable = worldMovable(id, { ...world, book, onGrab: options.onGrab })));
      list.push(movable);
    }
    return list;
  }

  const arranger = new Arranger({ book, movables, moved });
  scene.scene.add(arranger.group);
  return arranger;
}
