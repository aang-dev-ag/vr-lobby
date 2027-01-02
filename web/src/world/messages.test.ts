import { describe, expect, it } from 'vitest';
import schema from '../../../protocol/schema.json';
import { schemaFile } from '../protocol/schemaFile.testhelper.ts';
import { ASSET_CHUNK_HEADER_BYTES, ASSET_CHUNK_MAGIC_VER } from './assets/chunkCodec.ts';
import {
  isWorldMessage,
  parseWorldMessage,
  validateEntity,
  validateEntitySpec,
  validatePatch,
  validatePhysicsConfig,
} from './messages.ts';
import { WORLD_STATE_BODY_BYTES, WORLD_STATE_HEADER_BYTES, WORLD_STATE_MAGIC_VER, WORLD_STATE_MAX_PACKET_BYTES } from './stateCodec.ts';
import * as types from './types.ts';
import { WorldError } from './types.ts';
import { ENTITY_SCHEMAS } from './wire/entity.ts';
import { BESIDE_SCHEMAS, isBesideWorld, WORLD_SCHEMAS } from './wire/messages.ts';

const ENTITY = { id: 'ball', nid: 7, creator: 0, owner: 1, pos: [0, 1, -2], rot: [0, 0, 0, 1] };
const PHYSICS = { engine: 'simple', gravity: [0, -9.81, 0] };
const body = { type: 'dynamic' };
const HASH = '0123456789abcdef'.repeat(4);
const sphere = { kind: 'sphere', size: [0.2] };

/** The error text for a rejected value; fails the test when it is accepted. */
function rejection(validate: (v: unknown) => unknown, value: unknown): string {
  try {
    validate(value);
  } catch (err) {
    expect(err).toBeInstanceOf(WorldError);
    return (err as WorldError).message;
  }
  throw new Error(`accepted ${JSON.stringify(value)}`);
}

