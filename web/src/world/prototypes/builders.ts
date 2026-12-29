import type { Vec3Tuple } from '../../protocol/packets.ts';
import type { EntitySpec } from '../types.ts';

/**
 * Objects to try out: a few plain things made of ordinary entities, so that physics, grabbing and the
 * sharing with the friend are what they are for anything else in the room. `at` is the point a thing
 * stands on, the middle of its underside: what goes on a table is put at the table's height.
 *
 * Like the window components, their arguments only ever grow at the end (docs/COMMON-UI.md §5.2).
 */

export const PROTOTYPE_TAG = 'proto';
export const TABLE_HEIGHT_M = 0.75;

const clamp = (n: number | undefined, or: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n === undefined || !Number.isFinite(n) ? or : n));
const colour = (c: string | undefined, or: string): string => (c && /^#[0-9a-fA-F]{6}$/.test(c) ? c.toLowerCase() : or);
const above = (at: Vec3Tuple, x: number, y: number, z: number): Vec3Tuple => [at[0] + x, at[1] + y, at[2] + z];

/** Alternating with the first, so that one block of a stack can be told from the next. */
function shade(hex: string): string {
  const n = Number.parseInt(hex.slice(1), 16);
  const part = (shift: number): string => Math.round(((n >> shift) & 255) * 0.65).toString(16).padStart(2, '0');
  return `#${part(16)}${part(8)}${part(0)}`;
}

export function ball(at: Vec3Tuple, color?: string, radius?: number): EntitySpec[] {
  const r = clamp(radius, 0.06, 0.02, 0.5);
  return [
    {
      pos: above(at, 0, r, 0),
      shape: { kind: 'sphere', size: [r] },
      material: { color: colour(color, '#ef4444'), roughness: 0.5 },
      body: { type: 'dynamic', mass: 0.3, restitution: 0.8 },
      grabbable: true,
    },
  ];
}

export function block(at: Vec3Tuple, color?: string, size?: number): EntitySpec[] {
  const s = clamp(size, 0.1, 0.02, 1);
  return [
    {
      pos: above(at, 0, s / 2, 0),
      shape: { kind: 'box', size: [s, s, s] },
      material: { color: colour(color, '#3b82f6'), roughness: 0.7 },
      body: { type: 'dynamic', mass: 0.3, friction: 0.8 },
      grabbable: true,
    },
  ];
}

export function table(at: Vec3Tuple, width?: number, color?: string): EntitySpec[] {
  const w = clamp(width, 0.8, 0.3, 2);
  const d = w * 0.65;
  const top = 0.04;
  const leg = TABLE_HEIGHT_M - top;
  const material = { color: colour(color, '#8b5a2b'), roughness: 0.8 };
  const part = (pos: Vec3Tuple, size: number[]): EntitySpec => ({ pos, shape: { kind: 'box', size }, material, body: { type: 'fixed' } });
  return [
    part(above(at, 0, TABLE_HEIGHT_M - top / 2, 0), [w, top, d]),
    ...[-1, 1].flatMap((x) => [-1, 1].map((z) => part(above(at, x * (w / 2 - 0.05), leg / 2, z * (d / 2 - 0.05)), [0.05, leg, 0.05]))),
  ];
}

export function tower(at: Vec3Tuple, blocks?: number, color?: string): EntitySpec[] {
  const n = Math.round(clamp(blocks, 5, 1, 12));
  const first = colour(color, '#f59e0b');
  const colors = [first, shade(first)];
  const size = 0.08;
  return Array.from({ length: n }, (_, i) => ({
    pos: above(at, 0, size / 2 + i * size, 0),
    shape: { kind: 'box' as const, size: [size, size, size] },
    material: { color: colors[i % 2]!, roughness: 0.7 },
    body: { type: 'dynamic' as const, mass: 0.2, friction: 0.8, restitution: 0.1 },
    grabbable: true,
  }));
}

/** In a row from left to right: push the first and they fall one after the other. */
export function dominoes(at: Vec3Tuple, count?: number, color?: string): EntitySpec[] {
  const n = Math.round(clamp(count, 10, 2, 30));
  const material = { color: colour(color, '#e2e8f0'), roughness: 0.6 };
  const step = 0.065;
  return Array.from({ length: n }, (_, i) => ({
    pos: above(at, (i - (n - 1) / 2) * step, 0.06, 0),
    shape: { kind: 'box' as const, size: [0.016, 0.12, 0.06] },
    material,
    body: { type: 'dynamic' as const, mass: 0.08, friction: 0.6 },
    grabbable: true,
  }));
}

/** Skittles in a triangle, its point towards the players (+z). */
export function pins(at: Vec3Tuple, rows?: number, color?: string): EntitySpec[] {
  const n = Math.round(clamp(rows, 3, 1, 5));
  const material = { color: colour(color, '#f8fafc'), roughness: 0.4 };
  const gap = 0.11;
  return Array.from({ length: n }, (_, row) =>
    Array.from({ length: row + 1 }, (_, i) => ({
      pos: above(at, (i - row / 2) * gap, 0.09, -row * gap),
      shape: { kind: 'cylinder' as const, size: [0.028, 0.18] },
      material,
      body: { type: 'dynamic' as const, mass: 0.12, friction: 0.6 },
      grabbable: true,
    })),
  ).flat();
}

export function lamp(at: Vec3Tuple, color?: string): EntitySpec[] {
  const glow = colour(color, '#fde68a');
  const metal = { color: '#334155', metalness: 0.6, roughness: 0.4 };
  return [
    { pos: above(at, 0, 0.012, 0), shape: { kind: 'cylinder', size: [0.07, 0.024] }, material: metal, body: { type: 'fixed' } },
    { pos: above(at, 0, 0.174, 0), shape: { kind: 'cylinder', size: [0.01, 0.3] }, material: metal },
    { pos: above(at, 0, 0.37, 0), shape: { kind: 'sphere', size: [0.06] }, material: { color: glow, emissive: glow } },
  ];
}

/** A post with words above it. */
export function sign(at: Vec3Tuple, text: string, color?: string): EntitySpec[] {
  const height = 0.9;
  return [
    {
      pos: above(at, 0, height / 2, 0),
      shape: { kind: 'cylinder', size: [0.022, height] },
      material: { color: '#475569', roughness: 0.7 },
      body: { type: 'fixed' },
      label: { text: text.slice(0, 200) || 'Sign', size: 0.08, color: colour(color, '#eaf3fc') },
    },
  ];
}
