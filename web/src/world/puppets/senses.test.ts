import { describe, expect, it } from 'vitest';
import type { QuatTuple, Vec3Tuple } from '../../protocol/packets.ts';
import { facing, nearestPass, Senses, sight, type SensedThing, type SenseInput } from './senses.ts';

/** Turned by `deg` to its left about the vertical, as three.js turns. */
const turned = (deg: number): QuatTuple => [0, Math.sin((deg * Math.PI) / 360), 0, Math.cos((deg * Math.PI) / 360)];
const thing = (id: string, pos: Vec3Tuple, more: Partial<SensedThing> = {}): SensedThing => ({ id, pos, grabbable: true, dynamic: true, ...more });
const puppet = (things: SensedThing[], more: Partial<SenseInput> = {}): SenseInput => ({
  pos: [0, 1.4, 0], rot: [0, 0, 0, 1], shoulders: [0, 1.2, 0], reach: 0.7, holding: [], things, gravity: 9.81, ...more,
});

describe('what a puppet perceives', () => {
  it('knows which way a puppet faces', () => {
    expect(facing([0, 0, 0, 1])).toEqual([0, -1]);
    const [x, z] = facing(turned(90));
    expect(x).toBeCloseTo(-1);
    expect(z).toBeCloseTo(0);
  });

  it('says how far a thing is and how far to the side', () => {
    const eyes: Vec3Tuple = [0, 1.4, 0];
    expect(sight(eyes, [0, -1], [0, 1.4, -2])).toEqual({ dist: 2, bearing: 0 });
    expect(sight(eyes, [0, -1], [1, 1.4, 0])).toEqual({ dist: 1, bearing: 90 });
    expect(sight(eyes, [0, -1], [-1, 1.4, 0])).toEqual({ dist: 1, bearing: -90 });
    expect(Math.abs(sight(eyes, [0, -1], [0, 1.4, 3]).bearing)).toBe(180);
    // Facing its left, what was to the left is ahead.
    expect(sight(eyes, facing(turned(90)), [-1, 1.4, 0]).bearing).toBe(0);
    // Straight above: no side to speak of.
    expect(sight(eyes, [0, -1], [0, 3, 0])).toEqual({ dist: 1.6, bearing: 0 });
  });

  it('lists what is near, the nearest first, and leaves out what it holds and what is far', () => {
    const senses = new Senses();
    const things = [thing('far', [0, 1, -8]), thing('ball', [0.3, 1.2, -0.4], { tags: ['toy'] }), thing('wall', [0, 1, -2], { grabbable: false, dynamic: false }), thing('held', [0.2, 1, 0])];
    const seen = senses.things(puppet(things, { holding: ['held'] }));
    expect(seen.more).toBe(0);
    expect(seen.things.map((t) => t.id)).toEqual(['ball', 'wall']);
    expect(seen.things[0]).toMatchObject({ id: 'ball', pos: [0.3, 1.2, -0.4], tags: ['toy'], grabbable: true, in_reach: true, bearing: 37 });
    expect(seen.things[0]).not.toHaveProperty('vel');
    expect(seen.things[1]).toMatchObject({ id: 'wall', in_reach: false, bearing: 0 });
    expect(seen.things[1]).not.toHaveProperty('grabbable');
    expect(senses.things(puppet(things), { radius: 50, tag: 'toy' }).things.map((t) => t.id)).toEqual(['ball']);
    expect(senses.things(puppet(things), { radius: 50, max: 2 })).toMatchObject({ things: [{ id: 'held' }, { id: 'ball' }], more: 2 });
    expect(() => senses.things(puppet(things), { radius: -1 })).toThrow(/radius/);
    expect(() => senses.things(puppet(things), { tag: 5 })).toThrow(/tag/);
  });

  it('knows how things move once it has watched for two frames, and stops watching when nobody asks', async () => {
    const senses = new Senses();
    const ball = thing('ball', [0, 1.2, -3]);
    let answered = false;
    const asked = senses.ready().then(() => (answered = true));
    senses.track([ball], 0.1, 0);
    await Promise.resolve();
    expect(answered).toBe(false);
    ball.pos = [0, 1.2, -2.8];
    senses.track([ball], 0.1, 100);
    await asked;
    const [seen] = senses.things(puppet([ball])).things;
    expect(seen.vel).toEqual([0, 0, 2]);
    expect(seen.speed).toBe(2);
    // While it is watching, the next question is answered at once.
    let again = false;
    void senses.ready().then(() => (again = true));
    await Promise.resolve();
    expect(again).toBe(true);
    // Nobody asked for a while: it forgets, and the next one waits again.
    senses.track([ball], 0.1, 10_000);
    expect(senses.things(puppet([ball])).things[0]).not.toHaveProperty('vel');
    let late = false;
    const waits = senses.ready().then(() => (late = true));
    await Promise.resolve();
    expect(late).toBe(false);
    // With no frame to come, as on a page in the background, it answers without speeds.
    await waits;
    expect(senses.things(puppet([ball])).things[0]).not.toHaveProperty('vel');
  });

  it('says where a thing that flies comes nearest, and whether a hand gets there', () => {
    // Thrown level at 4 m/s from 3 m ahead, at shoulder height: it drops as it comes.
    const pass = nearestPass([0, 1.6, -3], [0, 2.5, 4], [0, 1.2, 0], 9.81);
    expect(pass.in_s).toBeGreaterThan(0.5);
    expect(pass.in_s).toBeLessThan(0.9);
    expect(pass.dist).toBeLessThan(0.7);
    // One that falls short is followed to the floor and no further.
    expect(nearestPass([0, 1, -5], [0, 0, 2], [0, 1.2, 0], 9.81).at[1]).toBeGreaterThan(0);

    const senses = new Senses();
    const ball = thing('ball', [0, 1.6, -3.4]);
    const held = thing('bat', [1, 1.2, -1], { held_by: { player: 'friend' } });
    void senses.ready();
    senses.track([ball, held], 0.1, 0);
    ball.pos = [0, 1.85, -3];
    held.pos = [1, 1.2, -0.8];
    senses.track([ball, held], 0.1, 100);
    const seen = senses.things(puppet([ball, held]), { radius: 5 }).things;
    expect(seen.find((t) => t.id === 'ball')!.nearest).toMatchObject({ in_reach: true });
    // What somebody carries moves, and is not said to fly.
    expect(seen.find((t) => t.id === 'bat')).toMatchObject({ held_by: { player: 'friend' }, speed: 2 });
    expect(seen.find((t) => t.id === 'bat')).not.toHaveProperty('nearest');
  });
});
