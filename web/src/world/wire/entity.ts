/** What is in the world: its things, its physics and what happens in it. Each has one schema, which its type comes from. */
import * as z from 'zod/mini';
import {
  AUDIO_ZONE_MAX_FADE_S, AUDIO_ZONE_MAX_GAIN, AUDIO_ZONE_MAX_LOWPASS_HZ, AUDIO_ZONE_MAX_PRIORITY, AUDIO_ZONE_MAX_TARGETS,
  AUDIO_ZONE_MIN_FADE_S, AUDIO_ZONE_MIN_LOWPASS_HZ, AUDIO_ZONE_MIN_PRIORITY, AUDIO_ZONE_PROFILES, AUDIO_ZONE_TARGETS,
  WORLD_BOUNDS_M, WORLD_MAX_GRAVITY, WORLD_MAX_LABEL_CHARS, WORLD_MAX_MASS_KG, WORLD_MAX_MODEL_SCALE, WORLD_MAX_PARAMS, WORLD_MAX_PARAM_CHARS,
  WORLD_MAX_REF_DISTANCE_M, WORLD_MAX_SCALE, WORLD_MAX_SIZE_M, WORLD_MAX_SPEED, WORLD_MAX_TAGS, WORLD_MIN_MASS_KG, WORLD_MIN_MODEL_SCALE,
  WORLD_MIN_REF_DISTANCE_M, WORLD_MIN_SCALE, WORLD_MIN_SIZE_M, WORLD_NID_GUEST_MAX, WORLD_NID_GUEST_MIN, WORLD_NID_HOST_MAX, WORLD_NID_HOST_MIN,
  WORLD_PARAM_KEY_PATTERN,
} from './limits.ts';
import { exactly, flag, listOf, maybe, oneOf, vec3, wholeWithin, within } from '../../protocol/parts.ts';
import { assetHash, color, engine, quat, textWithin, worldId } from './parts.ts';

export const position = vec3(WORLD_BOUNDS_M);
const velocity = vec3(WORLD_MAX_SPEED);
/** The world has two sides: 0, the host, and 1, the guest. */
export const side = wholeWithin(0, 1);
export const nid = wholeWithin(WORLD_NID_HOST_MIN, WORLD_NID_GUEST_MAX);

/** Network ids the given side may allocate, inclusive. */
export function nidRange(peerId: number): [min: number, max: number] {
  return peerId === 0 ? [WORLD_NID_HOST_MIN, WORLD_NID_HOST_MAX] : [WORLD_NID_GUEST_MIN, WORLD_NID_GUEST_MAX];
}

/** What the numbers of a shape's `size` are, in metres. */
export const SHAPE_SIZES = {
  /** Full extents. */
  box: ['x', 'y', 'z'],
  sphere: ['radius'],
  /** These three stand along +Y. */
  cylinder: ['radius', 'height'],
  /** Its height includes both round ends. */
  capsule: ['radius', 'height'],
  cone: ['radius', 'height'],
  /** Lies in the XZ plane. */
  torus: ['radius', 'tube'],
} as const;
export type ShapeKind = keyof typeof SHAPE_SIZES;
export const SHAPE_KINDS = Object.keys(SHAPE_SIZES) as ShapeKind[];

function wrongSize({ kind, size }: { kind: ShapeKind; size: readonly number[] }): string | null {
  const names = SHAPE_SIZES[kind];
  if (size.length !== names.length) return `a ${kind} needs [${names.join(', ')}] in metres`;
  if (kind === 'capsule' && size[1] < 2 * size[0]) return "a capsule's height includes both round ends, so it must be at least twice the radius";
  if (kind === 'torus' && size[1] > size[0]) return "a torus's tube must not be larger than its radius";
  return null;
}

/** A primitive, centred on the entity's origin. */
const shape = exactly({
  kind: oneOf(SHAPE_KINDS),
  size: z.array(within(WORLD_MIN_SIZE_M, WORLD_MAX_SIZE_M), 'must be a list of sizes in metres'),
}).check(z.refine((s) => wrongSize(s) === null, { path: ['size'], error: (issue) => wrongSize(issue.input as WorldShape) ?? '' }));
export type WorldShape = z.infer<typeof shape>;

const material = exactly({
  /** Default `#cccccc`. */
  color: maybe(color),
  emissive: maybe(color),
  /** Default 1. */
  opacity: maybe(within(0, 1)),
  metalness: maybe(within(0, 1)),
  roughness: maybe(within(0, 1)),
  /** A picture shown on the `shape`, multiplied by `color`, which is then white by default. */
  texture: maybe(assetHash),
});
export type WorldMaterial = z.infer<typeof material>;

