/**
 * Validation of everything that can enter the world, from the peer or from a local agent.
 * The `validate*` functions return a clean copy holding only known fields, or throw a
 * `WorldError` that says what to change: agents see the text as a tool error.
 */
import type { QuatTuple, Vec3Tuple } from '../protocol/packets.ts';
import { MAX_VOLUME } from '../ui/soundOptions.ts';
import { PUPPET_VOICES, type PuppetVoice } from './puppetSpeech.ts';
import { ROOM_ID_PATTERN, ROOM_NAME_MAX_CHARS } from './rooms/roomIds.ts';
import {
  WORLD_ASSET_PATTERN,
  WORLD_ASSET_TYPES,
  WORLD_ACTOR_STATES,
  WORLD_BOUNDS_M,
  WORLD_MAX_ACTOR_NAME_CHARS,
  WORLD_VOICE_MAX_PARTS,
  WORLD_VOICE_PART_CHARS,
  type WorldActorState,
  WORLD_COLOR_PATTERN,
  WORLD_ENGINE_PATTERN,
  WORLD_ID_PATTERN,
  WORLD_MAX_ASSET_BYTES,
  WORLD_MAX_ENGINES,
  WORLD_MAX_ENTITIES_HELD,
  WORLD_MAX_GRAVITY,
  WORLD_MAX_LABEL_CHARS,
  WORLD_MAX_MASS_KG,
  WORLD_MAX_MESSAGE_BYTES,
  WORLD_MAX_MODEL_SCALE,
  WORLD_MAX_PARAMS,
  WORLD_MAX_PARAM_CHARS,
  WORLD_MAX_REF_DISTANCE_M,
  WORLD_MAX_REV,
  WORLD_MAX_SCALE,
  WORLD_MAX_SIZE_M,
  WORLD_MAX_SPEED,
  WORLD_MAX_TAGS,
  WORLD_MIN_MASS_KG,
  WORLD_MIN_MODEL_SCALE,
  WORLD_MIN_REF_DISTANCE_M,
  WORLD_MIN_SCALE,
  WORLD_MIN_SIZE_M,
  WORLD_NID_GUEST_MAX,
  WORLD_NID_GUEST_MIN,
  WORLD_NID_HOST_MAX,
  WORLD_NID_HOST_MIN,
  WORLD_PARAM_KEY_PATTERN,
  WORLD_QUAT_TOLERANCE,
  WORLD_SCRIPT_MAX_PARTS,
  WORLD_VERSION,
  WorldError,
  type EntityPatch,
  type EntitySpec,
  type PhysicsConfig,
  type ShapeKind,
  type WorldActorMessage,
  type WorldAssetMessage,
  type WorldAssetMime,
  type WorldBehaviorsMessage,
  type WorldBody,
  type WorldEntity,
  type WorldEvent,
  type WorldLabel,
  type WorldMaterial,
  type WorldMessage,
  type WorldModel,
  type WorldScriptMessage,
  type WorldShape,
  type WorldSound,
  type WorldRoomMessage,
  type WorldTalkMessage,
  type WorldVoiceMessage,
} from './types.ts';

const utf8 = new TextEncoder();

export function utf8Length(text: string): number {
  return utf8.encode(text).byteLength;
}

type Obj = Record<string, unknown>;
type Scalars = Record<string, number | string | boolean>;

function fail(path: string, problem: string): never {
  throw new WorldError('invalid', `${path}: ${problem}`);
}

function show(v: unknown): string {
  if (typeof v === 'string') return JSON.stringify(v.length > 60 ? `${v.slice(0, 60)}…` : v);
  if (Array.isArray(v)) return 'a list';
  return typeof v === 'object' && v !== null ? 'an object' : String(v);
}

function parseObject(v: unknown, path: string): Obj {
  if (!v || typeof v !== 'object' || Array.isArray(v)) fail(path, `must be an object, got ${show(v)}`);
  return v as Obj;
}

