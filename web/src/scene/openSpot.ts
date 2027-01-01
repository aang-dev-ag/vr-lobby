/**
 * Where a panel that is being opened can be seen: what already stands in the room, pulled off the wrist or put
 * there, must not hide it, and it must not hide that. It takes the spot asked for when that is free, else one
 * a little to a side, else it comes nearer than what is in the way.
 */
import * as THREE from 'three';

export interface Opening {
  head: THREE.Vector3;
  forward: THREE.Vector3;
  /** Where it would go by itself: radians to the player's right of `forward`, and metres from them. */
  turn: number;
  distance: number;
  /** The height of its middle, and its size. */
  y: number;
  width: number;
  height: number;
  /** The share of it that has to be covered to count, where that is not the usual. */
  covered?: number;
}

export interface Spot {
  turn: number;
  distance: number;
}

/** A flat thing as the player sees it: angles from straight ahead and from level, and how far off. */
interface Footprint {
  turn: number;
  halfTurn: number;
  low: number;
  high: number;
  distance: number;
  /** How far off its nearest part is: one that is turned to a side has an edge that comes closer than its middle. */
  near: number;
}

/** Near enough to straight ahead to be seen without looking for it. */
const NEAR_TURNS = [0, 0.35, -0.35, 0.7, -0.7];
const FAR_TURNS = [1.05, -1.05, 1.4, -1.4];
const MIN_DISTANCE_M = 0.55;
const IN_FRONT_M = 0.12;
/** What stands this far behind a panel still crowds it. */
const BEHIND_M = 0.25;
/** The share of the new panel that has to be covered to count: an edge over the little TV does not. */
const COVERED = 0.18;
const SMALLEST_M = 0.2;

const wrap = (a: number): number => Math.atan2(Math.sin(a), Math.cos(a));

/** The upright flat things that show, leaving out `self`, what is worn on the player and what only passes by. */
function footprints(self: THREE.Object3D, head: THREE.Vector3, forward: THREE.Vector3): Footprint[] {
  let root = self;
  while (root.parent) root = root.parent;
  root.updateMatrixWorld(true);
  const heading = Math.atan2(forward.x, -forward.z);
  const found: Footprint[] = [];
  const corner = new THREE.Vector3();
  const centre = new THREE.Vector3();
  const visit = (object: THREE.Object3D): void => {
    if ((object === self && self !== root) || !object.visible || object.userData.passing === true) return;
    for (const child of object.children) visit(child);
    if (!(object instanceof THREE.Mesh) || !(object.geometry instanceof THREE.PlaneGeometry)) return;
    const { width, height } = object.geometry.parameters;
    const m = object.matrixWorld;
    const across = corner.setFromMatrixColumn(m, 0).length() * width;
    const up = corner.setFromMatrixColumn(m, 1).length() * height;
    // Small things, and what lies flat like a floor, hide nothing.
    if (across < SMALLEST_M || up < SMALLEST_M || Math.abs(corner.setFromMatrixColumn(m, 2).normalize().y) > 0.8) return;
    centre.setFromMatrixPosition(m).sub(head);
    const turn = wrap(Math.atan2(centre.x, -centre.z) - heading);
    const print: Footprint = { turn, halfTurn: 0, low: Infinity, high: -Infinity, distance: Math.hypot(centre.x, centre.z), near: Math.hypot(centre.x, centre.z) };
    for (const [x, y] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
      corner.set((x * width) / 2, (y * height) / 2, 0).applyMatrix4(m).sub(head);
      print.halfTurn = Math.max(print.halfTurn, Math.abs(wrap(Math.atan2(corner.x, -corner.z) - heading - turn)));
      const away = Math.hypot(corner.x, corner.z);
      print.near = Math.min(print.near, away);
      const elevation = Math.atan2(corner.y, away);
      print.low = Math.min(print.low, elevation);
      print.high = Math.max(print.high, elevation);
    }
    found.push(print);
  };
  visit(root);
  return found;
}

/** The nearest of what would cover, or be covered by, a panel opened at `spot`; Infinity when it is free. */
function inTheWay(prints: readonly Footprint[], opening: Opening, { turn, distance }: Spot): number {
  const half = Math.atan2(opening.width / 2, distance);
  const low = Math.atan2(opening.y - opening.height / 2 - opening.head.y, distance);
  const high = Math.atan2(opening.y + opening.height / 2 - opening.head.y, distance);
  let nearest = Infinity;
  for (const print of prints) {
    if (print.distance > distance + BEHIND_M) continue;
    const apart = Math.abs(wrap(print.turn - turn));
    const across = Math.min(2 * half, 2 * print.halfTurn, half + print.halfTurn - apart);
    const up = Math.min(high, print.high) - Math.max(low, print.low);
    if (across > 0 && up > 0 && across * up > (opening.covered ?? COVERED) * 2 * half * (high - low)) nearest = Math.min(nearest, print.near);
  }
  return nearest;
}

/** `self`: what is opened, which is not in its own way; the scene, where it is not in the room yet. */
export function openSpot(self: THREE.Object3D, opening: Opening): Spot {
  const { turn, distance } = opening;
  const prints = footprints(self, opening.head, opening.forward);
  const free = (offsets: readonly number[]): Spot | undefined =>
    offsets.map((offset) => ({ turn: turn + offset, distance })).find((spot) => inTheWay(prints, opening, spot) === Infinity);
  const near = free(NEAR_TURNS);
  if (near) return near;
  const closer = inTheWay(prints, opening, { turn, distance }) - IN_FRONT_M;
  if (closer >= MIN_DISTANCE_M) return { turn, distance: closer };
  return free(FAR_TURNS) ?? { turn, distance: MIN_DISTANCE_M };
}
