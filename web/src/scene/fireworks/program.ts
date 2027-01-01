/**
 * The show: what is fired when, from the screamers that open it to the finale. This is the second show of New
 * Year's Eve 2026, five minutes long; the first (nine minutes, quieter, without whistles) is in the history. It is worked out from a seed, so both
 * players' pages make the same one, and it only lists what to fire; a thing's sparks are written when its time
 * comes (show.ts).
 */
import { COLORS, burst, climbSec, comet, fountain, mine, numerals, rocket, seeded, spinner, wheel, type Rgb, type Rnd, type Shell, type ShellKind, type SparkSink } from './shells.ts';

/** A sound of the show, at the place it comes from. `power`: `0..1`, how big. */
export interface Cue {
  t: number;
  kind: 'launch' | 'boom' | 'crackle' | 'salute' | 'fizz' | 'whistle';
  x: number;
  y: number;
  z: number;
  power: number;
  /** How long it goes on, for a fountain's hiss and a rocket's whistle. */
  seconds?: number;
  /** The colour of a burst, which lights the room. */
  color?: Rgb;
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
  whistles: 8,
  colour: 50,
  spins: 105,
  gold: 150,
  crescendo: 195,
  hush: 236,
  finale: 242,
  midnight: 280,
  end: 306,
} as const;