function rejectUnknownKeys(o: Obj, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(o)) {
    if (o[key] !== undefined && !allowed.includes(key)) {
      fail(path, `unknown field ${show(key)}; allowed: ${allowed.join(', ')}`);
    }
  }
}

function parseNumber(v: unknown, path: string, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) {
    fail(path, `must be a number from ${min} to ${max}, got ${show(v)}`);
  }
  return v;
}

function parseInteger(v: unknown, path: string, min: number, max: number): number {
  if (!Number.isInteger(parseNumber(v, path, min, max))) fail(path, `must be a whole number, got ${show(v)}`);
  return v as number;
}

function parseBoolean(v: unknown, path: string): boolean {
  if (typeof v !== 'boolean') fail(path, `must be true or false, got ${show(v)}`);
  return v;
}

function parseId(v: unknown, path: string): string {
  if (typeof v !== 'string' || !WORLD_ID_PATTERN.test(v)) {
    fail(path, `must be 1-48 characters of a-z, 0-9, "-" and "_", starting with a letter or digit, got ${show(v)}`);
  }
  return v;
}

function parseColor(v: unknown, path: string): string {
  if (typeof v !== 'string' || !WORLD_COLOR_PATTERN.test(v)) {
    fail(path, `must be a lower-case "#rrggbb" colour such as "#ff8800", got ${show(v)}`);
  }
  return v;
}

function parseAsset(v: unknown, path: string): string {
  if (typeof v !== 'string' || !WORLD_ASSET_PATTERN.test(v)) {
    fail(path, `must be an asset's hash, the 64 lower-case hex digits that uploading it returned, got ${show(v)}`);
  }
  return v;
}

function parseEngine(v: unknown, path: string): string {
  if (typeof v !== 'string' || !WORLD_ENGINE_PATTERN.test(v)) {
    fail(path, `must be a physics engine name such as "simple", got ${show(v)}`);
  }
  return v;
}

/** The world has two sides: 0, the host, and 1, the guest. */
function parsePeerId(v: unknown, path: string): number {
  return parseInteger(v, path, 0, 1);
}

function parseRev(v: unknown, path: string): number {
  return parseInteger(v, path, 1, WORLD_MAX_REV);
}

function parseNid(v: unknown, path: string): number {
  return parseInteger(v, path, WORLD_NID_HOST_MIN, WORLD_NID_GUEST_MAX);
}

function parseVec3(v: unknown, path: string, limit: number): Vec3Tuple {
  if (!Array.isArray(v) || v.length !== 3) fail(path, `must be a list of 3 numbers [x, y, z], got ${show(v)}`);
  return [0, 1, 2].map((i) => parseNumber(v[i], `${path}[${i}]`, -limit, limit)) as Vec3Tuple;
}

function parseQuat(v: unknown, path: string): QuatTuple {
  if (!Array.isArray(v) || v.length !== 4) fail(path, `must be a quaternion [x, y, z, w], got ${show(v)}`);
  const q = [0, 1, 2, 3].map((i) => parseNumber(v[i], `${path}[${i}]`, -2, 2)) as QuatTuple;
  const len = Math.hypot(...q);
  if (Math.abs(len - 1) > WORLD_QUAT_TOLERANCE) {
    fail(path, `must be a unit quaternion [x, y, z, w]; its length is ${len.toFixed(3)}, not 1`);
  }
  return [q[0] / len, q[1] / len, q[2] / len, q[3] / len];
}

const SHAPE_SIZES: Record<ShapeKind, readonly string[]> = {
  box: ['x', 'y', 'z'],
  sphere: ['radius'],
  cylinder: ['radius', 'height'],
  capsule: ['radius', 'height'],
  cone: ['radius', 'height'],
  torus: ['radius', 'tube'],
};

