import type { Vector3 } from 'three';
import { DESK_FOOTPRINT } from '../games/gameDesk.ts';
import type { Vec3Tuple } from '../protocol/packets.ts';
import * as ui from '../ui/elements.ts';
import type { UiContent } from '../ui/elements.ts';
import { TYPE, WINDOW_M, WINDOW_PX } from '../ui/theme.ts';
import type { Thing } from './prototypes/build.ts';
import * as make from './prototypes/builders.ts';

/** Things to try from the wrist menu or the page, with no agent: they are also how the look is checked in a headset. */

/** Text height in millimetres per metre of distance, at the distance windows open. */
const dmm = Math.round((TYPE.body.size * (WINDOW_M / WINDOW_PX) * 1000) / 1.15);

export function exampleWindow(volume: number, sound: boolean, change: (volume: number, sound: boolean) => void, press: () => void): UiContent {
  return ui.Window('Example window', [
    ui.Status('done', 'made with the same parts every window here uses'),
    ui.Card('Controls', [
      ui.Toggle('Sound', sound, (on) => change(volume, on)),
      ui.Slider('Volume', volume, 0, 100, (value) => change(Math.round(value), sound)),
      ui.Progress(volume / 100, '', sound ? 'accent' : 'muted'),
    ]),
    ui.Row([ui.Button('Press me', press, 'primary'), ui.Button('Reset', () => change(40, true))]),
    ui.Divider(),
    ui.Label(`Text sizes: this is small. Body text is ${dmm} mm per metre.`),
    ui.Text('Can you read this line without leaning in? Ünïcode 123 ✓'),
    ui.Title('And this heading'),
  ]);
}

/** As much of the floor around the game table as half a table or a ball needs. */
const CLEAR_M = 0.4;
const onDesk = ([x, , z]: Vec3Tuple): boolean =>
  Math.abs(x) < DESK_FOOTPRINT.halfWidth + CLEAR_M && z > DESK_FOOTPRINT.minZ - CLEAR_M && z < DESK_FOOTPRINT.maxZ + CLEAR_M;
/** Behind the game table, as seen from where the players start. */
const BEHIND_DESK_Z = 2.1;
const PINS_M = 2.4;

export interface Example3d {
  things: Thing[];
  /** Where to look for them, when that is not straight ahead. */
  hint: string | null;
}

/** A table in front of the player, beyond the game table where that is in the way. */
function tableThings(head: Vector3, x: number, z: number): Example3d {
  const ahead = (dist: number, y = 0, side = 0): Vec3Tuple => [head.x + x * dist - z * side, y, head.z + z * dist + x * side];
  let dist = 0.9;
  while (dist < 3 && onDesk(ahead(dist))) dist += 0.1;
  const top = make.TABLE_HEIGHT_M;
  const things: Thing[] = [
    { name: 'table', specs: make.table(ahead(dist)) },
    { name: 'ball', specs: make.ball(ahead(dist, top, -0.25), '#22c55e') },
    { name: 'tower', specs: make.tower(ahead(dist, top), 4) },
    { name: 'lamp', specs: make.lamp(ahead(dist + 0.15, top, 0.3)) },
  ];
  return { things, hint: null };
}

/**
 * A lane to the player's side, away from the middle of the room: in front there is the game table and
 * then the screens, and no room for one.
 */
function bowlingThings(head: Vector3, x: number, z: number): Example3d {
  const way = head.x < 0 ? -1 : 1;
  const laneZ = Math.max(head.z, BEHIND_DESK_Z);
  const along = (dist: number, y = 0, side = 0): Vec3Tuple => [head.x + way * dist, y, laneZ + side];
  const apex = along(PINS_M);
  // Turned to point along the lane: the pins are round, so only where they stand has to turn.
  const pins = make.pins(apex, 4).map((spec) => {
    const [px, py, pz] = spec.pos!;
    return { ...spec, pos: [apex[0] - way * (pz - apex[2]), py, apex[2] + (px - apex[0])] as Vec3Tuple };
  });
  const things: Thing[] = [
    { name: 'pins', specs: pins },
    { name: 'ball-stand', specs: make.table(along(0.7), 0.4) },
    { name: 'bowling-ball', specs: make.ball(along(0.7, make.TABLE_HEIGHT_M), '#a855f7', 0.09) },
    { name: 'alley-sign', specs: make.sign(along(PINS_M, 0, 0.7), 'Bowling') },
  ];
  const ahead = way * x;
  const right = -way * z;
  const where = right > 0.5 ? 'to your right' : right < -0.5 ? 'to your left' : ahead > 0 ? 'ahead of you' : 'behind you';
  return { things, hint: `Bowling is ${where}` };
}

/** Ready-made things near the player whose head is at `head` and who looks along `forward`. */
export function exampleThings(which: 'table' | 'bowling', head: Vector3, forward: Vector3): Example3d {
  const flat = Math.hypot(forward.x, forward.z);
  const x = flat > 1e-3 ? forward.x / flat : 0;
  const z = flat > 1e-3 ? forward.z / flat : -1;
  return which === 'table' ? tableThings(head, x, z) : bowlingThings(head, x, z);
}