export const BODY_TYPES = ['dynamic', 'fixed', 'kinematic'] as const;
/**
 * Presence of `body` puts the entity into the physics world; its collider is its `shape`. Local
 * callers cannot make a body without a shape, but one side removing the shape while the other adds
 * a body does: such a body is stored, and is not simulated until the entity has a shape again.
 */
const body = exactly({
  type: oneOf(BODY_TYPES),
  /** kg, dynamic bodies only. Default 1. */
  mass: maybe(within(WORLD_MIN_MASS_KG, WORLD_MAX_MASS_KG)),
  /** Default 0.3. */
  restitution: maybe(within(0, 1)),
  /** Default 0.6. */
  friction: maybe(within(0, 2)),
  /** Default 0.05, both. */
  linear_damping: maybe(within(0, 100)),
  angular_damping: maybe(within(0, 100)),
  /** Default 1. */
  gravity_scale: maybe(within(-10, 10)),
  /** Reports overlaps as events and collides with nothing. */
  sensor: maybe(flag),
});
export type WorldBody = z.infer<typeof body>;
export type BodyType = WorldBody['type'];

const labelText = textWithin(1, WORLD_MAX_LABEL_CHARS);
const label = exactly({
  text: labelText,
  /** Text height in metres. Default 0.08. */
  size: maybe(within(0.01, 2)),
  color: maybe(color),
});
export type WorldLabel = z.infer<typeof label>;

/** A GLB drawn in place of the `shape`, which stays the collider and what a pointer hits. */
const model = exactly({
  asset: assetHash,
  /** Uniform, on top of the entity's `scale`. Default 1: glTF is in metres. */
  scale: maybe(within(WORLD_MIN_MODEL_SCALE, WORLD_MAX_MODEL_SCALE)),
  /** Metres from the entity's position to the model's origin, in the entity's frame before its `scale`. */
  offset: maybe(position),
});
export type WorldModel = z.infer<typeof model>;

/** Heard from where the entity is. */
const sound = exactly({
  asset: assetHash,
  /** Default 1. */
  volume: maybe(within(0, 1)),
  loop: maybe(flag),
  /** Start when the entity is spawned or gets this sound; otherwise a `play` event starts it. */
  autoplay: maybe(flag),
  /** Metres within which it is at full volume. Default 1. */
  ref_distance: maybe(within(WORLD_MIN_REF_DISTANCE_M, WORLD_MAX_REF_DISTANCE_M)),
});
export type WorldSound = z.infer<typeof sound>;

const audioTargets = listOf(oneOf(AUDIO_ZONE_TARGETS), AUDIO_ZONE_MAX_TARGETS, 'audio targets');

/** Per-listener audio effect applied while inside the entity's `shape`. */
const audioZone = exactly({
  /** Default `normal`. */
  profile: maybe(oneOf(AUDIO_ZONE_PROFILES)),
  /** Linear gain multiplier (0 mutes, 1 normal, up to 2 boost). Default 1. */
  gain: maybe(within(0, AUDIO_ZONE_MAX_GAIN)),
  /** Higher wins on overlap; ties go to smaller shape volume, then id. Default 0. */
  priority: maybe(wholeWithin(AUDIO_ZONE_MIN_PRIORITY, AUDIO_ZONE_MAX_PRIORITY)),
  /** Sound categories affected. Default `['all']`. */
  targets: maybe(audioTargets),
  /** Smoothing time in seconds when entering or leaving. Default 0.15. */
  fade_s: maybe(within(AUDIO_ZONE_MIN_FADE_S, AUDIO_ZONE_MAX_FADE_S)),
  /** Override the profile's low-pass cutoff frequency (Hz). */
  lowpass_hz: maybe(within(AUDIO_ZONE_MIN_LOWPASS_HZ, AUDIO_ZONE_MAX_LOWPASS_HZ)),
  /** Override the profile's reverb/echo wet mix (0..1). */
  wet: maybe(within(0, 1)),
  /** Opt-in: mute the local player's outgoing microphone to others while inside. */
  mute_mic: maybe(flag),
});
export type WorldAudioZone = z.infer<typeof audioZone>;

/** Uniform, default 1. */
const scale = within(WORLD_MIN_SCALE, WORLD_MAX_SCALE);
/** Free-form handles for rule sets and agents. */
const tags = listOf(worldId, WORLD_MAX_TAGS, 'tags');

/** The parts an entity may have or lack. */
const components = {
  scale: maybe(scale),
  shape: maybe(shape),
  material: maybe(material),
  body: maybe(body),
  /** A player can pick it up; picking it up takes ownership. */
  grabbable: maybe(flag),
  label: maybe(label),
  tags: maybe(tags),
  model: maybe(model),
  sound: maybe(sound),
  audio_zone: maybe(audioZone),
};

