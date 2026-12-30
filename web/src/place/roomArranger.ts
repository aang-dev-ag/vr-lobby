/** The gizmo and what stands in this room for it to move. Fetched after the page has started (room.ts). */
import * as THREE from 'three';
import type { ChangeBoard } from '../changes/board.ts';
import { BOARD_BOUNDS, SUMMARY_BOARD_BOUNDS, SUMMARY_PLACEMENT_KEY } from '../changes/boardBounds.ts';
import { DESK_BOUNDS, DESK_PIVOT, type GameDesk } from '../games/gameDesk.ts';
import type { ControlMessage, PlacementItem } from '../protocol/packets.ts';
import type { LobbyScene } from '../scene/lobbyScene.ts';
import type { Movable } from '../ui/movable.ts';
import type { StandingBoard } from '../ui/standingBoard.ts';
import { Arranger } from './arranger.ts';
import type { WorldEntity } from '../world/types.ts';
import { groupTag, isArrangeable } from '../world/sets.ts';
import { furniture, groupMovable, worldMovable, type WorldMovableDeps } from './movables.ts';
import type { PlacementBook } from './placements.ts';

export { replace } from './movables.ts';

export interface RoomPlacementOptions {
  storage: Pick<Storage, 'getItem' | 'setItem'>;
  scene: Pick<LobbyScene, 'scene' | 'getListenerPose'> & Partial<Pick<LobbyScene, 'comfort'>>;
  desk: GameDesk;
  deskShown: () => boolean;
  /** Takes the game table out of the room, for both. */
  putDeskAway: () => void;
  /** The player's own things that can be moved: screens, windows, panels. */
  own: () => readonly Movable[];
  /** Null until it has arrived (changes/deferredBoard.ts). */
  board: () => ChangeBoard | null;
  /** Null until it has arrived (changes/deferredBoard.ts). */
  summaryBoard?: () => StandingBoard | null;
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
  const deskMovable = furniture('desk', 'Game table', desk.group, new THREE.Vector3(...DESK_PIVOT), standing(DESK_BOUNDS), DESK_BOUNDS.handle, () => [
    { kind: 'button', id: 'close', label: 'Put away for both', style: 'danger', press: options.putDeskAway },
  ]);
  let boardMovable: Movable | null = null;
  let summaryMovable: Movable | null = null;

  /** A board is a panel on posts: the grip on its face moves it too. */
  const boardOnPosts = (key: string, board: StandingBoard, box: THREE.Box3): Movable => ({
    ...furniture(key, board.title, board.group, new THREE.Vector3(), box),
    face: (origin, direction) => board.intersect(origin, direction),
  });

  interface Known {
    entities: Map<string, Movable>;
    groups: Map<string, { members: WorldEntity[]; movable: Movable }>;
  }
  const made = new WeakMap<object, Known>();
  /** The furniture, what the agents and the examples made, and the player's own things. */
  function movables(): Movable[] {
    const list: Movable[] = [...options.own()];
    const board = options.board();
    if (board) list.push((boardMovable ??= boardOnPosts('board', board, standing(BOARD_BOUNDS))));
    const summary = options.summaryBoard?.();
    if (summary) list.push((summaryMovable ??= boardOnPosts(SUMMARY_PLACEMENT_KEY, summary, standing(SUMMARY_BOARD_BOUNDS))));
    if (options.deskShown()) list.push(deskMovable);
    const world = options.world();
    const deps = { ...world, book, onGrab: options.onGrab };
    let known = made.get(world.store);
    if (!known) made.set(world.store, (known = { entities: new Map(), groups: new Map() }));
    for (const group of known.groups.values()) group.members.length = 0;
    for (const entity of world.store.entities()) {
      const tag = groupTag(entity);
      if (tag !== null) {
        let group = known.groups.get(tag);
        if (!group) {
          const members: WorldEntity[] = [];
          known.groups.set(tag, (group = { members, movable: groupMovable(tag, members, deps) }));
        }
        group.members.push(entity);
        continue;
      }
      if (!isArrangeable(entity)) continue;
      let movable = known.entities.get(entity.id);
      if (!movable) known.entities.set(entity.id, (movable = worldMovable(entity.id, deps)));
      list.push(movable);
    }
    // What is all played with, such as a lone ball, has no gizmo: hands and physics move it.
    for (const { members, movable } of known.groups.values()) if (members.some(isArrangeable)) list.push(movable);
    return list;
  }

  const arranger = new Arranger({
    book,
    movables,
    moved,
    head: () => scene.getListenerPose().pos,
    invertWristTurn: () => scene.comfort?.wristTurn === 'reversed',
  });
  scene.scene.add(arranger.group);
  return arranger;
}
