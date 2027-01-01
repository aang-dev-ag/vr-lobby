/**
 * The show: what is fired when, from a quiet opening to the finale. It is worked out from a seed, so both
 * players' pages make the same one, and it only lists what to fire; a thing's sparks are written when its time
 * comes (show.ts).
 */
import { COLORS, burst, climbSec, comet, fountain, mine, numerals, rocket, seeded, type Rgb, type Rnd, type Shell, type ShellKind, type SparkSink } from './shells.ts';

/** A sound of the show, at the place it comes from. `power`: `0..1`, how big. */
export interface Cue {
  t: number;
  kind: 'launch' | 'boom' | 'crackle' | 'salute' | 'fizz';
  x: number;
  y: number;
  z: number;
  power: number;
  /** How long it goes on, for a fountain's hiss. */
  seconds?: number;
}

export interface ShowEvent {
  /** When its sparks are written: before the first of them is seen. */
  t: number;
  seed: number;
  fire: (sink: SparkSink, rnd: Rnd) => void;
  cues: Cue[];
}

export interface Program {
  /** By `t`. */
  events: ShowEvent[];
  seconds: number;
  /** Where each part begins, for the tests and whoever wants to skip to one. */
  acts: Readonly<Record<string, number>>;
}

/** The middle of the show: ahead of the seats, far enough that a big shell fills a good part of the sky. */
const AHEAD = -160;
/** Half the width of the line the shells are fired from. */
const WIDE = 95;

const BRIGHT: readonly Rgb[] = [COLORS.red, COLORS.green, COLORS.blue, COLORS.purple, COLORS.pink, COLORS.cyan, COLORS.orange, COLORS.yellow];

export const ACTS = {
  opening: 0,
  overture: 12,
  colour: 85,
  gold: 165,
  shapes: 240,
  crescendo: 310,
  hush: 398,
  finale: 410,
  midnight: 500,
  end: 526,
} as const;