describe('validateEntitySpec', () => {
  it.each([
    {},
    { id: 'a' },
    { id: 'x'.repeat(48) },
    { pos: [30, -30, 0], rot: [0, 0.7071, 0, 0.7071], scale: 20 },
    { shape: { kind: 'box', size: [0.005, 20, 1] }, body: { type: 'fixed' } },
    { shape: { kind: 'capsule', size: [0.5, 1] } },
    { shape: { kind: 'torus', size: [0.5, 0.5] } },
    { material: { color: '#ff8800', emissive: '#000000', opacity: 0, metalness: 1, roughness: 0.5 } },
    { shape: sphere, body: { ...body, mass: 10_000, restitution: 1, friction: 2, gravity_scale: -10, sensor: true } },
    { model: { asset: HASH } },
    { model: { asset: HASH, scale: 0.0001, offset: [30, -30, 0] }, shape: sphere },
    { sound: { asset: HASH, volume: 0, loop: true, autoplay: false, ref_distance: 20 }, material: { texture: HASH } },
    { shape: sphere, audio_zone: { profile: 'muffled', gain: 0, priority: 10, targets: ['voice', 'agents'], fade_s: 0.2, lowpass_hz: 500, wet: 0.3, mute_mic: true } },
    { shape: sphere, audio_zone: { profile: 'normal', mute_mic: false } },
    { label: { text: '🎯'.repeat(200), size: 2, color: '#ffffff' }, grabbable: false, tags: ['goal', 'team-1'] },
  ])('accepts %j', (spec) => {
    expect(() => validateEntitySpec(spec)).not.toThrow();
  });

  it.each([
    ['not an object', 'ball', 'entity'],
    ['a list', [], 'entity'],
    ['an unknown field', { colour: '#ffffff' }, 'colour'],
    ['a field the store assigns', { nid: 5 }, 'nid'],
    ['a bad id', { id: 'My Ball' }, 'entity.id'],
    ['a long id', { id: 'x'.repeat(49) }, 'entity.id'],
    ['a short position', { pos: [0, 1] }, 'entity.pos'],
    ['a position out of bounds', { pos: [0, 30.1, 0] }, 'entity.pos[1]'],
    ['a non-finite position', { pos: [NaN, 0, 0] }, 'entity.pos[0]'],
    ['a quaternion that is not unit', { rot: [1, 1, 1, 1] }, 'entity.rot'],
    ['a zero quaternion', { rot: [0, 0, 0, 0] }, 'entity.rot'],
    ['scale 0', { scale: 0 }, 'entity.scale'],
    ['a large scale', { scale: 21 }, 'entity.scale'],
    ['an unknown shape', { shape: { kind: 'pyramid', size: [1] } }, 'entity.shape.kind'],
    ['an inherited name as shape', { shape: { kind: 'constructor', size: [1] } }, 'entity.shape.kind'],
    ['too few sizes', { shape: { kind: 'box', size: [1, 1] } }, '[x, y, z]'],
    ['too many sizes', { shape: { kind: 'sphere', size: [1, 1] } }, '[radius]'],
    ['a sparse size', { shape: { kind: 'box', size: new Array(3) } }, 'entity.shape.size[0]'],
    ['a tiny size', { shape: { kind: 'sphere', size: [0.004] } }, 'entity.shape.size[0]'],
    ['a huge size', { shape: { kind: 'sphere', size: [21] } }, 'entity.shape.size[0]'],
    ['a capsule shorter than its ends', { shape: { kind: 'capsule', size: [0.5, 0.9] } }, 'twice'],
    ['a torus thicker than its radius', { shape: { kind: 'torus', size: [0.1, 0.2] } }, 'tube'],
    ['an upper-case colour', { material: { color: '#FF0000' } }, 'lower-case'],
    ['a colour name', { material: { emissive: 'red' } }, 'entity.material.emissive'],
    ['opacity above 1', { material: { opacity: 1.1 } }, 'entity.material.opacity'],
    ['an unknown material field', { material: { shiny: true } }, 'shiny'],
    ['a body without a type', { shape: sphere, body: {} }, 'entity.body.type'],
    ['a body without a shape', { body }, 'shape'],
    ['mass 0', { shape: sphere, body: { ...body, mass: 0 } }, 'entity.body.mass'],
    ['a large mass', { shape: sphere, body: { ...body, mass: 10_001 } }, 'entity.body.mass'],
    ['a text sensor flag', { shape: sphere, body: { ...body, sensor: 'yes' } }, 'entity.body.sensor'],
    ['an empty label', { label: { text: '' } }, 'entity.label.text'],
    ['a label without text', { label: {} }, 'entity.label.text'],
    ['a long label', { label: { text: 'x'.repeat(201) } }, 'entity.label.text'],
    ['too many tags', { tags: new Array(9).fill('t') }, 'entity.tags'],
    ['a bad tag', { tags: ['ok', 'Not OK'] }, 'entity.tags[1]'],
    ['an audio zone without a shape', { audio_zone: { profile: 'muffled' } }, 'shape'],
    ['an invalid audio zone profile', { shape: sphere, audio_zone: { profile: 'space' } }, 'audio_zone.profile'],
    ['an audio zone gain above 2', { shape: sphere, audio_zone: { gain: 2.5 } }, 'audio_zone.gain'],
    ['an audio zone priority out of range', { shape: sphere, audio_zone: { priority: 1001 } }, 'audio_zone.priority'],
    ['an audio zone target out of range', { shape: sphere, audio_zone: { targets: ['music'] } }, 'audio_zone.targets'],
    ['an audio zone fade_s too small', { shape: sphere, audio_zone: { fade_s: 0.01 } }, 'audio_zone.fade_s'],
    ['an audio zone lowpass_hz too low', { shape: sphere, audio_zone: { lowpass_hz: 50 } }, 'audio_zone.lowpass_hz'],
    ['an audio zone wet above 1', { shape: sphere, audio_zone: { wet: 1.2 } }, 'audio_zone.wet'],
    ['a non-boolean audio zone mute_mic', { shape: sphere, audio_zone: { mute_mic: 'yes' } }, 'audio_zone.mute_mic'],
    ['an unknown audio zone field', { shape: sphere, audio_zone: { pitch: 2 } }, 'pitch'],
    ['null for a component', { label: null }, 'entity.label'],
  ])('rejects %s', (_what, spec, mention) => {
    expect(rejection(validateEntitySpec, spec)).toContain(mention);
  });

  it('returns a normalised copy without undefined fields', () => {
    const input = { id: undefined, rot: [0, 0, 0, 1.05], tags: ['a'] };
    const spec = validateEntitySpec(input);
    expect(spec).toStrictEqual({ rot: [0, 0, 0, 1], tags: ['a'] });
    expect(spec.tags).not.toBe(input.tags);
  });

  it('leaves a rotation it has normalised before exactly as it is', () => {
    for (let i = 1; i <= 500; i++) {
      const once = validateEntitySpec({ rot: [0, Math.sin(i / 7), 0, Math.cos(i / 7) + 1e-4] });
      expect(validateEntitySpec(once).rot).toStrictEqual(once.rot);
    }
  });
});