function parseShape(v: unknown, path: string): WorldShape {
  const o = parseObject(v, path);
  rejectUnknownKeys(o, ['kind', 'size'], path);
  if (typeof o.kind !== 'string' || !Object.hasOwn(SHAPE_SIZES, o.kind)) {
    fail(`${path}.kind`, `must be one of ${Object.keys(SHAPE_SIZES).join(', ')}, got ${show(o.kind)}`);
  }
  const kind = o.kind as ShapeKind;
  const names = SHAPE_SIZES[kind];
  const given = o.size;
  if (!Array.isArray(given) || given.length !== names.length) {
    fail(`${path}.size`, `a ${kind} needs [${names.join(', ')}] in metres`);
  }
  const size = names.map((name, i) =>
    parseNumber(given[i], `${path}.size[${i}] (${name})`, WORLD_MIN_SIZE_M, WORLD_MAX_SIZE_M),
  );
  if (kind === 'capsule' && size[1] < 2 * size[0]) {
    fail(`${path}.size`, 'a capsule\'s height includes both round ends, so it must be at least twice the radius');
  }
  if (kind === 'torus' && size[1] > size[0]) {
    fail(`${path}.size`, 'a torus\'s tube must not be larger than its radius');
  }
  return { kind, size };
}

type FieldParser = (v: unknown, path: string) => unknown;

/** Parses an object whose fields are all optional, keeping those that are set. */
function parseFields(v: unknown, path: string, fields: Record<string, FieldParser>): Obj {
  const o = parseObject(v, path);
  rejectUnknownKeys(o, Object.keys(fields), path);
  const out: Obj = {};
  for (const [key, parse] of Object.entries(fields)) {
    if (o[key] !== undefined) out[key] = parse(o[key], `${path}.${key}`);
  }
  return out;
}

const range =
  (min: number, max: number): FieldParser =>
  (v, path) =>
    parseNumber(v, path, min, max);

const MATERIAL_FIELDS: Record<string, FieldParser> = {
  color: parseColor,
  emissive: parseColor,
  opacity: range(0, 1),
  metalness: range(0, 1),
  roughness: range(0, 1),
  texture: parseAsset,
};

const MODEL_FIELDS: Record<string, FieldParser> = {
  asset: parseAsset,
  scale: range(WORLD_MIN_MODEL_SCALE, WORLD_MAX_MODEL_SCALE),
  offset: (v, path) => parseVec3(v, path, WORLD_BOUNDS_M),
};

function parseModel(v: unknown, path: string): WorldModel {
  const model = parseFields(v, path, MODEL_FIELDS);
  if (model.asset === undefined) parseAsset(undefined, `${path}.asset`);
  return model as unknown as WorldModel;
}

const SOUND_FIELDS: Record<string, FieldParser> = {
  asset: parseAsset,
  volume: range(0, 1),
  loop: parseBoolean,
  autoplay: parseBoolean,
  ref_distance: range(WORLD_MIN_REF_DISTANCE_M, WORLD_MAX_REF_DISTANCE_M),
};

function parseSound(v: unknown, path: string): WorldSound {
  const sound = parseFields(v, path, SOUND_FIELDS);
  if (sound.asset === undefined) parseAsset(undefined, `${path}.asset`);
  return sound as unknown as WorldSound;
}

function parseBodyType(v: unknown, path: string): string {
  if (v !== 'dynamic' && v !== 'fixed' && v !== 'kinematic') {
    fail(path, `must be "dynamic", "fixed" or "kinematic", got ${show(v)}`);
  }
  return v;
}

const BODY_FIELDS: Record<string, FieldParser> = {
  type: parseBodyType,
  mass: range(WORLD_MIN_MASS_KG, WORLD_MAX_MASS_KG),
  restitution: range(0, 1),
  friction: range(0, 2),
  linear_damping: range(0, 100),
  angular_damping: range(0, 100),
  gravity_scale: range(-10, 10),
  sensor: parseBoolean,
};

function parseBody(v: unknown, path: string): WorldBody {
  const body = parseFields(v, path, BODY_FIELDS);
  if (body.type === undefined) parseBodyType(undefined, `${path}.type`);
  return body as unknown as WorldBody;
}

