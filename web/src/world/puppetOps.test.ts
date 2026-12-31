import { describe, expect, it, vi } from 'vitest';
import { Actors } from './actors.ts';
import { createPuppetActions } from './puppetOps.ts';

function setup() {
  const actors = new Actors({ send: () => {} });
  const puppets = createPuppetActions({
    actors,
    bodies: { dismiss: () => {} },
    bodyOf: () => undefined,
    players: () => ({ local: { name: 'A', head: { pos: [0, 1.5, 0], rot: [0, 0, 0, 1] } }, remote: null }),
    entity: () => null,
    senses: { ready: async () => {}, things: () => ({ things: [] }) as never },
    things: () => [],
    gravity: () => 9.81,
  });
  return { actors, puppets };
}

const spec = { id: 'ball', name: 'Keeper', pos: [1, 1, 1], look_at: [0, 1, 0], color: '#ff0000' };

describe('puppetOps', () => {
  it('passes what a puppet_spawn names on to the actors', () => {
    const { actors, puppets } = setup();
    const spawn = vi.spyOn(actors, 'spawn');
    puppets.act('puppet_spawn', { ...spec, other: 'left out' });
    expect(spawn.mock.calls).toStrictEqual([[spec]]);
    // The agents' op in main.ts spawns from the same spec.
    expect(puppets.puppetSpec({ ...spec, other: 'left out' })).toStrictEqual(spec);
  });

  it('answers a script’s puppet_move at once, without waiting for the move', () => {
    const { actors, puppets } = setup();
    const moveTo = vi.spyOn(actors, 'moveTo').mockReturnValue(new Promise(() => {}));
    expect(puppets.act('puppet_move', { id: 'p1', pos: [1, 1, 1] })).toBe(true);
    expect(moveTo).toHaveBeenCalledWith('p1', [1, 1, 1], undefined);
  });

  it('says of each puppet whether it is speaking, beside its state', () => {
    const actors = new Actors({ send: () => {} });
    const base = { actors, bodies: { dismiss: () => {} }, bodyOf: () => undefined, players: () => null, entity: () => null, senses: { ready: async () => {}, things: () => ({ things: [] }) as never }, things: () => [], gravity: () => 9.81 };
    const actor = actors.spawn({ id: 'scout', pos: [1, 1.4, 1] });
    expect(createPuppetActions(base).describePuppet(actor)).toMatchObject({ id: 'scout', state: 'idle', speaking: false, voice: 'silent' });
    const asked: unknown[] = [];
    const speaking = createPuppetActions({ ...base, voiceOf: (id, own) => (asked.push([id, own]), 'paused') });
    expect(speaking.describePuppet(actor)).toStrictEqual({ id: 'scout', name: actor.name, pos: [1, 1.4, 1], rot: actor.rot.map((v) => Math.round(v * 1000) / 1000), state: 'idle', speaking: true, voice: 'paused' });
    expect(asked).toEqual([['scout', true]]);
    // As world_get and scripts have it under players.puppets, with whose it is.
    expect(speaking.describeShown({ local: 1, remote: 0 })).toStrictEqual([{ id: 'scout', name: actor.name, peer_id: 1, head: { pos: [1, 1.4, 1], rot: actor.rot.map((v) => Math.round(v * 1000) / 1000) }, state: 'idle', speaking: true, voice: 'paused' }]);
  });
});
