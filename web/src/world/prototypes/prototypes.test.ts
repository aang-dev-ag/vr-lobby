import { describe, expect, it } from 'vitest';
import { createWorldStore } from '../worldStore.ts';
import { WORLD_MAX_ENTITIES } from '../types.ts';
import { validateEntitySpec } from '../messages.ts';
import { buildThings, thingName } from './build.ts';
import { groupTag } from '../sets.ts';
import * as make from './builders.ts';
import { readScene, SCENE_EXAMPLES, scenePrompt, sceneLibrary } from './sceneLibrary.ts';

const store = () => createWorldStore({ localPeerId: 0, engines: () => [], send: () => {} });

describe('the prototypes', () => {
  it('are all entities the world takes, also with arguments far out of range', () => {
    const at: [number, number, number] = [0, 0, 1];
    const all = [
      ...make.ball(at, 'red', 99),
      ...make.block(at, undefined, -1),
      ...make.table(at, 40),
      ...make.tower(at, 1000),
      ...make.dominoes(at, Number.NaN),
      ...make.pins(at, 0),
      ...make.lamp(at, '#AABBCC'),
      ...make.sign(at, 'x'.repeat(500)),
      ...make.audioZone(at, 'quiet', undefined, 1.5, 2.5, 'Quiet Zone'),
      ...make.audioZone(at, 'mute', undefined, 1, 2, 'Muted', '#123456', 'box', 10, ['voice', 'bogus']),
      ...make.audioZone(at, 'unknown-profile', 0.5, 1, 2, 'Fallback', undefined, 'sphere'),
    ];
    for (const spec of all) expect(() => validateEntitySpec(spec)).not.toThrow();
    expect(make.tower(at, 1000)).toHaveLength(12);
    expect(make.audioZone(at, 'quiet')[0]?.audio_zone).toEqual({ profile: 'muffled', gain: 0.2 });
    expect(make.audioZone(at, 'silent')[0]?.audio_zone).toEqual({ profile: 'muffled', gain: 0 });
    expect(make.audioZone(at, 'unknown-profile')[0]?.audio_zone).toEqual({ profile: 'normal', gain: 1 });
    expect(make.audioZone(at, 'reverb', 0.5, 1, 2, 'R', undefined, 'box', 5, ['voice', 'invalid'])[0]?.audio_zone).toEqual({
      profile: 'reverb',
      gain: 0.5,
      priority: 5,
      targets: ['voice'],
    });
    expect(make.audioZone(at, 'mute', 0, 1, 2, 'Quiet', undefined, 'cylinder', 0, ['all'], true)[0]?.audio_zone).toEqual({
      profile: 'muffled',
      gain: 0,
      targets: ['all'],
      mute_mic: true,
    });
  });

  it('stand on the point they are given', () => {
    const [b] = make.block([0, 0.75, 1], undefined, 0.2);
    expect(b!.pos).toEqual([0, 0.85, 1]);
  });
});

describe('building', () => {
  it('names each thing, tags it, and replaces one built again under its name', () => {
    const world = store();
    const first = buildThings(world, [{ name: 'Tower', specs: make.tower([0, 0, 1], 3) }]);
    expect(first).toEqual([{ name: 'tower', ids: ['tower-1', 'tower-2', 'tower-3'] }]);
    expect(world.get('tower-1')!.tags).toEqual(['proto', 'p-tower']);
    buildThings(world, [{ name: 'tower', specs: make.tower([0, 0, 1], 2) }]);
    expect(world.size).toBe(2);
  });

  it('leaves what was not built by it alone', () => {
    const world = store();
    world.spawn({ id: 'ball', shape: { kind: 'sphere', size: [0.1] } });
    const [built] = buildThings(world, [{ name: 'ball', specs: make.ball([0, 0, 1]) }]);
    expect(built!.ids).toEqual(['ball-2']);
    expect(world.get('ball')).toBeDefined();
  });

  it('builds all or nothing when the room is too full', () => {
    const world = store();
    for (let i = 0; i < WORLD_MAX_ENTITIES - 3; i++) world.spawn({ id: `e${i}` });
    expect(() => buildThings(world, [{ name: 'tower', specs: make.tower([0, 0, 1], 5) }])).toThrow(/remove some/);
    expect(world.size).toBe(WORLD_MAX_ENTITIES - 3);
  });

  it('keeps names to what an id may hold', () => {
    expect(thingName('Red Ball!')).toBe('red-ball');
    expect(thingName('__')).toBe('thing');
    expect(thingName('root.1')).toBe('root-1');
  });
});

describe('a scene program', () => {
  it('asks for what it names', () => {
    const { things, problems } = readScene('root = Scene([desk, Ball([0, 1, 1]), zone])\ndesk = Table([0, 0, 1], 1.2)\nzone = AudioZone([2, 0, 1], "quiet", 0, 1.2, 2.4, "Quiet", "#6366f1", "cylinder", 1, ["all"], true)');
    expect(problems).toEqual([]);
    expect(things.map((t) => [t.name, t.specs.length])).toEqual([['desk', 5], ['Ball', 1], ['zone', 2]]);
    expect(things[2]!.specs[0]!.audio_zone).toEqual({ profile: 'muffled', gain: 0, priority: 1, targets: ['all'], mute_mic: true });
  });

  it('puts what is given a set name into one set', () => {
    const { things, set } = readScene('root = Scene([desk, Ball([0, 1, 1])], "Play area")\ndesk = Table([0, 0, 1])');
    const world = store();
    buildThings(world, things, set);
    expect(new Set([...world.entities()].map((e) => groupTag(e)))).toEqual(new Set(['g-play-area']));
  });

  it('says why it cannot build', () => {
    expect(() => readScene('root = Scene([a])\na = Ball("here")')).toThrow(/nothing to build|\[x, y, z\]/);
    expect(() => readScene('root = Scene([])')).toThrow(/nothing to build/);
    expect(() => readScene('root = Table([0, 0, 0])')).toThrow(/root = Scene/);
  });

  it('has instructions that name every prototype and examples that build', () => {
    for (const name of Object.keys(sceneLibrary.components)) expect(scenePrompt()).toContain(`${name}(`);
    for (const source of SCENE_EXAMPLES) {
      const world = store();
      const { things, set, problems } = readScene(source);
      expect(set).toBeDefined();
      expect(problems).toEqual([]);
      expect(buildThings(world, things).length).toBe(things.length);
    }
  });
});