/** Counted in characters, not UTF-16 units, as JSON Schema's `maxLength` does. */
function parseLabelText(v: unknown, path: string): string {
  if (typeof v !== 'string' || v.length === 0 || [...v].length > WORLD_MAX_LABEL_CHARS) {
    fail(path, `must be text of 1 to ${WORLD_MAX_LABEL_CHARS} characters`);
  }
  return v;
}

const LABEL_FIELDS: Record<string, FieldParser> = {
  text: parseLabelText,
  size: range(0.01, 2),
  color: parseColor,
};

function parseLabel(v: unknown, path: string): WorldLabel {
  const label = parseFields(v, path, LABEL_FIELDS);
  if (label.text === undefined) parseLabelText(undefined, `${path}.text`);
  return label as unknown as WorldLabel;
}

function parseTags(v: unknown, path: string): string[] {
  if (!Array.isArray(v) || v.length > WORLD_MAX_TAGS) fail(path, `must be a list of at most ${WORLD_MAX_TAGS} tags`);
  return Array.from(v, (tag, i) => parseId(tag, `${path}[${i}]`));
}

function parseScalars(v: unknown, path: string): Scalars {
  const o = parseObject(v, path);
  const keys = Object.keys(o).filter((key) => o[key] !== undefined);
  if (keys.length > WORLD_MAX_PARAMS) fail(path, `has ${keys.length} entries, at most ${WORLD_MAX_PARAMS} are allowed`);
  const out: Scalars = {};
  for (const key of keys) {
    if (!WORLD_PARAM_KEY_PATTERN.test(key)) {
      fail(path, `${show(key)} is not a valid name; use up to 48 letters, digits and "_", starting with a letter`);
    }
    const value = o[key];
    const ok =
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value)) ||
      (typeof value === 'string' && [...value].length <= WORLD_MAX_PARAM_CHARS);
    if (!ok) {
      fail(`${path}.${key}`, `must be a number, true/false or text of at most ${WORLD_MAX_PARAM_CHARS} characters`);
    }
    out[key] = value as number | string | boolean;
  }
  return out;
}

const parsePos: FieldParser = (v, path) => parseVec3(v, path, WORLD_BOUNDS_M);
const parseVelocity: FieldParser = (v, path) => parseVec3(v, path, WORLD_MAX_SPEED);

/** The optional parts of an entity: absent, or in a patch `null` to remove them. */
const COMPONENT_FIELDS: Record<string, FieldParser> = {
  scale: range(WORLD_MIN_SCALE, WORLD_MAX_SCALE),
  shape: parseShape,
  material: (v, path) => parseFields(v, path, MATERIAL_FIELDS) as WorldMaterial,
  body: parseBody,
  grabbable: parseBoolean,
  label: parseLabel,
  tags: parseTags,
  model: parseModel,
  sound: parseSound,
};

const SPEC_FIELDS: Record<string, FieldParser> = {
  id: parseId,
  pos: parsePos,
  rot: parseQuat,
  ...COMPONENT_FIELDS,
};

const PATCH_FIELDS: Record<string, FieldParser> = {
  pos: parsePos,
  rot: parseQuat,
  ...Object.fromEntries(
    Object.entries(COMPONENT_FIELDS).map(([key, parse]): [string, FieldParser] => [
      key,
      (v, path) => (v === null ? null : parse(v, path)),
    ]),
  ),
  linvel: parseVelocity,
  angvel: parseVelocity,
};

const ENTITY_FIELDS: Record<string, FieldParser> = {
  nid: parseNid,
  creator: parsePeerId,
  owner: parsePeerId,
  ...SPEC_FIELDS,
};

/**
 * A body collides as the entity's shape, so a caller must not make one without. Not asked of what
 * the peer sends: two changes that are each fine can add up to this (see `WorldBody`).
 */
export function requireShapeForBody(entity: { shape?: unknown; body?: unknown }, path: string): void {
  if (entity.body !== undefined && entity.shape === undefined) {
    fail(path, 'has a body but no shape; a body needs a shape to collide with (add "shape", or leave out "body")');
  }
}