export const entity = exactly({
  id: worldId,
  nid,
  /** The side that spawned it. Never changes. */
  creator: side,
  /** The side that simulates it now and streams its body state. */
  owner: side,
  /** Room frame, metres, +Y up; the floor is y = 0. */
  pos: position,
  rot: quat,
  ...components,
}).check(
  z.refine((e) => e.nid >= nidRange(e.creator)[0] && e.nid <= nidRange(e.creator)[1], {
    path: ['nid'],
    error: (issue) => {
      const { creator, nid: given } = issue.input as WorldEntity;
      return `must be from ${nidRange(creator).join(' to ')} for creator ${creator}, got ${given}`;
    },
  }),
);
export type WorldEntity = z.infer<typeof entity>;

/** What a caller gives `WorldStore.spawn`: the store fills in `nid`, `creator`, `owner` and defaults. */
export const entitySpec = exactly({
  /** The store makes one (`<kind>-<n>`) when it is left out. */
  id: maybe(worldId),
  /** Default `[0, 1, 0]`. */
  pos: maybe(position),
  rot: maybe(quat),
  ...components,
});
export type EntitySpec = z.infer<typeof entitySpec>;

/**
 * A change to an entity. Each key replaces that component whole; `null` removes an optional one;
 * an absent key leaves it alone.
 */
export const entityPatch = exactly({
  pos: maybe(position),
  rot: maybe(quat),
  scale: maybe(z.nullable(scale)),
  shape: maybe(z.nullable(shape)),
  material: maybe(z.nullable(material)),
  body: maybe(z.nullable(body)),
  grabbable: maybe(z.nullable(flag)),
  label: maybe(z.nullable(label)),
  tags: maybe(z.nullable(tags)),
  model: maybe(z.nullable(model)),
  sound: maybe(z.nullable(sound)),
  audio_zone: maybe(z.nullable(audioZone)),
  /** m/s and rad/s. Set together with `pos`/`rot` to launch or stop a body; not stored on the entity. */
  linvel: maybe(velocity),
  angvel: maybe(velocity),
});
export type EntityPatch = z.infer<typeof entityPatch>;

const scalarError = `must be a number, true/false or text of at most ${WORLD_MAX_PARAM_CHARS} characters`;
const scalarText = z.string().check(z.refine((text) => [...text].length <= WORLD_MAX_PARAM_CHARS, scalarError));
/** Named numbers, texts and yes-or-noes. */
const scalars = z
  .record(
    z.string().check(z.regex(WORLD_PARAM_KEY_PATTERN)),
    z.union([z.number(), z.boolean(), scalarText], scalarError),
    { error: (issue) => (issue.code === 'invalid_key' ? 'is not a valid name; use up to 48 letters, digits and "_", starting with a letter' : 'must be an object') },
  )
  .check(z.refine((entries) => Object.keys(entries).length <= WORLD_MAX_PARAMS, `has too many entries: at most ${WORLD_MAX_PARAMS} are allowed`));

/**
 * Which physics the room runs. Changing it at any time swaps the engine under the live world.
 * `engine` names a registered `PhysicsBackend`: built in are `none`, `simple` and `rapier`,
 * and `box3d` as a trial.
 */
export const physicsConfig = exactly({
  engine,
  /** m/s². */
  gravity: vec3(WORLD_MAX_GRAVITY),
  /** Default 1. 0 freezes the simulation. */
  time_scale: maybe(within(0, 4)),
  /** An infinite floor at y = 0. Default true. */
  floor: maybe(flag),
  /** Engine-specific settings. */
  params: maybe(scalars),
});
export type PhysicsConfig = z.infer<typeof physicsConfig>;

export const worldEvent = exactly({
  /** `contact`, `enter`, `leave`, `grab`, `release`, `play`, `stop`, or a rule set's own name. */
  name: worldId,
  id: maybe(worldId),
  other: maybe(worldId),
  /** The player involved, if any. */
  peer_id: maybe(side),
  data: maybe(scalars),
});
export type WorldEvent = z.infer<typeof worldEvent>;

/** The parts that protocol/world-messages.schema.json names. */
export const ENTITY_SCHEMAS = {
  WorldEntity: entity, WorldPatch: entityPatch, WorldPhysics: physicsConfig, WorldEvent: worldEvent, WorldShape: shape, WorldMaterial: material,
  WorldBody: body, WorldLabel: label, WorldLabelText: labelText, WorldModel: model, WorldSound: sound, WorldAudioZone: audioZone, WorldTags: tags, WorldScale: scale,
  WorldScalars: scalars, WorldScalarText: scalarText, WorldPosition: position, WorldVelocity: velocity, WorldRotation: quat, WorldId: worldId,
  WorldEngine: engine, WorldColor: color, WorldAssetHash: assetHash, WorldNid: nid, WorldPeerId: side,
};