describe('validateEntity', () => {
  it.each([
    [0, 1],
    [0, 32767],
    [1, 32768],
    [1, 65534],
  ])('accepts creator %i with nid %i', (creator, nid) => {
    expect(validateEntity({ ...ENTITY, creator, nid })).toMatchObject({ creator, nid });
  });

  it.each([
    [0, 0],
    [0, 32768],
    [1, 32767],
    [1, 65535],
    [2, 40000],
    [0, 1.5],
  ])('rejects creator %i with nid %d', (creator, nid) => {
    rejection(validateEntity, { ...ENTITY, creator, nid });
  });

  it.each(['id', 'nid', 'creator', 'owner', 'pos', 'rot'])('requires %s', (key) => {
    expect(rejection(validateEntity, { ...ENTITY, [key]: undefined })).toContain(key);
  });
});

describe('validatePatch', () => {
  it('accepts null for optional components, and velocities', () => {
    const patch = { label: null, body: null, pos: [1, 2, 3], linvel: [0, 5, 0], angvel: [0, 0, 300] };
    expect(validatePatch(patch)).toStrictEqual(patch);
  });

  it.each([{ pos: null }, { rot: null }, { id: 'other' }, { owner: 1 }, { linvel: [0, 1e9, 0] }, { label: 'hi' }])(
    'rejects %j',
    (patch) => {
      rejection(validatePatch, patch);
    },
  );
});

describe('validatePhysicsConfig', () => {
  it('accepts every field', () => {
    const physics = { ...PHYSICS, engine: 'script:moon', time_scale: 0, floor: false, params: { solver_iterations: 8, ccd: true, mode: 'x' } };
    expect(validatePhysicsConfig(physics)).toStrictEqual(physics);
  });

  it.each([
    [{ gravity: [0, 0, 0] }, 'physics.engine'],
    [{ engine: 'simple' }, 'physics.gravity'],
    [{ ...PHYSICS, engine: 'Rapier 3D' }, 'physics.engine'],
    [{ ...PHYSICS, gravity: [0, -101, 0] }, 'physics.gravity[1]'],
    [{ ...PHYSICS, time_scale: 5 }, 'physics.time_scale'],
    [{ ...PHYSICS, wind: 1 }, 'wind'],
    [{ ...PHYSICS, params: { nested: {} } }, 'physics.params.nested'],
    [{ ...PHYSICS, params: { bad: Infinity } }, 'physics.params.bad'],
    [{ ...PHYSICS, params: { text: 'x'.repeat(201) } }, 'physics.params.text'],
    [{ ...PHYSICS, params: { '2nd': 1 } }, '2nd'],
    [{ ...PHYSICS, params: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`p${i}`, i])) }, 'at most 16'],
  ])('rejects %j', (physics, mention) => {
    expect(rejection(validatePhysicsConfig, physics)).toContain(mention);
  });

  it('keeps no setting that would be the prototype of the others', () => {
    const { params } = validatePhysicsConfig({ ...PHYSICS, params: JSON.parse('{"__proto__": 1, "a": 2}') });
    expect(Object.entries(params!)).toEqual([['a', 2]]);
  });
});