export function validateEntitySpec(value: unknown): EntitySpec {
  const spec = parseFields(value, 'entity', SPEC_FIELDS) as EntitySpec;
  requireShapeForBody(spec, 'entity');
  return spec;
}

export function validateEntity(value: unknown): WorldEntity {
  const entity = parseFields(value, 'entity', ENTITY_FIELDS) as unknown as WorldEntity;
  for (const key of ['id', 'nid', 'creator', 'owner', 'pos', 'rot'] as const) {
    if (entity[key] === undefined) fail(`entity.${key}`, 'is required');
  }
  const [min, max] = nidRange(entity.creator);
  if (entity.nid < min || entity.nid > max) {
    fail('entity.nid', `must be from ${min} to ${max} for creator ${entity.creator}, got ${entity.nid}`);
  }
  return entity;
}

/** Checks the patch alone, not the entity that results. */
export function validatePatch(value: unknown): EntityPatch {
  return parseFields(value, 'patch', PATCH_FIELDS) as EntityPatch;
}

/** A copy of the entity as it would be after `patch`, which must be validated. */
export function applyPatch(entity: Readonly<WorldEntity>, patch: Readonly<EntityPatch>): WorldEntity {
  const next = { ...entity } as unknown as Obj;
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'linvel' || key === 'angvel') continue;
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return next as unknown as WorldEntity;
}

export function validatePhysicsConfig(value: unknown): PhysicsConfig {
  const physics = parseFields(value, 'physics', {
    engine: parseEngine,
    gravity: (v, path) => parseVec3(v, path, WORLD_MAX_GRAVITY),
    time_scale: range(0, 4),
    floor: parseBoolean,
    params: parseScalars,
  });
  if (physics.engine === undefined) fail('physics.engine', 'is required, for example "simple"');
  if (physics.gravity === undefined) fail('physics.gravity', 'is required, for example [0, -9.81, 0]');
  return physics as unknown as PhysicsConfig;
}

export function validateEvent(value: unknown): WorldEvent {
  const event = parseFields(value, 'event', {
    name: parseId,
    id: parseId,
    other: parseId,
    peer_id: parsePeerId,
    data: parseScalars,
  });
  if (event.name === undefined) parseId(undefined, 'event.name');
  return event as unknown as WorldEvent;
}

/** Network ids the given side may allocate, inclusive. */
export function nidRange(peerId: number): [min: number, max: number] {
  return peerId === 0 ? [WORLD_NID_HOST_MIN, WORLD_NID_HOST_MAX] : [WORLD_NID_GUEST_MIN, WORLD_NID_GUEST_MAX];
}

/** Throws when the message would not fit in one data-channel message. */
export function assertMessageSize(message: WorldMessage): void {
  const bytes = utf8Length(JSON.stringify(message));
  if (bytes > WORLD_MAX_MESSAGE_BYTES) {
    throw new WorldError('limit', `${message.type} is ${bytes} bytes; at most ${WORLD_MAX_MESSAGE_BYTES} are allowed`);
  }
}

/** A clean, normalised copy of a message from the peer. Throws `WorldError`. */
export function parseWorldMessage(value: unknown): WorldMessage {
  const message = parseMessageBody(parseObject(value, 'message'));
  assertMessageSize(message);
  return message;
}

function parseEngines(v: unknown): string[] {
  if (!Array.isArray(v) || v.length > WORLD_MAX_ENGINES) {
    fail('engines', `must be a list of at most ${WORLD_MAX_ENGINES} engine names`);
  }
  return Array.from(v, (engine, i) => parseEngine(engine, `engines[${i}]`));
}

function parseMime(v: unknown, path: string): WorldAssetMime {
  if (typeof v !== 'string' || !Object.hasOwn(WORLD_ASSET_TYPES, v)) {
    fail(path, `must be one of ${Object.keys(WORLD_ASSET_TYPES).join(', ')}, got ${show(v)}`);
  }
  return v as WorldAssetMime;
}

