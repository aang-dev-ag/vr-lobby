import { describe, expect, it, vi } from 'vitest';
import { angleBetween, lookRotation, Puppets } from './puppets.ts';
import { createPuppetActions } from './puppetOps.ts';

function setup() {
  const puppets = new Puppets({ send: () => {} });
  const ways = createPuppetActions({
    puppets,
    bodies: { dismiss: () => {} },
    bodyOf: () => undefined,
    players: () => ({ local: { name: 'A', head: { pos: [0, 1.5, 0], rot: [0, 0, 0, 1] } }, remote: null }),
    entity: () => null,
    senses: { ready: async () => {}, things: () => ({ things: [] }) as never },
    things: () => [],
    gravity: () => 9.81,
  });
  return { puppets, ways };
}

const spec = { id: 'ball', name: 'Keeper', pos: [1, 1, 1], look_at: [0, 1, 0], color: '#ff0000' };

describe('puppetOps', () => {
  it('passes what a puppet_spawn names on to the puppets', async () => {
    const { puppets, ways } = setup();
    const spawn = vi.spyOn(puppets, 'spawn');
    ways.act('puppet_spawn', { ...spec, other: 'left out' });
    expect(spawn.mock.calls).toStrictEqual([[spec]]);
    await ways.ops.puppet_spawn({ ...spec, id: 'ball-2', other: 'left out' });
    expect(spawn.mock.calls[1]).toStrictEqual([{ ...spec, id: 'ball-2' }]);
  });

  it('faces its player when nothing is said of where it looks, for agents and scripts alike', async () => {
    const { puppets, ways } = setup();
    ways.act('puppet_spawn', { id: 'one', pos: [0, 1.2, -2] });
    await ways.ops.puppet_spawn({ id: 'two', pos: [0, 1.2, -2] });
    for (const id of ['one', 'two']) expect(angleBetween(puppets.get(id)!.rot, lookRotation([0, 0, 1])!)).toBeCloseTo(0);
  });

  it('dispatches agent ops using the caller body by default and rounding poses', async () => {
    const puppets = new Puppets({ send: () => {} });
    const dismiss = vi.fn();
    const bodyOf = vi.fn(() => 'p1');
    const ways = createPuppetActions({
      puppets,
      bodies: { dismiss },
      bodyOf,
      players: () => ({ local: { name: 'A', head: { pos: [0, 1.5, 0], rot: [0, 0, 0, 1] } }, remote: null }),
      entity: (id) => (id === 'cup' ? { pos: [1, 1.2, 0] } : null),
      senses: { ready: async () => {}, things: () => ({ things: [], more: 0 }) },
      things: () => [],
      gravity: () => 9.81,
    });
    const actor = puppets.spawn({ id: 'p1', pos: [0, 1.4, -1] });
    expect(await ways.ops.puppet_list({})).toMatchObject({ yours: 'p1', puppets: [{ id: actor.id }] });

    const moveTo = vi.spyOn(puppets, 'moveTo').mockResolvedValue({ pos: [1.23456, 1.4, -0.98765], arrived: true });
    expect(await ways.ops.puppet_move({ pos: [1, 1.4, -1], speed: 2 })).toEqual({ id: 'p1', pos: [1.235, 1.4, -0.988], arrived: true });
    expect(moveTo).toHaveBeenCalledWith('p1', [1, 1.4, -1], 2);

    const lookAt = vi.spyOn(puppets, 'lookAt');
    await ways.ops.puppet_look({ entity: 'cup' });
    expect(lookAt).toHaveBeenCalledWith('p1', [1, 1.2, 0]);
    await expect(ways.ops.puppet_look({ entity: 'missing' })).rejects.toThrow('no entity "missing"');

    const grab = vi.spyOn(puppets, 'grab').mockResolvedValue({ hand: 'right', holding: 'cup' });
    bodyOf.mockClear();
    expect(await ways.ops.puppet_grab({ entity: 'cup', hand: 'right' })).toEqual({ id: 'p1', hand: 'right', holding: 'cup' });
    expect(grab).toHaveBeenCalledWith('p1', 'cup', 'right');
    expect(bodyOf).toHaveBeenCalledTimes(1);

    const release = vi.spyOn(puppets, 'release').mockResolvedValue({ hand: 'right', holding: null, released: 'cup' });
    bodyOf.mockClear();
    expect(await ways.ops.puppet_release({ hand: 'right', at: [0, 1, 0] })).toEqual({ id: 'p1', hand: 'right', holding: null, released: 'cup' });
    expect(release).toHaveBeenCalledWith('p1', 'right', [0, 1, 0]);
    expect(bodyOf).toHaveBeenCalledTimes(1);

    const throwAt = vi.spyOn(puppets, 'throwAt').mockReturnValue({ hand: 'right', holding: null, released: 'cup', velocity: [1.1116, 2.2224, -3.3336], reaches: true });
    expect(await ways.ops.puppet_throw({ entity: 'cup', speed: 4 })).toEqual({ id: 'p1', hand: 'right', holding: null, released: 'cup', velocity: [1.112, 2.222, -3.334], reaches: true });
    expect(throwAt).toHaveBeenCalledWith('p1', [1, 1.2, 0], undefined, 4);

    const reach = vi.spyOn(puppets, 'reach').mockReturnValue(actor);
    expect(await ways.ops.puppet_reach({ at: [0.2, 1.3, -0.5], hand: 'left' })).toMatchObject({ puppet: { id: 'p1' } });
    expect(reach).toHaveBeenCalledWith('p1', [0.2, 1.3, -0.5], 'left');

    const setCatch = vi.spyOn(puppets, 'setCatch').mockReturnValue(null);
    expect(await ways.ops.puppet_catch({ stop: true })).toEqual({ id: 'p1', catches: null });
    expect(setCatch).toHaveBeenCalledWith('p1', null);
    const catchArgs = { tag: 'ball' };
    await ways.ops.puppet_catch(catchArgs);
    expect(setCatch).toHaveBeenCalledWith('p1', catchArgs);

    expect(await ways.ops.puppet_sense({ radius: 5 })).toMatchObject({ id: 'p1', things: [], more: 0 });
    expect(await ways.ops.puppet_remove({ id: 'p1' })).toEqual({ removed: 'p1' });
    expect(dismiss).toHaveBeenCalledWith('p1');
  });

  it('throws unavailable when an agent op names no puppet and has no body', async () => {
    const { ways } = setup();
    await expect(ways.ops.puppet_grab({ entity: 'cup' })).rejects.toThrow('no body in the room');
  });

  it('answers a script’s puppet_move at once, without waiting for the move', () => {
    const { puppets, ways } = setup();
    const moveTo = vi.spyOn(puppets, 'moveTo').mockReturnValue(new Promise(() => {}));
    expect(ways.act('puppet_move', { id: 'p1', pos: [1, 1, 1] })).toBe(true);
    expect(moveTo).toHaveBeenCalledWith('p1', [1, 1, 1], undefined);
  });

  it('says of each puppet whether it is speaking, beside its state', () => {
    const puppets = new Puppets({ send: () => {} });
    const base = { puppets, bodies: { dismiss: () => {} }, bodyOf: () => undefined, players: () => null, entity: () => null, senses: { ready: async () => {}, things: () => ({ things: [] }) as never }, things: () => [], gravity: () => 9.81 };
    const actor = puppets.spawn({ id: 'scout', pos: [1, 1.4, 1] });
    expect(createPuppetActions(base).describePuppet(actor)).toMatchObject({ id: 'scout', state: 'idle', speaking: false, voice: 'silent' });
    const asked: unknown[] = [];
    const speaking = createPuppetActions({ ...base, voiceOf: (id, own) => (asked.push([id, own]), 'paused') });
    expect(speaking.describePuppet(actor)).toStrictEqual({ id: 'scout', name: actor.name, pos: [1, 1.4, 1], rot: actor.rot.map((v) => Math.round(v * 1000) / 1000), state: 'idle', speaking: true, voice: 'paused' });
    expect(asked).toEqual([['scout', true]]);
    // As world_get and scripts have it under players.ways, with whose it is.
    expect(speaking.describeShown({ local: 1, remote: 0 })).toStrictEqual([{ id: 'scout', name: actor.name, peer_id: 1, head: { pos: [1, 1.4, 1], rot: actor.rot.map((v) => Math.round(v * 1000) / 1000) }, state: 'idle', speaking: true, voice: 'paused' }]);
  });
});
