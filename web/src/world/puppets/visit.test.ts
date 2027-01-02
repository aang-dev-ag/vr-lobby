import { describe, expect, it } from 'vitest';
import type { PuppetVoice } from '../types.ts';
import { Puppets } from './puppets.ts';
import { besideOf, createVisitOps, NEAR_ENOUGH_M, TALK_DISTANCE_M } from './visit.ts';

const flat = (a: readonly number[], b: readonly number[]): number => Math.hypot(a[0]! - b[0]!, a[2]! - b[2]!);

/** Two agents 6 m apart. Waiting lets the room go on, a frame at a time. */
function room(voice: () => PuppetVoice = () => 'silent') {
  const puppets = new Puppets({ send: () => {} });
  puppets.spawn({ id: 'p1', name: 'Scout', pos: [0, 1.4, 0], agent: true });
  puppets.spawn({ id: 'p2', name: 'Builder', pos: [6, 1.6, 0], agent: true });
  let ms = 0;
  const frames = setInterval(() => puppets.update(0.05, (ms += 50)), 0);
  const ops = createVisitOps({
    puppets,
    bodyOf: (convo) => ({ c1: 'p1', c2: 'p2' })[convo],
    heads: () => [[0, 1.5, 3]],
    voiceOf: voice,
    wait: async (time) => {
      const until = ms + time;
      while (ms < until) await new Promise((done) => setTimeout(done, 0));
    },
  });
  return { puppets, ops, stop: () => clearInterval(frames) };
}

/** How far to the side of `to` a puppet looks, in radians. */
const aside = ({ pos, rot: [x, y, z, w] }: { pos: readonly number[]; rot: readonly number[] }, to: readonly number[]): number => {
  const ahead = [-2 * (x! * z! + w! * y!), -(1 - 2 * (x! * x! + y! * y!))];
  const way = [to[0]! - pos[0]!, to[2]! - pos[2]!];
  return Math.acos(Math.min(1, (ahead[0]! * way[0]! + ahead[1]! * way[1]!) / Math.hypot(...ahead) / Math.hypot(...way)));
};

describe('a place to talk', () => {
  it('is on the near side of the other, and beside it where somebody stands there', () => {
    expect(besideOf([0, 1.4, 0], [6, 1.6, 0], [], [])).toEqual([6 - TALK_DISTANCE_M, 1.4, expect.closeTo(0)]);
    const taken = [6 - TALK_DISTANCE_M, 1.5, 0];
    const beside = besideOf([0, 1.4, 0], [6, 1.6, 0], [], [taken]);
    expect(flat(beside, taken)).toBeGreaterThan(0.6);
    expect(flat(beside, [6, 1.6, 0])).toBeCloseTo(TALK_DISTANCE_M);
  });
});

describe('an agent that goes to another to talk', () => {
  it('walks up to it, and the two face each other', async () => {
    const { puppets, ops, stop } = room();
    expect(await ops.persona_visit({ convo: 'c1', to: { convo: 'c2' } })).toEqual({ together: true });
    await new Promise((done) => setTimeout(done, 100));
    stop();
    const [one, other] = [puppets.get('p1')!, puppets.get('p2')!];
    expect(flat(one.pos, other.pos)).toBeLessThan(NEAR_ENOUGH_M.max);
    expect(other.pos).toEqual([6, 1.6, 0]);
    expect(aside(one, other.pos)).toBeLessThan(0.1);
    expect(aside(other, one.pos)).toBeLessThan(0.1);
    // The answer comes from where it stands.
    const before = other.pos;
    await ops.persona_visit({ convo: 'c2', to: { convo: 'c1' } });
    expect(puppets.get('p2')!.pos).toEqual(before);
  });

  it('lets the other finish speaking first', async () => {
    let left = 5;
    const { ops, stop } = room(() => (left-- > 0 ? 'speaking' : 'silent'));
    await ops.persona_listen({ convo: 'c1', to: { convo: 'c2' } });
    stop();
    expect(left).toBeLessThan(0);
  });

  it('stays where it is when the other has no body', async () => {
    const { puppets, ops, stop } = room();
    expect(await ops.persona_visit({ convo: 'c1', to: { friend: 'Nobody' } })).toEqual({ together: false });
    stop();
    expect(puppets.get('p1')!.pos).toEqual([0, 1.4, 0]);
  });
});