function parseWorldActor(m: Obj): WorldMessage {
  const { name, state } = m;
  if (typeof name !== 'string' || name.length === 0 || [...name].length > WORLD_MAX_ACTOR_NAME_CHARS) {
    fail('name', `must be text of 1 to ${WORLD_MAX_ACTOR_NAME_CHARS} characters`);
  }
  if (!WORLD_ACTOR_STATES.includes(state as WorldActorState)) fail('state', `must be one of ${WORLD_ACTOR_STATES.join(', ')}, got ${show(state)}`);
  const color =
    m.color === undefined
      ? undefined
      : typeof m.color === 'string' && /^#[0-9a-f]{6}$/i.test(m.color)
        ? m.color.toLowerCase()
        : fail('color', 'must be a #rrggbb hex colour');
  return {
    type: 'world_actor',
    id: parseId(m.id, 'id'),
    name: name as string,
    pos: parseVec3(m.pos, 'pos', WORLD_BOUNDS_M),
    rot: parseQuat(m.rot, 'rot'),
    state: state as WorldActorState,
    ...(m.agent === undefined ? {} : { agent: m.agent === true ? (true as const) : fail('agent', 'must be true where it is given') }),
    ...(color !== undefined ? { color } : {}),
    ...(m.busy === undefined ? {} : { busy: m.busy === true ? (true as const) : fail('busy', 'must be true where it is given') }),
    ...(m.hands === undefined
      ? {}
      : Array.isArray(m.hands) && m.hands.length === 2
        ? { hands: [parseVec3(m.hands[0], 'hands[0]', WORLD_BOUNDS_M), parseVec3(m.hands[1], 'hands[1]', WORLD_BOUNDS_M)] as [Vec3Tuple, Vec3Tuple] }
        : fail('hands', 'must be the positions of the left and the right hand')),
  };
}

/** What is said about puppets' voices: the sound itself, who listens, who talks, and which puppet is held or silent. */
function parseVoiceMessage(m: Obj): WorldVoiceMessage {
  switch (m.type) {
    case 'world_voice_hears':
      if (typeof m.on !== 'boolean') fail('on', `must be true or false, got ${show(m.on)}`);
      return { type: 'world_voice_hears', on: m.on as boolean };
    case 'world_speaking':
      if (typeof m.on !== 'boolean') fail('on', `must be true or false, got ${show(m.on)}`);
      return { type: 'world_speaking', on: m.on as boolean };
    case 'world_voice_pause':
      if (typeof m.on !== 'boolean') fail('on', `must be true or false, got ${show(m.on)}`);
      if (m.yours !== undefined && m.yours !== true) fail('yours', `must be true or absent, got ${show(m.yours)}`);
      return { type: 'world_voice_pause', actor: parseId(m.actor, 'actor'), on: m.on as boolean, ...(m.yours === true ? { yours: true as const } : {}) };
    case 'world_voice_state':
      if (!PUPPET_VOICES.includes(m.voice as PuppetVoice)) fail('voice', `must be one of ${PUPPET_VOICES.join(', ')}, got ${show(m.voice)}`);
      return { type: 'world_voice_state', actor: parseId(m.actor, 'actor'), voice: m.voice as PuppetVoice };
    case 'world_hush':
      if (m.yours !== undefined && m.yours !== true) fail('yours', `must be true or absent, got ${show(m.yours)}`);
      return { type: 'world_hush', actor: parseId(m.actor, 'actor'), ...(m.yours === true ? { yours: true as const } : {}) };
    case 'world_voice': {
      const parts = parseInteger(m.parts, 'parts', 1, WORLD_VOICE_MAX_PARTS);
      const { data } = m;
      if (typeof data !== 'string' || data.length === 0 || data.length > WORLD_VOICE_PART_CHARS || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
        fail('data', `must be 1 to ${WORLD_VOICE_PART_CHARS} characters of base64`);
      }
      return {
        type: 'world_voice',
        actor: parseId(m.actor, 'actor'),
        say: parseInteger(m.say, 'say', 0, 0xffffffff),
        part: parseInteger(m.part, 'part', 0, parts - 1),
        parts,
        data: data as string,
        ...(m.volume === undefined ? {} : { volume: parseNumber(m.volume, 'volume', 0, MAX_VOLUME) }),
      };
    }
    default:
      return fail('type', `unknown world message ${show(m.type)}`);
  }
}