describe('isWorldMessage', () => {
  it.each([
    { type: 'world_hello', v: 1, peer_id: 0, engines: ['none', 'script:moon'], entities: 0 },
    { type: 'world_join', rev: 1, physics: PHYSICS, entities: 0 },
    { type: 'world_reset', rev: 0xffffffff },
    { type: 'world_spawn', rev: 1, entity: ENTITY },
    { type: 'world_spawn', rev: 1, entity: { ...ENTITY, body } },
    { type: 'world_update', rev: 1, id: 'ball', nid: 7, patch: { pos: [0, 0, 0] } },
    { type: 'world_remove', rev: 1, id: 'ball' },
    { type: 'world_physics', rev: 1, physics: PHYSICS },
    { type: 'world_own', id: 'ball', nid: 7, peer_id: 1, seq: 1 },
    { type: 'world_event', event: { name: 'goal', id: 'ball', other: 'net', peer_id: 0, data: { score: 3 } } },
  ])('accepts $type', (msg) => {
    expect(isWorldMessage(msg)).toBe(true);
  });

  it.each([
    null,
    'world_remove',
    [],
    {},
    { type: 'world_teleport' },
    { type: 'world_hello', v: 2, peer_id: 0, engines: [], entities: 0 },
    { type: 'world_hello', v: 1, peer_id: 2, engines: [], entities: 0 },
    { type: 'world_hello', v: 1, peer_id: 0, engines: 'simple', entities: 0 },
    { type: 'world_hello', v: 1, peer_id: 0, engines: [], entities: types.WORLD_MAX_ENTITIES_HELD + 1 },
    { type: 'world_join', rev: 1, physics: PHYSICS },
    { type: 'world_join', rev: 1, entities: 0 },
    { type: 'world_reset' },
    { type: 'world_reset', rev: 0 },
    { type: 'world_reset', rev: 1.5 },
    { type: 'world_reset', rev: 0x100000000 },
    { type: 'world_spawn', entity: ENTITY },
    { type: 'world_spawn', rev: 1, entity: { ...ENTITY, script: 'alert(1)' } },
    { type: 'world_update', rev: 1, id: 'ball', nid: 7 },
    { type: 'world_update', rev: 1, id: 'ball', patch: {} },
    { type: 'world_update', id: 'ball', nid: 7, patch: {} },
    { type: 'world_update', rev: 1, id: '', nid: 7, patch: {} },
    { type: 'world_remove', rev: 1 },
    { type: 'world_remove', id: 'ball' },
    { type: 'world_physics', physics: PHYSICS },
    { type: 'world_own', id: 'ball', nid: 7, peer_id: 1, seq: 0 },
    { type: 'world_own', id: 'ball', nid: 7, peer_id: 1, seq: 1.5 },
    { type: 'world_own', id: 'ball', peer_id: 1, seq: 1 },
    { type: 'world_event', event: { name: 'A goal!' } },
    { type: 'world_event', event: { name: 'goal', data: { list: [] } } },
  ])('rejects %j', (msg) => {
    expect(isWorldMessage(msg)).toBe(false);
  });

  it('rejects a message over the size limit whose parts are all valid', () => {
    const data = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`k${i}`, '\u0001'.repeat(200)]));
    const msg = { type: 'world_event', event: { name: 'goal', data } };
    expect(rejection(parseWorldMessage, msg)).toContain('16384');
    expect(isWorldMessage(msg)).toBe(false);
  });
});

describe('assets', () => {
  it.each([
    { model: { scale: 1 } },
    { model: { asset: HASH.toUpperCase() } },
    { model: { asset: HASH.slice(1) } },
    { model: { asset: HASH, scale: 0 } },
    { model: { asset: HASH, offset: [0, 31, 0] } },
    { model: { asset: HASH, url: 'https://example.com/x.glb' } },
    { sound: {} },
    { sound: { asset: HASH, volume: 1.1 } },
    { sound: { asset: HASH, ref_distance: 0 } },
    { sound: { asset: HASH, loop: 1 } },
    { material: { texture: 'wood' } },
  ])('refuses %j in an entity and a patch', (value) => {
    expect(rejection(validateEntitySpec, value)).toMatch(/model|sound|material/);
    expect(rejection(validatePatch, value)).toMatch(/model|sound|material/);
  });

  it('can be removed by a patch', () => {
    expect(validatePatch({ model: null, sound: null })).toEqual({ model: null, sound: null });
  });

  it('have messages of their own', () => {
    for (const type of ['world_asset_need', 'world_asset_none']) {
      expect(parseWorldMessage({ type, hash: HASH, extra: 1 })).toEqual({ type, hash: HASH });
      expect(isWorldMessage({ type, hash: 'x' })).toBe(false);
    }
    const meta = { type: 'world_asset_meta', hash: HASH, size: 1, mime: 'image/png' };
    expect(parseWorldMessage(meta)).toEqual(meta);
    for (const bad of [{ size: 0 }, { size: types.WORLD_MAX_ASSET_BYTES + 1 }, { mime: 'image/svg+xml' }, { mime: 'toString' }]) {
      expect(isWorldMessage({ ...meta, ...bad })).toBe(false);
    }
  });
});