export function buildProgram(seed = 20270101): Program {
  const rnd = seeded(seed);
  const events: ShowEvent[] = [];
  const span = (lo: number, hi: number): number => lo + (hi - lo) * rnd();
  const pick = <T>(of: readonly T[]): T => of[Math.floor(rnd() * of.length)]!;
  const add = (t: number, cues: Cue[], fire: ShowEvent['fire']): void => {
    events.push({ t, seed: Math.floor(rnd() * 0xffffffff), fire, cues });
  };

  /** A shell that bursts at `t`; it leaves the ground as long before as its height takes. `whistles`: it screams on the way. */
  const shell = (t: number, kind: ShellKind, x: number, y: number, radius: number, first: Rgb, last: Rgb = first, whistles = false): void => {
    const s: Shell = { kind, t, x, y, z: AHEAD + span(-14, 14), radius, first, last };
    const fromX = x + span(-8, 8);
    const power = Math.min(1, radius / 60);
    const climb = climbSec(y);
    const cues: Cue[] = [
      { t: t - climb, kind: 'launch', x: fromX, y: 0, z: s.z, power: 0.6 },
      { t, kind: kind === 'salute' ? 'salute' : 'boom', x, y, z: s.z, power, color: first },
    ];
    if (whistles) cues.push({ t: t - climb, kind: 'whistle', x: fromX, y: y / 2, z: s.z, power: 0.8, seconds: climb });
    if (kind === 'crackle') cues.push({ t: t + 1.6, kind: 'crackle', x, y, z: s.z, power });
    if (kind === 'strobe' || kind === 'kamuro' || kind === 'fish') cues.push({ t: t + 0.4, kind: 'crackle', x, y, z: s.z, power: power * 0.6 });
    add(t - climb, cues, (sink, r) => {
      rocket(sink, r, t, fromX, [s.x, s.y, s.z]);
      burst(sink, r, s);
    });
  };
  /** A screamer: it spins up from the ground, whistling, and ends in a crackle. */
  const screamer = (t: number, x: number, height: number, color: Rgb, lean = 0): void => {
    const seconds = 1.6 + height / 60;
    const cues: Cue[] = [
      { t, kind: 'launch', x, y: 0, z: AHEAD, power: 0.8 },
      { t, kind: 'whistle', x, y: height / 2, z: AHEAD, power: 1, seconds },
      { t: t + seconds, kind: 'crackle', x: x + lean * height, y: height, z: AHEAD, power: 0.7 },
    ];
    add(t - 0.1, cues, (sink, r) => spinner(sink, r, t, x, AHEAD + 12, height, seconds, color, lean));
  };
  /** Screamers one after the other along the line. */
  const screamers = (t: number, count: number, step: number, height: number, color: Rgb, toRight: boolean): void => {
    for (let i = 0; i < count; i++) {
      const along = count === 1 ? 0.5 : i / (count - 1);
      const x = (toRight ? along * 2 - 1 : 1 - along * 2) * WIDE * 0.8;
      screamer(t + i * step, x, height + span(-8, 8), color, (x / WIDE) * 0.25);
    }
  };
  const skyWheel = (t: number, x: number, y: number, radius: number, seconds: number, first: Rgb, last: Rgb): void => {
    for (let from = 0; from < seconds; from += 2) {
      const cues: Cue[] = from === 0 ? [{ t, kind: 'fizz', x, y, z: AHEAD, power: 0.6, seconds }, { t, kind: 'whistle', x, y, z: AHEAD, power: 0.5, seconds }] : [];
      // The whole wheel is worked out at once, so that its turning has no seams; it is written just before it starts.
      if (from === 0) add(t - 0.1, cues, (sink, r) => wheel(sink, r, t, x, y, AHEAD, radius, seconds, first, last));
    }
  };
  const mines = (t: number, count: number, height: number, first: Rgb, last: Rgb = first): void => {
    for (let i = 0; i < count; i++) {
      const x = count === 1 ? 0 : -WIDE * 0.8 + (i / (count - 1)) * WIDE * 1.6;
      add(t - 0.1, [{ t, kind: 'boom', x, y: 0, z: AHEAD, power: 0.3, color: first }], (sink, r) => mine(sink, r, t, x, AHEAD + 10, height, first, last));
    }
  };
  /** Comets one after the other along the line, leaning the way they run. */
  const cometFan = (t: number, count: number, step: number, color: Rgb, toRight: boolean): void => {
    for (let i = 0; i < count; i++) {
      const along = count === 1 ? 0.5 : i / (count - 1);
      const x = (toRight ? along * 2 - 1 : 1 - along * 2) * WIDE * 0.75;
      const at = t + i * step;
      add(at - 0.1, [{ t: at, kind: 'launch', x, y: 0, z: AHEAD, power: 0.9 }], (sink, r) => comet(sink, r, at, x, AHEAD + 10, (x / WIDE) * 0.5, 62, color));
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

  // Opening: three screamers and a report, over fountains.
  fountains(0.5, 3, 7, COLORS.silver, COLORS.gold);
  screamers(1, 3, 0.7, 80, COLORS.gold, true);
  shell(5.2, 'salute', 0, 100, 22, COLORS.white);
  shell(6.4, 'dahlia', -45, 95, 34, COLORS.red, COLORS.gold, true);
  shell(6.4, 'dahlia', 45, 95, 34, COLORS.green, COLORS.gold, true);

  // Whistles: every shell screams on its way up, and screamers go up between them.
  let side = 1;
  for (let t: number = ACTS.whistles + 1; t < ACTS.colour - 1; t += span(1.3, 1.8)) {
    const color = pick(BRIGHT);
    shell(t, pick(['peony', 'dahlia', 'confetti', 'ring', 'chrysanthemum', 'spider'] as const), side * span(15, 75), span(78, 108), span(28, 36), color, rnd() < 0.5 ? pick(BRIGHT) : COLORS.white, true);
    side = -side;
  }
  for (let t: number = ACTS.whistles + 4; t < ACTS.colour - 4; t += 6.5) {
    const color = pick([COLORS.silver, COLORS.gold, COLORS.cyan, COLORS.pink]);
    screamer(t, -span(40, 85), span(60, 85), color, 0.15);
    screamer(t + 0.3, span(40, 85), span(60, 85), color, -0.15);
  }

  // Colour: shapes and faces, fish that dart, two to a volley now and then, and the first wheels.
  let n = 0;
  for (let t: number = ACTS.colour; t < ACTS.spins - 1; t += span(0.95, 1.3)) {
    const kind = pick(['confetti', 'pistil', 'saturn', 'fish', 'smiley', 'heart', 'crossette', 'dahlia', 'fish', 'crackle'] as const);
    const first = kind === 'smiley' ? COLORS.yellow : kind === 'heart' ? pick([COLORS.red, COLORS.pink]) : pick(BRIGHT);
    const last = kind === 'smiley' ? COLORS.white : kind === 'heart' ? first : pick(BRIGHT);
    const x = span(12, 82);
    const y = span(78, 116);
    const radius = span(29, 39);
    if (n++ % 4 === 3) {
      shell(t, kind, x, y, radius, first, last, true);
      shell(t, kind, -x, y, radius, first, last);
    } else {
      shell(t, kind, rnd() < 0.5 ? x : -x, y, radius, first, last, rnd() < 0.3);
    }
  }
  cometFan(62, 9, 0.12, COLORS.cyan, true);
  skyWheel(70, -55, 62, 13, 6, COLORS.gold, COLORS.red);
  skyWheel(70, 55, 62, 13, 6, COLORS.gold, COLORS.green);
  cometFan(86, 9, 0.12, COLORS.pink, false);
  screamers(96, 5, 0.22, 85, COLORS.silver, true);

  // Spins: rows of screamers, wheels of fire, and everything that crackles.
  for (let t: number = ACTS.spins; t < ACTS.gold - 1; t += span(0.85, 1.15)) {
    const kind = pick(['spider', 'crackle', 'strobe', 'fish', 'crossette', 'confetti'] as const);
    shell(t, kind, span(-88, 88), span(85, 125), span(30, 42), pick(BRIGHT), pick([COLORS.white, COLORS.silver, ...BRIGHT]), rnd() < 0.35);
  }
  screamers(106, 7, 0.2, 90, COLORS.gold, false);
  skyWheel(112, 0, 70, 17, 7, COLORS.silver, COLORS.blue);
  screamers(121, 7, 0.16, 95, COLORS.cyan, true);
  skyWheel(128, -70, 60, 13, 6, COLORS.gold, COLORS.purple);
  skyWheel(128, 70, 60, 13, 6, COLORS.gold, COLORS.purple);
  screamers(137, 9, 0.13, 95, COLORS.pink, false);
  mines(141, 7, 48, COLORS.silver, COLORS.white);
  screamers(145, 9, 0.11, 100, COLORS.white, true);

  // Gold: willows, horsetails, palms and spiders, with mines and fountains under them.
  for (let t: number = ACTS.gold; t < ACTS.crescendo - 2; t += span(0.75, 1)) {
    const kind = pick(['willow', 'brocade', 'palm', 'horsetail', 'spider', 'kamuro', 'strobe', 'brocade'] as const);
    shell(t, kind, span(-88, 88), span(88, 128), span(34, 46), kind === 'strobe' ? COLORS.silver : COLORS.gold, pick([COLORS.amber, COLORS.red, COLORS.silver]), rnd() < 0.2);
  }
  mines(156, 5, 44, COLORS.gold, COLORS.amber);
  fountains(164, 5, 12, COLORS.gold, COLORS.ember);
  mines(172, 7, 48, COLORS.silver, COLORS.gold);
  cometFan(180, 11, 0.1, COLORS.gold, true);
  mines(188, 7, 50, COLORS.gold, COLORS.red);

  // Crescendo: volleys across the whole line, screamers at both ends, one big shell between them.
  let toRight = true;
  let volley = 0;
  for (let t: number = ACTS.crescendo; t < ACTS.hush - 3; ) {
    const done = (t - ACTS.crescendo) / (ACTS.hush - ACTS.crescendo);
    const count = 4 + Math.round(done * 3);
    const kind = pick(['chrysanthemum', 'confetti', 'strobe', 'crackle', 'saturn', 'brocade', 'palm', 'dahlia', 'spider'] as const);
    const first = pick(BRIGHT);
    const last = pick([COLORS.white, COLORS.gold, first]);
    const y = span(88, 115);
    for (let i = 0; i < count; i++) {
      const along = i / (count - 1);
      const x = (toRight ? along * 2 - 1 : 1 - along * 2) * WIDE * 0.9;
      shell(t + i * 0.14, kind, x, y + Math.sin(along * Math.PI) * 18, span(30, 38), first, last, i === 0);
    }
    if (volley % 2 === 1) mines(t + 0.4, 5 + Math.round(done * 2), 50, first, COLORS.white);
    else {
      screamer(t + 0.5, -WIDE * 0.95, 90, COLORS.silver, 0.2);
      screamer(t + 0.5, WIDE * 0.95, 90, COLORS.silver, -0.2);
    }
    shell(t + 1.1, pick(['willow', 'kamuro', 'brocade', 'horsetail'] as const), span(-30, 30), span(120, 136), span(46, 54), COLORS.gold, COLORS.silver);
    toRight = !toRight;
    volley += 1;
    t += 2.6 - done * 1;
  }

  // The hush before the finale: one great willow, and then the dark.
  shell(ACTS.hush + 1.2, 'kamuro', 0, 132, 62, COLORS.gold, COLORS.silver, true);

  // Finale: more and more of everything, until the sky is full.
  for (let t: number = ACTS.finale; t < ACTS.midnight - 2.5; ) {
    const done = (t - ACTS.finale) / (ACTS.midnight - ACTS.finale);
    const kind = pick(['peony', 'confetti', 'chrysanthemum', 'strobe', 'crackle', 'ring', 'dahlia', 'pistil', 'brocade', 'saturn', 'spider', 'peony'] as const);
    shell(t, kind, span(-WIDE, WIDE), span(62, 140), span(27, 44), pick(BRIGHT), pick([...BRIGHT, COLORS.white, COLORS.gold]), rnd() < 0.15);
    t += 0.42 - done * 0.31;
  }
  for (let t: number = ACTS.finale + 1.5; t < ACTS.midnight - 3; t += 2.4) mines(t, 7, span(40, 55), pick(BRIGHT), COLORS.white);
  for (let t: number = ACTS.finale + 4; t < ACTS.midnight - 4; t += 5.5) cometFan(t, 11, 0.09, pick(BRIGHT), Math.floor(t) % 2 === 0);
  for (let t: number = ACTS.finale + 3; t < ACTS.midnight - 5; t += 4.2) screamers(t, 5, 0.1, 100, pick([COLORS.silver, COLORS.gold, COLORS.white]), Math.floor(t) % 2 === 1);
  fountains(ACTS.finale + 2, 7, ACTS.midnight - ACTS.finale - 4.5, COLORS.silver, COLORS.gold);

  // And the last of it: a breath, then the new year written in the sky by itself. After it a crown of gold,
  // a curtain of silver, thunder, and one more.
  const at = ACTS.midnight;
  add(at - 0.1, [{ t: at, kind: 'boom', x: 0, y: 92, z: AHEAD, power: 1, color: COLORS.gold }], (sink, r) => numerals(sink, r, at, '2027', 0, 92, AHEAD, 36));
  for (const x of [-76, 0, 76]) shell(at + 4, 'kamuro', x, x === 0 ? 150 : 136, 56, COLORS.gold, COLORS.silver);
  screamers(at + 4.5, 9, 0.1, 100, COLORS.gold, true);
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