/** What every message has that carries a part of a longer text (parts.ts). */
function parseTextPart(m: Obj): { part: number; parts: number; text: string } {
  const parts = parseInteger(m.parts, 'parts', 1, WORLD_SCRIPT_MAX_PARTS);
  if (typeof m.text !== 'string') fail('text', `must be text, got ${show(m.text)}`);
  return { part: parseInteger(m.part, 'part', 0, parts - 1), parts, text: m.text as string };
}

/** Which room the world shows, or the start or end of a journey to one (rooms/rooms.ts). */
function parseWorldRoom(m: Obj): WorldRoomMessage {
  if (typeof m.room !== 'string' || !ROOM_ID_PATTERN.test(m.room)) fail('room', `must be a room's id, got ${show(m.room)}`);
  if (m.name !== undefined && (typeof m.name !== 'string' || m.name.length > ROOM_NAME_MAX_CHARS)) fail('name', `must be at most ${ROOM_NAME_MAX_CHARS} characters`);
  if (m.go !== undefined && m.go !== 'leave' && m.go !== 'arrive') fail('go', `must be "leave" or "arrive", got ${show(m.go)}`);
  return { type: 'world_room', room: m.room as string, ...(m.name === undefined ? {} : { name: m.name as string }), ...(m.go === undefined ? {} : { go: m.go as 'leave' | 'arrive' }) };
}

function parseMessageBody(m: Obj): WorldMessage {
  switch (m.type) {
    case 'world_engines':
      return { type: 'world_engines', engines: parseEngines(m.engines) };
    case 'world_hello': {
      if (m.v !== WORLD_VERSION) fail('v', `must be ${WORLD_VERSION}, got ${show(m.v)}`);
      return {
        type: 'world_hello',
        v: WORLD_VERSION,
        peer_id: parsePeerId(m.peer_id, 'peer_id'),
        engines: parseEngines(m.engines),
        entities: parseInteger(m.entities, 'entities', 0, WORLD_MAX_ENTITIES_HELD),
      };
    }
    case 'world_join':
      return {
        type: 'world_join',
        rev: parseRev(m.rev, 'rev'),
        physics: validatePhysicsConfig(m.physics),
        entities: parseInteger(m.entities, 'entities', 0, WORLD_MAX_ENTITIES_HELD),
      };
    case 'world_reset':
      return { type: 'world_reset', rev: parseRev(m.rev, 'rev') };
    case 'world_physics':
      return { type: 'world_physics', rev: parseRev(m.rev, 'rev'), physics: validatePhysicsConfig(m.physics) };
    case 'world_spawn':
      return { type: 'world_spawn', rev: parseRev(m.rev, 'rev'), entity: validateEntity(m.entity) };
    case 'world_update':
      return {
        type: 'world_update',
        rev: parseRev(m.rev, 'rev'),
        id: parseId(m.id, 'id'),
        nid: parseNid(m.nid, 'nid'),
        patch: validatePatch(m.patch),
      };
    case 'world_remove':
      return { type: 'world_remove', rev: parseRev(m.rev, 'rev'), id: parseId(m.id, 'id') };
    case 'world_own':
      return {
        type: 'world_own',
        id: parseId(m.id, 'id'),
        nid: parseNid(m.nid, 'nid'),
        peer_id: parsePeerId(m.peer_id, 'peer_id'),
        seq: parseInteger(m.seq, 'seq', 1, WORLD_MAX_REV),
      };
    case 'world_event':
      return { type: 'world_event', event: validateEvent(m.event) };
    case 'world_asset_need':
      return { type: 'world_asset_need', hash: parseAsset(m.hash, 'hash') };
    case 'world_asset_none':
      return { type: 'world_asset_none', hash: parseAsset(m.hash, 'hash') };
    case 'world_asset_meta':
      return {
        type: 'world_asset_meta',
        hash: parseAsset(m.hash, 'hash'),
        size: parseInteger(m.size, 'size', 1, WORLD_MAX_ASSET_BYTES),
        mime: parseMime(m.mime, 'mime'),
      };
    case 'world_script':
      return { type: 'world_script', name: parseId(m.name, 'name'), load: parseInteger(m.load, 'load', 1, WORLD_MAX_REV), ...parseTextPart(m) };
    case 'world_behaviors_need':
      return {
        type: 'world_behaviors_need',
        req: parseInteger(m.req, 'req', 1, WORLD_MAX_REV),
        ...(m.name === undefined ? {} : { name: parseId(m.name, 'name') }),
      };
    case 'world_behaviors':
      return { type: 'world_behaviors', req: parseInteger(m.req, 'req', 1, WORLD_MAX_REV), ...parseTextPart(m) };
    case 'world_script_end':
      return { type: 'world_script_end', name: parseId(m.name, 'name') };
    case 'world_talk':
      if (typeof m.on !== 'boolean') fail('on', `must be true or false, got ${show(m.on)}`);
      return { type: 'world_talk', on: m.on as boolean };
    case 'world_room':
      return parseWorldRoom(m);
    case 'world_actor':
      return parseWorldActor(m);
    case 'world_actor_gone':
      return { type: 'world_actor_gone', id: parseId(m.id, 'id') };
    case 'world_voice_hears':
    case 'world_speaking':
    case 'world_voice_pause':
    case 'world_voice_state':
    case 'world_hush':
    case 'world_voice':
      return parseVoiceMessage(m);
    default:
      return fail('type', `unknown world message ${show(m.type)}`);
  }
}