describe('shared scripts', () => {
  const part = { type: 'world_script', name: 'game', load: 7, part: 1, parts: 2, text: 'x' };

  it('have messages of their own', () => {
    expect(parseWorldMessage({ ...part, extra: 1 })).toEqual(part);
    expect(parseWorldMessage({ ...part, part: 0, parts: 1, text: '' })).toEqual({ ...part, part: 0, parts: 1, text: '' });
    expect(parseWorldMessage({ type: 'world_script_end', name: 'game', load: 7 })).toEqual({ type: 'world_script_end', name: 'game' });
    expect(parseWorldMessage({ ...part, part: types.WORLD_SCRIPT_MAX_PARTS - 1, parts: types.WORLD_SCRIPT_MAX_PARTS })).toBeTruthy();
  });

  it.each([
    { name: 'Game' },
    { load: 0 },
    { load: 1.5 },
    { part: 2 },
    { part: -1 },
    { parts: 0 },
    { parts: types.WORLD_SCRIPT_MAX_PARTS + 1 },
    { text: undefined },
    { text: ['x'] },
    { text: 'x'.repeat(types.WORLD_MAX_MESSAGE_BYTES) },
  ])('refuses a part with %j', (bad) => {
    expect(isWorldMessage({ ...part, ...bad })).toBe(false);
  });

  it('refuses an end without a name', () => {
    expect(isWorldMessage({ type: 'world_script_end' })).toBe(false);
    expect(isWorldMessage({ type: 'world_script_end', name: 'a b' })).toBe(false);
  });
});

describe('behaviors of the friend', () => {
  const part = { type: 'world_behaviors', req: 7, part: 1, parts: 2, text: 'x' };

  it('have messages of their own', () => {
    expect(parseWorldMessage({ ...part, extra: 1 })).toEqual(part);
    expect(parseWorldMessage({ type: 'world_behaviors_need', req: 7 })).toEqual({ type: 'world_behaviors_need', req: 7 });
    expect(parseWorldMessage({ type: 'world_behaviors_need', req: 7, name: 'wave', extra: 1 })).toEqual({ type: 'world_behaviors_need', req: 7, name: 'wave' });
    for (const bad of [{ req: 0 }, { req: 1.5 }, { part: 2 }, { parts: 0 }, { parts: types.WORLD_SCRIPT_MAX_PARTS + 1 }, { text: 1 }]) {
      expect(isWorldMessage({ ...part, ...bad })).toBe(false);
    }
    for (const bad of [{}, { req: 0 }, { req: 7, name: 'A b' }, { req: 7, name: null }]) {
      expect(isWorldMessage({ type: 'world_behaviors_need', ...bad })).toBe(false);
    }
  });

  it('do not concern the world', () => {
    expect(isBesideWorld(parseWorldMessage(part))).toBe(true);
    expect(isBesideWorld(parseWorldMessage({ type: 'world_reset', rev: 1 }))).toBe(false);
  });
});

describe('rooms', () => {
  it('have a message of their own, which does not concern the world', () => {
    expect(parseWorldMessage({ type: 'world_room', room: 'lobby', extra: 1 })).toEqual({ type: 'world_room', room: 'lobby' });
    const leave = { type: 'world_room', room: 'mini-golf', name: 'Mini Golf', go: 'leave' };
    expect(parseWorldMessage(leave)).toEqual(leave);
    expect(isBesideWorld(parseWorldMessage(leave))).toBe(true);
    for (const bad of [{}, { room: 'Not An Id' }, { room: 'a'.repeat(41) }, { room: 'a', go: 'stay' }, { room: 'a', name: 'n'.repeat(81) }, { room: 'a', name: 1 }]) {
      expect(isWorldMessage({ type: 'world_room', ...bad })).toBe(false);
    }
  });
});

describe('talking to an agent', () => {
  it('has a message of its own', () => {
    expect(parseWorldMessage({ type: 'world_talk', on: true, extra: 1 })).toEqual({ type: 'world_talk', on: true });
    expect(parseWorldMessage({ type: 'world_talk', on: false })).toEqual({ type: 'world_talk', on: false });
    expect(isWorldMessage({ type: 'world_talk' })).toBe(false);
    expect(isWorldMessage({ type: 'world_talk', on: 1 })).toBe(false);
  });
});

