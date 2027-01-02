import { describe, expect, it } from 'vitest';
import { ACTOR_RETELL_MS, Puppets, angleBetween, lookRotation } from '../../world/puppets/puppets.ts';
import { EyeContact } from './eyeContact.ts';
import type { QuatTuple, Vec3Tuple } from '../../protocol/packets.ts';
import type { WorldActorMessage } from '../../world/types.ts';

/** This side's puppets, the friend's page that is told of them, and what was sent. */
function room() {
  const sent: WorldActorMessage[] = [];
  const friend: Puppets = new Puppets({ send: () => undefined });
  const mine = new Puppets({
    send: (m) => {
      sent.push(m);
      friend.handleMessage(JSON.parse(JSON.stringify(m)));
    },
  });
  return { mine, friend, sent, eyes: new EyeContact(mine) };
}

const EYES: Vec3Tuple = [0, 1.5, 0];
/** How far the puppet's look is from straight at `at`, in radians. */
const off = (puppets: Puppets, id: string, at: Vec3Tuple): number => {
  const a = puppets.get(id)!;
  return angleBetween(a.rot, lookRotation([at[0] - a.pos[0], at[1] - a.pos[1], at[2] - a.pos[2]])!);
};

describe('eye contact', () => {
  /** Frames at 60 a second; `held` says each frame which body the player speaks to and where their head is. */
  function run(r: ReturnType<typeof room>, seconds: number, held: (t: number) => { body: string | null; head: Vec3Tuple }, fromMs = 0): number {
    const frames = Math.round(seconds * 60);
    for (let i = 1; i <= frames; i++) {
      const { body, head } = held(i / 60);
      r.eyes.update(body, head);
      r.mine.update(1 / 60, fromMs + (i * 1000) / 60);
      r.friend.update(1 / 60, fromMs + (i * 1000) / 60);
    }
    return fromMs + seconds * 1000;
  }
  const still = (body: string | null, head: Vec3Tuple = [2, 1.7, 0]) => () => ({ body, head });

  it('turns the body\'s head to the player\'s while they hold, follows it, and the friend sees that', () => {
    const r = room();
    r.mine.spawn({ id: 'body', pos: EYES, agent: true });
    const before = r.mine.get('body')!.rot;
    // The player stands to its right, their head higher than its own, and walks on while they speak.
    let ms = run(r, 1.5, still('body'));
    expect(r.eyes.with).toBe('body');
    expect(r.mine.gazing('body')).toBe(true);
    expect(off(r.mine, 'body', [2, 1.7, 0])).toBeLessThan(0.02);
    expect(angleBetween(r.mine.get('body')!.rot, before)).toBeGreaterThan(1.4);
    let head: Vec3Tuple = [2, 1.7, 0];
    ms = run(r, 2, (t) => ({ body: 'body', head: (head = [2 - t, 1.7 - 0.3 * t, 1.5 * t]) }), ms);
    expect(off(r.mine, 'body', head)).toBeLessThan(0.05);
    // It stays where it stands: only the head turns.
    expect(r.mine.get('body')!.pos).toEqual(EYES);
    expect(angleBetween(r.friend.shown()[0].actor.rot, r.mine.get('body')!.rot)).toBeLessThan(0.1);
    // Nothing new goes to the friend: the puppet as it is always told, which a page of the build before reads too.
    expect(r.sent.length).toBeGreaterThan(10);
    for (const m of r.sent) expect(Object.keys(m).sort()).toEqual(['agent', 'id', 'name', 'pos', 'rot', 'state', 'type']);
    expect(new Set(r.sent.map((m) => m.type))).toEqual(new Set(['world_actor']));
  });

  it('goes back to how it stood when the player lets go', () => {
    const r = room();
    r.mine.spawn({ id: 'body', pos: EYES, look_at: [0, 1.2, -3], agent: true });
    const before = r.mine.get('body')!.rot;
    const ms = run(r, 1.5, still('body'));
    run(r, 1.5, still(null), ms);
    expect(r.eyes.with).toBeNull();
    expect(r.mine.gazing('body')).toBe(false);
    expect(r.mine.get('body')!.rot).toEqual(before);
    expect(angleBetween(r.friend.shown()[0].actor.rot, before)).toBeLessThan(0.05);
  });

  it('keeps the look it was told before and during, and turns to that after', () => {
    const r = room();
    r.mine.spawn({ id: 'body', pos: EYES, agent: true });
    // An agent's look that is still under way when the button goes down,
    r.mine.lookAt('body', [-3, 1.5, 0]);
    let ms = run(r, 0.1, still(null));
    ms = run(r, 1.5, still('body'), ms);
    expect(off(r.mine, 'body', [2, 1.7, 0])).toBeLessThan(0.02);
    ms = run(r, 1.5, still(null), ms);
    expect(off(r.mine, 'body', [-3, 1.5, 0])).toBeLessThan(0.02);
    // and one that comes while it is held: not seen until the player lets go, and not lost.
    ms = run(r, 1, still('body'), ms);
    r.mine.lookAt('body', [0, 1.5, 3]);
    ms = run(r, 1.5, still('body'), ms);
    expect(off(r.mine, 'body', [2, 1.7, 0])).toBeLessThan(0.02);
    run(r, 1.5, still(null), ms);
    expect(off(r.mine, 'body', [0, 1.5, 3])).toBeLessThan(0.02);
  });

  it('lies over a script that puts the puppet every tick, and a move, without ending either', async () => {
    const r = room();
    r.mine.spawn({ id: 'body', pos: EYES, agent: true });
    const turned: QuatTuple = [0, 1, 0, 0];
    const head: Vec3Tuple = [2, 1.7, -1];
    let ms = run(r, 1, (t) => {
      // As a behavior that follows something does: a place and a turn, every frame.
      r.mine.setPose('body', [0, 1.5, -t], turned);
      return { body: 'body', head };
    });
    expect(r.mine.get('body')!.pos[2]).toBeCloseTo(-1, 5);
    expect(off(r.mine, 'body', head)).toBeLessThan(0.02);
    // A place without a turn keeps the turn that lies under, not the one that is shown.
    r.mine.setPose('body', [0, 1.5, -1]);
    ms = run(r, 1.5, still(null), ms);
    expect(r.mine.get('body')!.rot).toEqual(turned);

    const moving = r.mine.moveTo('body', [0, 1.5, 1], 2);
    ms = run(r, 1.5, still('body', [3, 1.5, 0]), ms);
    expect(await moving).toEqual({ pos: [0, 1.5, 1], arrived: true });
    expect(off(r.mine, 'body', [3, 1.5, 0])).toBeLessThan(0.02);
    run(r, 1.5, still(null), ms);
    // Turned the way it went, as a move leaves it.
    expect(off(r.mine, 'body', [0, 1.5, 9])).toBeLessThan(0.02);
  });

  it('turns back from wherever its head is when the button is let go in the middle of the turn', () => {
    const r = room();
    r.mine.spawn({ id: 'body', pos: EYES, agent: true });
    const before = r.mine.get('body')!.rot;
    // Behind it: more than a quarter of a second's turn away.
    let ms = run(r, 0.25, still('body', [0.5, 1.5, 3]));
    const mid = r.mine.get('body')!.rot;
    expect(angleBetween(mid, before)).toBeGreaterThan(0.5);
    expect(off(r.mine, 'body', [0.5, 1.5, 3])).toBeGreaterThan(0.5);
    ms = run(r, 0.1, still(null), ms);
    // On its way back, not on.
    expect(angleBetween(r.mine.get('body')!.rot, before)).toBeLessThan(angleBetween(mid, before));
    ms = run(r, 1, still(null), ms);
    expect(r.mine.get('body')!.rot).toEqual(before);
    // Pressed again while it turns back: it turns to the player from there.
    ms = run(r, 0.3, still('body', [0.5, 1.5, 3]), ms);
    ms = run(r, 0.1, still(null), ms);
    run(r, 1.5, still('body', [0.5, 1.5, 3]), ms);
    expect(off(r.mine, 'body', [0.5, 1.5, 3])).toBeLessThan(0.02);
  });

  it('ends when the body is taken away or the player turns to another agent, and leaves other puppets be', () => {
    const r = room();
    r.mine.spawn({ id: 'body', pos: EYES, agent: true });
    r.mine.spawn({ id: 'other', pos: [1, 1.5, -1], agent: true });
    r.mine.spawn({ id: 'loose', pos: [-1, 1.5, -1] });
    const [otherBefore, looseBefore] = [r.mine.get('other')!.rot, r.mine.get('loose')!.rot];
    const bodyBefore = r.mine.get('body')!.rot;
    let ms = run(r, 1, still('body'));
    expect(r.mine.get('other')!.rot).toBe(otherBefore);
    expect(r.mine.get('loose')!.rot).toBe(looseBefore);
    // Still held, but now it is the other one that is spoken to.
    ms = run(r, 1.5, still('other'), ms);
    expect(r.eyes.with).toBe('other');
    expect(r.mine.get('body')!.rot).toEqual(bodyBefore);
    expect(off(r.mine, 'other', [2, 1.7, 0])).toBeLessThan(0.02);
    // Its agent goes, and the body with it, while the button is down: nothing is left to look.
    r.mine.remove('other');
    ms = run(r, 0.5, still('other'), ms);
    expect(r.eyes.with).toBeNull();
    expect(r.friend.shown().map((s) => s.actor.id)).toEqual(['body', 'loose']);
    // An agent without a body, and a puppet of the friend's: nothing happens.
    run(r, 0.5, still(null), ms);
    expect(r.mine.setGaze('nobody', [0, 1, 0])).toBe(false);
    expect(r.mine.get('loose')!.rot).toBe(looseBefore);
  });

  it('holds for as long as the button does, and tells the friend nothing new while nothing moves', () => {
    const r = room();
    r.mine.spawn({ id: 'body', pos: EYES, agent: true });
    const before = r.mine.get('body')!.rot;
    let ms = run(r, 2, still('body'));
    const told = r.sent.length;
    // Ten minutes, the player's head never quite still.
    ms = run(r, 600, (t) => ({ body: 'body', head: [2 + 0.0005 * Math.sin(t * 7), 1.7, 0] }), ms);
    expect(off(r.mine, 'body', [2, 1.7, 0])).toBeLessThan(0.02);
    // Only what every unchanging puppet is told again (`ACTOR_RETELL_MS`), and the same each time.
    expect(r.sent.length - told).toBeLessThanOrEqual(600_000 / ACTOR_RETELL_MS);
    for (const again of r.sent.slice(told)) expect(again).toEqual(r.sent[told - 1]);
    run(r, 1.5, still(null), ms);
    expect(r.mine.get('body')!.rot).toEqual(before);
  });

  it('looks at the one who called last, were two ever to call for the same body', () => {
    const r = room();
    r.mine.spawn({ id: 'body', pos: EYES, agent: true });
    const second = new EyeContact(r.mine);
    const [a, b]: Vec3Tuple[] = [[2, 1.7, 0], [-2, 1.7, 0]];
    let ms = run(r, 1.5, (() => {
      second.update('body', b);
      return { body: 'body', head: a };
    }));
    expect(off(r.mine, 'body', a)).toBeLessThan(0.02);
    // The first lets go: that ends it for the body, until the other says again where they are, the frame after.
    r.eyes.update(null, a);
    for (let i = 1; i <= 90; i++) {
      second.update('body', b);
      r.mine.update(1 / 60, (ms += 1000 / 60));
    }
    expect(off(r.mine, 'body', b)).toBeLessThan(0.02);
  });

  it('is not thrown by a head where its own eyes are, or by a place that is no place', () => {
    const r = room();
    r.mine.spawn({ id: 'body', pos: EYES, agent: true });
    const before = r.mine.get('body')!.rot;
    run(r, 0.5, still('body', EYES));
    expect(r.mine.get('body')!.rot).toEqual(before);
    r.mine.setGaze('body', [NaN, 1, 0]);
    run(r, 0.5, still(null));
    expect(r.mine.get('body')!.rot).toEqual(before);
  });
});