export function buildProgram(seed = 2027): Program {
  const rnd = seeded(seed);
  const events: ShowEvent[] = [];
  const span = (lo: number, hi: number): number => lo + (hi - lo) * rnd();
  const pick = <T>(of: readonly T[]): T => of[Math.floor(rnd() * of.length)]!;
  const add = (t: number, cues: Cue[], fire: ShowEvent['fire']): void => {
    events.push({ t, seed: Math.floor(rnd() * 0xffffffff), fire, cues });
  };

  /** A shell that bursts at `t`; it leaves the ground as long before as its height takes. */
  const shell = (t: number, kind: ShellKind, x: number, y: number, radius: number, first: Rgb, last: Rgb = first): void => {
    const s: Shell = { kind, t, x, y, z: AHEAD + span(-14, 14), radius, first, last };
    const fromX = x + span(-8, 8);
    const power = Math.min(1, radius / 60);
    const cues: Cue[] = [
      { t: t - climbSec(y), kind: 'launch', x: fromX, y: 0, z: s.z, power: 0.4 },
      { t, kind: kind === 'salute' ? 'salute' : 'boom', x, y, z: s.z, power },
    ];
    if (kind === 'crackle') cues.push({ t: t + 1.6, kind: 'crackle', x, y, z: s.z, power });
    add(t - climbSec(y), cues, (sink, r) => {
      rocket(sink, r, t, fromX, [s.x, s.y, s.z]);
      burst(sink, r, s);
    });
  };
  const mines = (t: number, count: number, height: number, first: Rgb, last: Rgb = first): void => {
    for (let i = 0; i < count; i++) {
      const x = count === 1 ? 0 : -WIDE * 0.8 + (i / (count - 1)) * WIDE * 1.6;
      add(t - 0.1, [{ t, kind: 'boom', x, y: 0, z: AHEAD, power: 0.25 }], (sink, r) => mine(sink, r, t, x, AHEAD + 10, height, first, last));
    }
  };
  /** Comets one after the other along the line, leaning the way they run. */
  const cometFan = (t: number, count: number, step: number, color: Rgb, toRight: boolean): void => {
    for (let i = 0; i < count; i++) {
      const along = count === 1 ? 0.5 : i / (count - 1);
      const x = (toRight ? along * 2 - 1 : 1 - along * 2) * WIDE * 0.75;
      const at = t + i * step;
      add(at - 0.1, [{ t: at, kind: 'launch', x, y: 0, z: AHEAD, power: 0.7 }], (sink, r) => comet(sink, r, at, x, AHEAD + 10, (x / WIDE) * 0.5, 62, color));
    }
  };
  const fountains = (t: number, count: number, seconds: number, first: Rgb, last: Rgb): void => {
    for (let i = 0; i < count; i++) {
      const x = count === 1 ? 0 : -WIDE * 0.7 + (i / (count - 1)) * WIDE * 1.4;
      // A few seconds at a time, so that no part of it waits long to be seen.
      for (let from = 0; from < seconds; from += 3) {
        const part = Math.min(3, seconds - from);
        const cues: Cue[] = from === 0 ? [{ t, kind: 'fizz', x, y: 0, z: AHEAD, power: 0.5, seconds }] : [];
        add(t + from - 0.1, cues, (sink, r) => fountain(sink, r, t + from, x, AHEAD + 14, part, first, last));
      }
    }
  };

  // Opening: fountains, three comets, and one report to say it has begun.
  fountains(1, 3, 8, COLORS.gold, COLORS.ember);
  cometFan(4, 3, 0.9, COLORS.silver, true);
  shell(10, 'salute', 0, 95, 22, COLORS.white);

  // Overture: one shell at a time, left and right in turn.
  let side = 1;
  for (let t = ACTS.overture + 2; t < ACTS.colour - 2; t += span(2.5, 3.3)) {
    const color = pick(BRIGHT);
    shell(t, pick(['peony', 'peony', 'chrysanthemum', 'ring'] as const), side * span(15, 65), span(75, 100), span(24, 31), color, rnd() < 0.5 ? color : COLORS.white);
    side = -side;
  }

  // Colour: faster, two colours to a shell, now and then a pair.
  let n = 0;
  for (let t: number = ACTS.colour; t < ACTS.gold - 2; t += span(1.5, 2)) {
    const kind = pick(['peony', 'pistil', 'ring', 'saturn', 'chrysanthemum', 'pistil'] as const);
    const first = pick(BRIGHT);
    const last = pick(BRIGHT);
    const x = span(12, 80);
    const y = span(78, 112);
    const radius = span(28, 37);
    if (n++ % 5 === 4) {
      shell(t, kind, x, y, radius, first, last);
      shell(t, kind, -x, y, radius, first, last);
    } else {
      shell(t, kind, rnd() < 0.5 ? x : -x, y, radius, first, last);
    }
  }
  cometFan(118, 7, 0.18, COLORS.cyan, true);
  cometFan(148, 7, 0.18, COLORS.pink, false);

  // Gold: willows, palms and glitter, with mines under them.
  for (let t: number = ACTS.gold; t < ACTS.shapes - 3; t += span(1.1, 1.45)) {
    const kind = pick(['willow', 'brocade', 'palm', 'strobe', 'brocade', 'willow'] as const);
    shell(t, kind, span(-85, 85), span(85, 122), span(34, 44), kind === 'strobe' ? COLORS.silver : COLORS.gold, pick([COLORS.amber, COLORS.red, COLORS.silver]));
  }
  mines(176, 5, 42, COLORS.gold, COLORS.amber);
  fountains(196, 5, 12, COLORS.gold, COLORS.ember);
  mines(214, 5, 46, COLORS.silver, COLORS.gold);
  mines(230, 7, 48, COLORS.gold, COLORS.red);

  // Shapes: hearts, rings with a planet in them, stars that split and stars that crackle.
  for (let t: number = ACTS.shapes; t < ACTS.crescendo - 2; t += span(0.8, 1.1)) {
    const kind = pick(['heart', 'saturn', 'crossette', 'crackle', 'pistil', 'ring', 'crossette', 'heart'] as const);
    const first = kind === 'heart' ? pick([COLORS.red, COLORS.pink]) : pick(BRIGHT);
    shell(t, kind, span(-88, 88), span(80, 125), span(30, 42), first, kind === 'heart' ? first : pick(BRIGHT));
  }
  cometFan(262, 9, 0.14, COLORS.green, true);
  cometFan(288, 9, 0.14, COLORS.purple, false);

  // Crescendo: volleys across the whole line, one big shell between them.
  let toRight = true;
  let volley = 0;
  for (let t: number = ACTS.crescendo; t < ACTS.hush - 4; ) {
    const done = (t - ACTS.crescendo) / (ACTS.hush - ACTS.crescendo);
    const count = 3 + Math.round(done * 3);
    const kind = pick(['chrysanthemum', 'peony', 'strobe', 'crackle', 'saturn', 'brocade', 'palm'] as const);
    const first = pick(BRIGHT);
    const last = pick([COLORS.white, COLORS.gold, first]);
    const y = span(85, 115);
    for (let i = 0; i < count; i++) {
      const along = i / (count - 1);
      const x = (toRight ? along * 2 - 1 : 1 - along * 2) * WIDE * 0.9;
      shell(t + i * 0.16, kind, x, y + Math.sin(along * Math.PI) * 18, span(30, 38), first, last);
    }
    if (volley % 2 === 1) mines(t + 0.4, 5 + Math.round(done * 2), 50, first, COLORS.white);
    shell(t + 1.3, pick(['willow', 'kamuro', 'brocade'] as const), span(-30, 30), span(118, 135), span(46, 54), COLORS.gold, COLORS.silver);
    toRight = !toRight;
    volley += 1;
    t += 3.1 - done * 1.2;
  }

  // The hush before the finale: one great willow, and then the dark.
  shell(ACTS.hush + 2, 'kamuro', 0, 132, 62, COLORS.gold, COLORS.silver);

  // Finale: more and more of everything, until the sky is full.
  for (let t: number = ACTS.finale; t < ACTS.midnight - 2.5; ) {
    const done = (t - ACTS.finale) / (ACTS.midnight - ACTS.finale);
    const kind = pick(['peony', 'peony', 'chrysanthemum', 'strobe', 'crackle', 'ring', 'peony', 'pistil', 'brocade', 'saturn'] as const);
    shell(t, kind, span(-WIDE, WIDE), span(62, 140), span(27, 44), pick(BRIGHT), pick([...BRIGHT, COLORS.white, COLORS.gold]));
    t += 0.45 - done * 0.32;
  }
  for (let t: number = ACTS.finale + 2; t < ACTS.midnight - 3; t += 2.6) mines(t, 7, span(40, 55), pick(BRIGHT), COLORS.white);
  for (let t: number = ACTS.finale + 5; t < ACTS.midnight - 4; t += 6.2) cometFan(t, 11, 0.09, pick(BRIGHT), Math.floor(t) % 2 === 0);
  fountains(ACTS.midnight - 33, 7, 30, COLORS.silver, COLORS.gold);

  // And the last of it: a breath, then the new year written in the sky by itself. After it a crown of gold,
  // a curtain of silver, thunder, and one more.
  const at = ACTS.midnight;
  add(at - 0.1, [{ t: at, kind: 'boom', x: 0, y: 92, z: AHEAD, power: 1 }], (sink, r) => numerals(sink, r, at, '2027', 0, 92, AHEAD, 36));
  for (const x of [-76, 0, 76]) shell(at + 4, 'kamuro', x, x === 0 ? 150 : 136, 56, COLORS.gold, COLORS.silver);
  for (let i = 0; i < 12; i++) shell(at + 6 + i * 0.3, 'strobe', span(-WIDE, WIDE), span(70, 135), span(30, 40), COLORS.silver, COLORS.white);
  mines(at + 6.5, 9, 55, COLORS.silver, COLORS.white);
  for (let i = 0; i < 16; i++) shell(at + 10 + i * 0.16, 'salute', span(-WIDE, WIDE), span(65, 125), 20, COLORS.white);
  mines(at + 11.2, 9, 58, COLORS.gold, COLORS.white);
  shell(at + 13.4, 'kamuro', 0, 135, 72, COLORS.gold, COLORS.silver);
  shell(at + 13.7, 'kamuro', -80, 118, 52, COLORS.gold, COLORS.silver);
  shell(at + 13.7, 'kamuro', 80, 118, 52, COLORS.gold, COLORS.silver);

  events.sort((a, b) => a.t - b.t);
  return { events, seconds: ACTS.end, acts: ACTS };
}