describe('agents with a body', () => {
  const actor = { type: 'world_actor', id: 'c1', name: 'Builder', pos: [0, 1.4, 1], rot: [0, 0, 0, 1], state: 'idle' };

  it('have a message that is whole each time, and one for when they go', () => {
    expect(parseWorldMessage({ ...actor, extra: 1 })).toEqual(actor);
    expect(parseWorldMessage({ type: 'world_actor_gone', id: 'c1' })).toEqual({ type: 'world_actor_gone', id: 'c1' });
    expect(parseWorldMessage({ ...actor, agent: true })).toEqual({ ...actor, agent: true });
    const hands = [[0.1, 1, 0], [-0.1, 1, 0]];
    expect(parseWorldMessage({ ...actor, hands })).toEqual({ ...actor, hands });
  });

  it.each([
    { id: 'C 1' },
    { name: '' },
    { name: 'x'.repeat(types.WORLD_MAX_ACTOR_NAME_CHARS + 1) },
    { pos: [0, 31, 0] },
    { rot: [0, 0, 0, 2] },
    { state: 'dancing' },
    { state: undefined },
    { agent: false },
    { hands: [[0, 1, 0]] },
    { hands: [[0, 1, 0], [0, 99, 0]] },
  ])('refuses %j', (bad) => {
    expect(isWorldMessage({ ...actor, ...bad })).toBe(false);
  });

  it('have a voice that comes in parts of base64, and a message for whether the other listens', () => {
    const part = { type: 'world_voice', actor: 'c1', say: 4, part: 0, parts: 2, data: 'UklGRg==' };
    expect(parseWorldMessage({ ...part, extra: 1 })).toEqual(part);
    expect(parseWorldMessage({ type: 'world_voice_hears', on: false })).toEqual({ type: 'world_voice_hears', on: false });
    expect(parseWorldMessage({ type: 'world_speaking', on: true })).toEqual({ type: 'world_speaking', on: true });
    expect(parseWorldMessage({ type: 'world_voice_pause', actor: 'c1', on: true, extra: 1 })).toEqual({ type: 'world_voice_pause', actor: 'c1', on: true });
    expect(parseWorldMessage({ type: 'world_voice_pause', actor: 'c1', on: false, yours: true })).toEqual({ type: 'world_voice_pause', actor: 'c1', on: false, yours: true });
    expect(parseWorldMessage({ type: 'world_voice_state', actor: 'c1', voice: 'paused', extra: 1 })).toEqual({ type: 'world_voice_state', actor: 'c1', voice: 'paused' });
    expect(isWorldMessage({ type: 'world_voice_state', actor: 'c1', voice: 'loud' })).toBe(false);
    expect(isWorldMessage({ type: 'world_voice_state', actor: 'c1' })).toBe(false);
    expect(isWorldMessage({ ...part, data: 'A'.repeat(types.WORLD_VOICE_PART_CHARS) })).toBe(true);
    for (const bad of [
      { ...part, part: 2 },
      { ...part, parts: types.WORLD_VOICE_MAX_PARTS + 1 },
      { ...part, parts: 0 },
      { ...part, say: -1 },
      { ...part, actor: 'Not An Id' },
      { ...part, data: '' },
      { ...part, data: 'not base64!' },
      { ...part, data: 'A'.repeat(types.WORLD_VOICE_PART_CHARS + 4) },
      { type: 'world_voice_hears', on: 1 },
      { type: 'world_voice_hears' },
      { type: 'world_speaking' },
      { type: 'world_voice_pause', actor: 'c1' },
      { type: 'world_voice_pause', actor: 'Not An Id', on: true },
      { type: 'world_voice_pause', actor: 'c1', on: true, yours: false },
    ]) {
      expect(isWorldMessage(bad), JSON.stringify(bad).slice(0, 80)).toBe(false);
    }
    // A part of the largest size fits a message.
    const full = { ...part, say: 4294967295, part: types.WORLD_VOICE_MAX_PARTS - 1, parts: types.WORLD_VOICE_MAX_PARTS, actor: 'a'.repeat(48), data: 'A'.repeat(types.WORLD_VOICE_PART_CHARS) };
    expect(JSON.stringify(full).length).toBeLessThanOrEqual(types.WORLD_MAX_MESSAGE_BYTES);
  });

  it('cannot go without saying which', () => {
    expect(isWorldMessage({ type: 'world_actor_gone' })).toBe(false);
  });
});