/**
 * Hands a message of the peer's to the part of the page that its `type` is for. One that is out of range, or that
 * `take` refuses with a `WorldError`, is dropped with a warning: nothing the peer sends may throw into the channel.
 */
export function receiveWorldMessage<M extends WorldMessage = WorldMessage>(input: unknown, take: (message: M) => void): void {
  try {
    take(parseWorldMessage(input) as M);
  } catch (err) {
    if (!(err instanceof WorldError)) throw err;
    console.warn('[world] Dropped a message from the peer:', err.message);
  }
}

type BesideWorld = WorldAssetMessage | WorldScriptMessage | WorldBehaviorsMessage | WorldTalkMessage | WorldRoomMessage | WorldActorMessage | WorldVoiceMessage;

const BESIDE_WORLD: Record<BesideWorld['type'], true> = {
  // assets/worldAssets.ts
  world_asset_need: true,
  world_asset_meta: true,
  world_asset_none: true,
  // rules/rulesHost.ts, which gets them before the store
  world_script: true,
  world_script_end: true,
  // friendBehaviors.ts
  world_behaviors_need: true,
  world_behaviors: true,
  // The page plays the friend's chime (main.ts).
  world_talk: true,
  // Which room the world shows, and the journey to another (rooms/rooms.ts).
  world_room: true,
  // Agents' bodies are kept beside the world (actors.ts), and their voices played by the page (voiceShare.ts).
  world_actor: true,
  world_actor_gone: true,
  world_voice: true,
  world_voice_hears: true,
  world_speaking: true,
  world_voice_pause: true,
  world_voice_state: true,
  world_hush: true,
};

/** Whether a message only travels beside the world: it changes nothing in it, and does not end a join either. */
export function isBesideWorld(message: WorldMessage): message is BesideWorld {
  return Object.hasOwn(BESIDE_WORLD, message.type);
}

export function isWorldMessage(value: unknown): value is WorldMessage {
  try {
    parseWorldMessage(value);
    return true;
  } catch {
    return false;
  }
}
