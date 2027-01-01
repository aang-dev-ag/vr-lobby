/**
 * What a firework is made of: each function writes the sparks of one effect, once, when it is fired. A spark is a
 * start, a first speed and how drag and gravity act on it, so where it is at any later time is a formula
 * (sparks.ts works it out on the GPU, `placeAt` here). Times are seconds from the start of the show.
 */

export type Rgb = readonly [r: number, g: number, b: number];

/** Takes sparks. The order of the numbers is the order they are stored in (sparks.ts). */
export interface SparkSink {
  put(
    x: number, y: number, z: number,
    vx: number, vy: number, vz: number,
    birth: number, life: number, drag: number, gravity: number,
    size: number, r: number, g: number, b: number,
    r2: number, g2: number, b2: number, twinkle: number,
  ): void;
}

/** A number in `0..1`, the same row of them for the same seed: both players see the same show. */
export type Rnd = () => number;

export function seeded(seed: number): Rnd {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const COLORS = {
  red: [1, 0.1, 0.06],
  orange: [1, 0.42, 0.08],
  gold: [1, 0.7, 0.26],
  amber: [0.85, 0.42, 0.1],
  yellow: [1, 0.92, 0.3],
  green: [0.18, 1, 0.28],
  cyan: [0.15, 0.9, 1],
  blue: [0.22, 0.38, 1],
  purple: [0.68, 0.28, 1],
  pink: [1, 0.32, 0.68],
  white: [1, 1, 0.94],
  silver: [0.78, 0.87, 1],
  ember: [0.5, 0.12, 0.03],
} as const satisfies Record<string, Rgb>;

const GRAVITY = 9.81;

/** Where a spark is `age` seconds after its start: the same formula as the shader's. */
export function placeAt(out: number[], o: readonly number[], v: readonly number[], drag: number, gravity: number, age: number): number[] {
  const fall = (-GRAVITY * gravity) / drag;
  const e = (1 - Math.exp(-drag * age)) / drag;
  out[0] = o[0]! + v[0]! * e;
  out[1] = o[1]! + fall * age + (v[1]! - fall) * e;
  out[2] = o[2]! + v[2]! * e;
  return out;
}

/** How a star of a shell looks and moves. */
interface Star {
  life: number;
  drag: number;
  gravity: number;
  size: number;
  first: Rgb;
  last: Rgb;
  twinkle?: number;
  /** Sparks it leaves behind on its way: how many, how long each glows, how big, which colour. */
  trail?: { count: number; life: number; size: number; color: Rgb };
}

const spot: number[] = [0, 0, 0];

/** One star, with what it leaves behind. */
function star(sink: SparkSink, rnd: Rnd, o: readonly number[], v: readonly number[], birth: number, s: Star): void {
  const life = s.life * (0.88 + 0.24 * rnd());
  sink.put(o[0]!, o[1]!, o[2]!, v[0]!, v[1]!, v[2]!, birth, life, s.drag, s.gravity, s.size, s.first[0], s.first[1], s.first[2], s.last[0], s.last[1], s.last[2], s.twinkle ?? 0);
  const trail = s.trail;
  if (!trail) return;
  for (let i = 1; i <= trail.count; i++) {
    const age = (life * 0.9 * (i - rnd() * 0.5)) / trail.count;
    placeAt(spot, o, v, s.drag, s.gravity, age);
    const c = trail.color;
    sink.put(
      spot[0]!, spot[1]!, spot[2]!,
      (rnd() - 0.5) * 1.5, (rnd() - 0.5) * 1.5, (rnd() - 0.5) * 1.5,
      birth + age, trail.life * (0.6 + 0.8 * rnd()), 1.5, 0.2,
      trail.size, c[0], c[1], c[2], c[0] * 0.5, c[1] * 0.25, c[2] * 0.15, 0,
    );
  }
}

const dir: number[] = [0, 0, 0];

/** A direction, any with the same chance. */
function anyWay(rnd: Rnd): number[] {
  const y = 2 * rnd() - 1;
  const around = 2 * Math.PI * rnd();
  const flat = Math.sqrt(1 - y * y);
  dir[0] = flat * Math.cos(around);
  dir[1] = y;
  dir[2] = flat * Math.sin(around);
  return dir;
}

const speed: number[] = [0, 0, 0];

/** Stars thrown evenly to all sides, to end about `radius` from the middle. */
function sphere(sink: SparkSink, rnd: Rnd, t: number, o: readonly number[], radius: number, count: number, s: Star): void {
  for (let i = 0; i < count; i++) {
    const d = anyWay(rnd);
    const v = radius * s.drag * (0.93 + 0.14 * rnd());
    speed[0] = d[0]! * v;
    speed[1] = d[1]! * v;
    speed[2] = d[2]! * v;
    star(sink, rnd, o, speed, t, s);
  }
}

/** Stars thrown out in a circle that is tipped some way. */
function circle(sink: SparkSink, rnd: Rnd, t: number, o: readonly number[], radius: number, count: number, s: Star): void {
  const tip = (rnd() - 0.5) * 1.6;
  const turn = (rnd() - 0.5) * 1.2;
  const start = rnd() * Math.PI * 2;
  for (let i = 0; i < count; i++) {
    const a = start + (i / count) * Math.PI * 2;
    // A circle facing the players, tipped back and turned aside.
    const x = Math.cos(a);
    const y = Math.sin(a) * Math.cos(tip);
    const z = Math.sin(a) * Math.sin(tip);
    const v = radius * s.drag;
    speed[0] = (x * Math.cos(turn) + z * Math.sin(turn)) * v;
    speed[1] = y * v;
    speed[2] = (z * Math.cos(turn) - x * Math.sin(turn)) * v;
    star(sink, rnd, o, speed, t, s);
  }
}

/** The short light of the burst itself. */
function flash(sink: SparkSink, t: number, o: readonly number[], radius: number, c: Rgb, strength = 0.3): void {
  sink.put(o[0]!, o[1]!, o[2]!, 0, 0, 0, t, 0.28, 1, 0, radius * 1.1, c[0] * strength, c[1] * strength, c[2] * strength, 0, 0, 0, 0);
}

export type ShellKind =
  | 'peony' | 'chrysanthemum' | 'willow' | 'kamuro' | 'brocade' | 'ring' | 'saturn' | 'palm' | 'crackle' | 'strobe'
  | 'crossette' | 'pistil' | 'heart' | 'salute' | 'spider' | 'dahlia' | 'confetti' | 'fish' | 'horsetail' | 'smiley';

export interface Shell {
  kind: ShellKind;
  /** When it bursts. */
  t: number;
  x: number;
  y: number;
  z: number;
  /** How far its stars fly, in metres. */
  radius: number;
  first: Rgb;
  last: Rgb;
}

const end: number[] = [0, 0, 0];

/** Stars that pop into white crackle where they go out. */
function crackling(sink: SparkSink, rnd: Rnd, s: Shell, o: readonly number[]): void {
  const life = 1.7;
  for (let i = 0; i < 70; i++) {
    const d = anyWay(rnd);
    const v = s.radius * 1.9 * (0.9 + 0.2 * rnd());
    speed[0] = d[0]! * v;
    speed[1] = d[1]! * v;
    speed[2] = d[2]! * v;
    sink.put(o[0]!, o[1]!, o[2]!, speed[0], speed[1]!, speed[2]!, s.t, life, 1.9, 0.3, 1.5, s.first[0], s.first[1], s.first[2], s.last[0], s.last[1], s.last[2], 0);
    placeAt(end, o, speed, 1.9, 0.3, life);
    for (let j = 0; j < 3; j++) {
      sink.put(
        end[0]!, end[1]!, end[2]!, (rnd() - 0.5) * 14, (rnd() - 0.5) * 14, (rnd() - 0.5) * 14,
        s.t + life - 0.1 + rnd() * 0.5, 0.35 + rnd() * 0.5, 2.5, 0.4, 1.3, 1, 1, 0.9, 1, 0.8, 0.5, 24,
      );
    }
  }
}

/** A few comets that each break into four. */
function crossette(sink: SparkSink, rnd: Rnd, s: Shell, o: readonly number[]): void {
  const firstLife = 0.85;
  for (let i = 0; i < 10; i++) {
    const d = anyWay(rnd);
    const v = s.radius * 0.65 * 2;
    const out = [d[0]! * v, d[1]! * v, d[2]! * v];
    star(sink, rnd, o, out, s.t, { life: firstLife, drag: 2, gravity: 0.2, size: 1.8, first: s.first, last: s.first, trail: { count: 5, life: 0.5, size: 1, color: s.first } });
    const at = placeAt([0, 0, 0], o, out, 2, 0.2, firstLife * 0.9);
    for (let j = 0; j < 4; j++) {
      const b = anyWay(rnd);
      const w = s.radius * 0.4 * 2.2;
      speed[0] = b[0]! * w;
      speed[1] = b[1]! * w;
      speed[2] = b[2]! * w;
      star(sink, rnd, at, speed, s.t + firstLife * 0.9, { life: 1.3, drag: 2.2, gravity: 0.3, size: 1.5, first: s.last, last: s.first, trail: { count: 4, life: 0.5, size: 0.9, color: s.last } });
    }
  }
}

/** A heart, facing the players. */
function heart(sink: SparkSink, rnd: Rnd, s: Shell, o: readonly number[]): void {
  const look: Star = { life: 3.2, drag: 2, gravity: 0.1, size: 1.8, first: s.first, last: s.last };
  for (let i = 0; i < 64; i++) {
    const a = (i / 64) * Math.PI * 2;
    const x = 16 * Math.sin(a) ** 3;
    const y = 13 * Math.cos(a) - 5 * Math.cos(2 * a) - 2 * Math.cos(3 * a) - Math.cos(4 * a);
    const v = (s.radius / 17) * look.drag;
    speed[0] = x * v;
    speed[1] = (y + 2) * v;
    speed[2] = (rnd() - 0.5) * 2;
    star(sink, rnd, o, speed, s.t, look);
  }
}

const RAINBOW: readonly Rgb[] = [COLORS.red, COLORS.orange, COLORS.yellow, COLORS.green, COLORS.cyan, COLORS.blue, COLORS.purple, COLORS.pink];

/** Stars of every colour at once. */
function confetti(sink: SparkSink, rnd: Rnd, s: Shell, o: readonly number[]): void {
  for (const color of RAINBOW) sphere(sink, rnd, s.t, o, s.radius, 14, { life: 2.8, drag: 1.9, gravity: 0.3, size: 1.9, first: color, last: color, twinkle: rnd() < 0.3 ? 11 : 0 });
}

/** Stars that dart off in a new direction, twice, like a shoal of fish. */
function fish(sink: SparkSink, rnd: Rnd, s: Shell, o: readonly number[]): void {
  const leg = 0.55;
  for (let i = 0; i < 26; i++) {
    let from: number[] = [o[0]!, o[1]!, o[2]!];
    for (let part = 0; part < 3; part++) {
      const d = anyWay(rnd);
      const v = s.radius * (part === 0 ? 1.1 : 0.7) * 2.4;
      const out = [d[0]! * v, d[1]! * v, d[2]! * v];
      star(sink, rnd, from, out, s.t + part * leg, { life: leg * 1.1, drag: 2.4, gravity: 0.1, size: 1.7, first: part === 2 ? s.last : s.first, last: s.last, trail: { count: 6, life: 0.45, size: 0.9, color: s.first } });
      from = placeAt([0, 0, 0], from, out, 2.4, 0.1, leg);
    }
  }
}

/** A face that smiles at the players. */
function smiley(sink: SparkSink, rnd: Rnd, s: Shell, o: readonly number[]): void {
  const look: Star = { life: 3.4, drag: 2, gravity: 0.08, size: 2, first: s.first, last: s.first };
  const dot = (x: number, y: number, with_: Star): void => {
    speed[0] = x * s.radius * with_.drag;
    speed[1] = y * s.radius * with_.drag;
    speed[2] = (rnd() - 0.5) * 2;
    star(sink, rnd, o, speed, s.t, with_);
  };
  for (let i = 0; i < 44; i++) dot(Math.cos((i / 44) * Math.PI * 2), Math.sin((i / 44) * Math.PI * 2), look);
  const features: Star = { ...look, first: s.last, last: s.last, size: 2.3 };
  for (const x of [-0.36, 0.36]) for (let i = 0; i < 5; i++) dot(x + (rnd() - 0.5) * 0.08, 0.3 + (rnd() - 0.5) * 0.12, features);
  for (let i = 0; i <= 12; i++) {
    const a = Math.PI * (1.18 + (i / 12) * 0.64);
    dot(Math.cos(a) * 0.58, Math.sin(a) * 0.58 + 0.08, features);
  }
}

/** The sparks of a shell's burst. */
export function burst(sink: SparkSink, rnd: Rnd, s: Shell): void {
  const o = [s.x, s.y, s.z];
  const r = s.radius;
  flash(sink, s.t, o, r, s.first, s.kind === 'salute' ? 1 : 0.3);
  switch (s.kind) {
    case 'peony':
      sphere(sink, rnd, s.t, o, r, Math.round(60 + r * 1.4), { life: 2.5, drag: 1.9, gravity: 0.3, size: 1.7, first: s.first, last: s.last });
      break;
    case 'chrysanthemum':
      sphere(sink, rnd, s.t, o, r, 80, { life: 2.7, drag: 1.8, gravity: 0.3, size: 1.7, first: s.first, last: s.last, trail: { count: 5, life: 0.7, size: 1, color: s.first } });
      break;
    case 'willow':
      sphere(sink, rnd, s.t, o, r, 64, { life: 5, drag: 1.5, gravity: 0.85, size: 1.5, first: COLORS.gold, last: COLORS.amber, trail: { count: 9, life: 1.6, size: 1, color: COLORS.gold } });
      break;
    case 'kamuro':
      sphere(sink, rnd, s.t, o, r, 100, { life: 6, drag: 1.4, gravity: 0.8, size: 1.6, first: COLORS.gold, last: COLORS.silver, trail: { count: 10, life: 1.9, size: 1.1, color: COLORS.gold } });
      break;
    case 'brocade':
      sphere(sink, rnd, s.t, o, r, 72, { life: 3.4, drag: 1.7, gravity: 0.5, size: 1.6, first: COLORS.gold, last: s.last, trail: { count: 7, life: 1.1, size: 1, color: COLORS.gold } });
      break;
    case 'ring':
      circle(sink, rnd, s.t, o, r, 48, { life: 2.6, drag: 1.9, gravity: 0.2, size: 1.9, first: s.first, last: s.last });
      break;
    case 'saturn':
      circle(sink, rnd, s.t, o, r, 52, { life: 2.8, drag: 1.9, gravity: 0.2, size: 1.9, first: s.first, last: s.first });
      sphere(sink, rnd, s.t, o, r * 0.5, 60, { life: 2.6, drag: 1.9, gravity: 0.25, size: 1.6, first: s.last, last: s.last });
      break;
    case 'palm':
      sphere(sink, rnd, s.t, o, r, 10, { life: 2.8, drag: 1.6, gravity: 0.6, size: 2.2, first: s.first, last: COLORS.amber, trail: { count: 18, life: 1.5, size: 1.5, color: s.first } });
      break;
    case 'crackle':
      crackling(sink, rnd, s, o);
      break;
    case 'strobe':
      sphere(sink, rnd, s.t, o, r, 90, { life: 4.6, drag: 2.3, gravity: 0.22, size: 1.7, first: s.first, last: COLORS.white, twinkle: 7 });
      break;
    case 'crossette':
      crossette(sink, rnd, s, o);
      break;
    case 'pistil':
      sphere(sink, rnd, s.t, o, r, Math.round(60 + r * 1.2), { life: 2.6, drag: 1.9, gravity: 0.3, size: 1.7, first: s.first, last: s.first });
      sphere(sink, rnd, s.t, o, r * 0.45, 40, { life: 2.8, drag: 1.9, gravity: 0.3, size: 1.8, first: s.last, last: s.last });
      break;
    case 'heart':
      heart(sink, rnd, s, o);
      break;
    case 'spider':
      // Few, fast and straight: long thin legs that hang for a moment.
      sphere(sink, rnd, s.t, o, r * 1.25, 26, { life: 2.2, drag: 2.8, gravity: 0.12, size: 1.5, first: s.first, last: s.last, trail: { count: 14, life: 1.3, size: 1, color: s.first } });
      break;
    case 'dahlia':
      sphere(sink, rnd, s.t, o, r, 30, { life: 3, drag: 1.8, gravity: 0.3, size: 3.2, first: s.first, last: s.last, trail: { count: 3, life: 0.5, size: 1.3, color: s.last } });
      break;
    case 'confetti':
      confetti(sink, rnd, s, o);
      break;
    case 'fish':
      fish(sink, rnd, s, o);
      break;
    case 'horsetail':
      // Hardly thrown out at all: it falls as one long tail.
      sphere(sink, rnd, s.t, o, r * 0.35, 46, { life: 4.6, drag: 1.1, gravity: 1, size: 1.5, first: s.first, last: COLORS.amber, trail: { count: 12, life: 1.7, size: 1, color: s.first } });
      break;
    case 'smiley':
      smiley(sink, rnd, s, o);
      break;
    case 'salute':
      sphere(sink, rnd, s.t, o, r, 40, { life: 0.7, drag: 3, gravity: 0.2, size: 1.6, first: COLORS.white, last: COLORS.silver, twinkle: 18 });
      break;
  }
}

/** How long a shell climbs to `height`. */
export const climbSec = (height: number): number => 1.5 + height / 75;

/** The shell on its way up from the ground, arriving at `to` when it bursts at `t`. */
export function rocket(sink: SparkSink, rnd: Rnd, t: number, fromX: number, to: readonly number[]): void {
  const climb = climbSec(to[1]!);
  const drag = 0.35;
  const gravity = 1;
  const o = [fromX, 0, to[2]!];
  // The first speed that brings it there in that time.
  const fall = (-GRAVITY * gravity) / drag;
  const e = (1 - Math.exp(-drag * climb)) / drag;
  const v = [(to[0]! - o[0]!) / e, fall + (to[1]! - fall * climb) / e, 0];
  star(sink, rnd, o, v, t - climb, { life: climb / 1.0, drag, gravity, size: 1.1, first: COLORS.gold, last: COLORS.amber, trail: { count: 12, life: 0.5, size: 0.8, color: COLORS.amber } });
}

/**
 * A screamer: a rocket that spins its way up, drawing a corkscrew of sparks from the ground to `height` in
 * `seconds`, and goes out in a small crackle. Its whistle is the show's to play.
 */
export function spinner(sink: SparkSink, rnd: Rnd, t: number, x: number, z: number, height: number, seconds: number, color: Rgb, lean = 0): void {
  const count = Math.round(seconds * 70);
  const turns = seconds * 3.2;
  const start = rnd() * Math.PI * 2;
  for (let i = 0; i < count; i++) {
    const u = i / count;
    // Fast off the ground, slower towards the top.
    const up = 1 - (1 - u) * (1 - u);
    const a = start + u * turns * Math.PI * 2;
    const wide = 1.5 + 5 * u;
    sink.put(
      x + lean * height * up + Math.cos(a) * wide, height * up, z + Math.sin(a) * wide,
      Math.cos(a) * 7, -2, Math.sin(a) * 7,
      t + u * seconds, 0.55 + 0.5 * rnd(), 2, 0.5, 1.4, color[0], color[1], color[2], 1, 0.6, 0.2, rnd() < 0.2 ? 20 : 0,
    );
  }
  const top = [x + lean * height, height, z];
  flash(sink, t + seconds, top, 14, color, 0.5);
  for (let i = 0; i < 40; i++) {
    const d = anyWay(rnd);
    sink.put(top[0]!, top[1]!, top[2]!, d[0]! * 26, d[1]! * 26, d[2]! * 26, t + seconds, 0.5 + rnd() * 0.6, 2.6, 0.4, 1.4, 1, 1, 0.9, color[0], color[1], color[2], 22);
  }
}

/** A wheel of fire in the sky, facing the players: two jets that chase each other round for `seconds`. */
export function wheel(sink: SparkSink, rnd: Rnd, t: number, x: number, y: number, z: number, radius: number, seconds: number, first: Rgb, last: Rgb): void {
  const count = Math.round(seconds * 150);
  const way = rnd() < 0.5 ? 1 : -1;
  for (let i = 0; i < count; i++) {
    const u = i / count;
    // Slow to start, then faster and faster.
    const a = way * (u * 1.2 + u * u * 4) * seconds * 2.2 + (i % 2) * Math.PI;
    const cx = Math.cos(a);
    const cy = Math.sin(a);
    const c = i % 2 ? last : first;
    const throwOff = 16 + 8 * rnd();
    sink.put(
      x + cx * radius, y + cy * radius, z,
      -cy * way * -throwOff + cx * 4, cx * way * -throwOff + cy * 4, (rnd() - 0.5) * 3,
      t + u * seconds, 0.5 + 0.4 * rnd(), 2.2, 0.4, 1.5, c[0], c[1], c[2], 1, 0.7, 0.3, 0,
    );
  }
}

/** A fan of comets thrown up from the ground, all at once. */
export function mine(sink: SparkSink, rnd: Rnd, t: number, x: number, z: number, height: number, first: Rgb, last: Rgb): void {
  const o = [x, 0, z];
  flash(sink, t, o, 16, first, 0.35);
  for (let i = 0; i < 36; i++) {
    const lean = 0.38 * Math.sqrt(rnd());
    const around = rnd() * Math.PI * 2;
    const v = height * 1.3 * (0.55 + 0.5 * rnd());
    speed[0] = Math.sin(lean) * Math.cos(around) * v;
    speed[1] = Math.cos(lean) * v;
    speed[2] = Math.sin(lean) * Math.sin(around) * v;
    star(sink, rnd, o, speed, t, { life: 2.1, drag: 1.3, gravity: 0.55, size: 1.6, first, last, trail: { count: 4, life: 0.5, size: 0.9, color: first } });
  }
}

/** A single thick comet from the ground, leaning by `lean` (radians, to the right). */
export function comet(sink: SparkSink, rnd: Rnd, t: number, x: number, z: number, lean: number, height: number, color: Rgb): void {
  const v = height * 1.05;
  star(sink, rnd, [x, 0, z], [Math.sin(lean) * v, Math.cos(lean) * v, 0], t, { life: 2.7, drag: 0.8, gravity: 0.9, size: 2.4, first: color, last: COLORS.amber, trail: { count: 26, life: 1, size: 1.3, color } });
}

/** A fountain of sparks on the ground, for `seconds`. */
export function fountain(sink: SparkSink, rnd: Rnd, t: number, x: number, z: number, seconds: number, first: Rgb, last: Rgb): void {
  const count = Math.round(seconds * 55);
  for (let i = 0; i < count; i++) {
    const lean = 0.2 * Math.sqrt(rnd());
    const around = rnd() * Math.PI * 2;
    const v = 30 + 14 * rnd();
    sink.put(
      x, 0, z, Math.sin(lean) * Math.cos(around) * v, Math.cos(lean) * v, Math.sin(lean) * Math.sin(around) * v,
      t + (i / count) * seconds, 1.7 + 0.8 * rnd(), 0.7, 1, 1.1, first[0], first[1], first[2], last[0], last[1], last[2], rnd() < 0.25 ? 14 : 0,
    );
  }
}

/** Five columns by seven rows, a row per number, the left column the highest bit. */
const DIGITS: Readonly<Record<string, readonly number[]>> = {
  '0': [0b01110, 0b10001, 0b10001, 0b10001, 0b10001, 0b10001, 0b01110],
  '1': [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110],
  '2': [0b01110, 0b10001, 0b00001, 0b00010, 0b00100, 0b01000, 0b11111],
  '3': [0b11110, 0b00001, 0b00001, 0b01110, 0b00001, 0b00001, 0b11110],
  '4': [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010],
  '5': [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110],
  '6': [0b00110, 0b01000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110],
  '7': [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000],
  '8': [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110],
  '9': [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00010, 0b01100],
};

/**
 * Digits written in the sky, facing the players: one shell per digit, whose stars fly out to the digit's dots,
 * stay there in gold and then glitter. `height` is a digit's height in metres; `x`, `y` the middle of the row.
 */
export function numerals(sink: SparkSink, rnd: Rnd, t: number, text: string, x: number, y: number, z: number, height: number): void {
  const cell = height / 7;
  const drag = 2.4;
  const hold = 4.4;
  const width = text.length * 6 - 1;
  [...text].forEach((digit, n) => {
    const rows = DIGITS[digit];
    if (!rows) return;
    const o = [x + (n * 6 + 2 - (width - 1) / 2) * cell, y, z];
    flash(sink, t, o, height * 0.6, COLORS.gold, 0.3);
    rows.forEach((bits, row) => {
      for (let col = 0; col < 5; col++) {
        if (!(bits & (1 << (4 - col)))) continue;
        for (let dot = 0; dot < 4; dot++) {
          const dx = (col - 2 + (rnd() - 0.5) * 0.5) * cell;
          const dy = (3 - row + (rnd() - 0.5) * 0.5) * cell;
          sink.put(o[0]!, o[1]!, o[2]!, dx * drag, dy * drag, (rnd() - 0.5) * 2, t, hold, drag, 0.02, 2.7, 1, 0.8, 0.35, 1, 0.7, 0.25, 0);
          // What takes its place when it has gone out: glitter that sinks slowly.
          sink.put(o[0]! + dx, o[1]! + dy - 0.5, o[2]!, 0, 0, 0, t + hold - 0.5, 2.6 + rnd(), 1.5, 0.12, 2, 1, 0.85, 0.5, 0.8, 0.9, 1, 9);
        }
      }
    });
  });
}