describe('protocol/schema.json', () => {
  it('carries the same world constants', () => {
    expect(schema['x-constants'].world).toEqual({
      version: types.WORLD_VERSION,
      maxEntities: types.WORLD_MAX_ENTITIES,
      maxEntitiesHeld: types.WORLD_MAX_ENTITIES_HELD,
      maxTombstones: types.WORLD_MAX_TOMBSTONES,
      maxMessageBytes: types.WORLD_MAX_MESSAGE_BYTES,
      quatTolerance: types.WORLD_QUAT_TOLERANCE,
      nidHost: [types.WORLD_NID_HOST_MIN, types.WORLD_NID_HOST_MAX],
      nidGuest: [types.WORLD_NID_GUEST_MIN, types.WORLD_NID_GUEST_MAX],
      stateMagicVer: WORLD_STATE_MAGIC_VER,
      stateHeaderBytes: WORLD_STATE_HEADER_BYTES,
      stateBodyBytes: WORLD_STATE_BODY_BYTES,
      stateMaxPacketBytes: WORLD_STATE_MAX_PACKET_BYTES,
      stateMaxHz: types.WORLD_STATE_HZ,
      maxRevJump: types.WORLD_MAX_REV_JUMP,
      scriptMaxParts: types.WORLD_SCRIPT_MAX_PARTS,
      assets: {
        maxBytes: types.WORLD_MAX_ASSET_BYTES,
        maxCount: types.WORLD_MAX_ASSETS,
        maxTotalBytes: types.WORLD_MAX_ASSETS_BYTES,
        chunkMagicVer: ASSET_CHUNK_MAGIC_VER,
        chunkHeaderBytes: ASSET_CHUNK_HEADER_BYTES,
        chunkPayloadBytes: types.WORLD_ASSET_CHUNK_BYTES,
        maxModelTriangles: types.WORLD_MAX_MODEL_TRIANGLES,
        maxModelTextures: types.WORLD_MAX_MODEL_TEXTURES,
        maxModelParts: types.WORLD_MAX_MODEL_PARTS,
        maxImagePixels: types.WORLD_MAX_IMAGE_PIXELS,
        maxSoundSeconds: types.WORLD_MAX_SOUND_S,
      },
    });
  });

});

describe('world_actor color', () => {
  it('accepts valid #rrggbb hex colours normalized to lower case and rejects invalid ones', () => {
    const base = { type: 'world_actor', id: 'p1', name: 'GUPPI', pos: [0, 1.4, 0], rot: [0, 0, 0, 1], state: 'idle', agent: true };
    const parsed = parseWorldMessage({ ...base, color: '#2EC4B6' });
    expect(parsed).toMatchObject({ type: 'world_actor', color: '#2ec4b6' });
    expect(() => parseWorldMessage({ ...base, color: 'teal' })).toThrow(/hex colour/);
  });
});

describe('protocol/world-messages.schema.json', () => {
  it('is what the messages are checked with (`pnpm protocol:schema` writes it)', async () => {
    const file = schemaFile(
      {
        id: 'world-messages.schema.json',
        title: "vr-lobby: the agent world's messages",
        description: "Generated from web/src/world/wire/; do not edit. JSON on the reliable 'world' data channel, at most 16384 bytes of UTF-8. An unknown field beside 'type' is ignored; one in an entity, a patch, a physics setting or an event is refused. world.md says what each means, and what holds between fields.",
      },
      { WorldMessage: { ...WORLD_SCHEMAS, ...BESIDE_SCHEMAS } },
      ENTITY_SCHEMAS,
      {
        WorldLabelText: { minLength: 1, maxLength: types.WORLD_MAX_LABEL_CHARS },
        WorldScalarText: { maxLength: types.WORLD_MAX_PARAM_CHARS },
        WorldScalars: { maxProperties: types.WORLD_MAX_PARAMS },
        WorldRotation: { description: 'Unit quaternion [x, y, z, w]; its length must be within 0.1 of 1' },
        WorldShape: { description: 'size: box [x, y, z], sphere [radius], cylinder, capsule and cone [radius, height], torus [radius, tube]' },
      },
    );
    await expect(file).toMatchFileSnapshot('../../../protocol/world-messages.schema.json');
  });
});
