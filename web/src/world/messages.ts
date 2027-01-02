/**
 * Validation of everything that can enter the world, from the peer or from a local agent.
 * The `validate*` functions return a clean copy holding only known fields, or throw a
 * `WorldError` that says what to change: agents see the text as a tool error.
 */
import type * as z from 'zod/mini';
import { WORLD_MAX_MESSAGE_BYTES, WorldError, type EntityPatch, type EntitySpec, type PhysicsConfig, type WorldEntity, type WorldEvent, type WorldMessage } from './types.ts';
import { entity, entityPatch, entitySpec, physicsConfig, worldEvent } from './wire/entity.ts';
import { worldMessage } from './wire/messages.ts';

const utf8 = new TextEncoder();

export function utf8Length(text: string): number {
  return utf8.encode(text).byteLength;
}

/** `value` without the fields that are there but undefined: scripts and agents leave out a field that way too. */
function withoutUndefined(value: unknown): unknown {
  if (Array.isArray(value)) return Array.from(value, withoutUndefined);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).flatMap(([key, v]) => (v === undefined ? [] : [[key, withoutUndefined(v)]])));
}

/** `entity.pos[1]` */
const pathIn = (what: string, path: readonly PropertyKey[]): string =>
  path.reduce<string>((to, key) => (typeof key === 'number' ? `${to}[${key}]` : to ? `${to}.${String(key)}` : String(key)), what);

/** A clean copy of `value`. Throws a `WorldError` about its first fault; a name that is not known comes before the others. */
function parsed<T extends z.ZodMiniType>(schema: T, value: unknown, what: string): z.infer<T> {
  const result = schema.safeParse(withoutUndefined(value));
  if (result.success) return result.data;
  const { issues } = result.error;
  const issue = issues.find(({ code }) => code === 'unrecognized_keys') ?? issues[0];
  throw new WorldError('invalid', `${pathIn(what, issue.path) || 'message'}: ${issue.message}`);
}

/**
 * A body collides as the entity's shape, so a caller must not make one without. Not asked of what
 * the peer sends: two changes that are each fine can add up to this (see `WorldBody`).
 */
export function requireShapeForBody({ shape, body }: { shape?: unknown; body?: unknown }, path: string): void {
  if (body !== undefined && shape === undefined) {
    throw new WorldError('invalid', `${path}: has a body but no shape; a body needs a shape to collide with (add "shape", or leave out "body")`);
  }
}

/**
 * An audio zone covers the entity's shape, so a local caller must not make one without. Not
 * asked of what the peer sends: two changes that are each fine can add up to this.
 */
export function requireShapeForAudioZone({ shape, audio_zone: zone }: { shape?: unknown; audio_zone?: unknown }, path: string): void {
  if (zone !== undefined && shape === undefined) {
    throw new WorldError('invalid', `${path}: has an audio_zone but no shape; an audio zone needs a shape to define its region (add "shape", or leave out "audio_zone")`);
  }
}

export function validateEntitySpec(value: unknown): EntitySpec {
  const spec = parsed(entitySpec, value, 'entity');
  requireShapeForBody(spec, 'entity');
  requireShapeForAudioZone(spec, 'entity');
  return spec;
}

export const validateEntity = (value: unknown): WorldEntity => parsed(entity, value, 'entity');
/** Checks the patch alone, not the entity that results. */
export const validatePatch = (value: unknown): EntityPatch => parsed(entityPatch, value, 'patch');
export const validatePhysicsConfig = (value: unknown): PhysicsConfig => parsed(physicsConfig, value, 'physics');
export const validateEvent = (value: unknown): WorldEvent => parsed(worldEvent, value, 'event');

/** A copy of the entity as it would be after `patch`, which must be validated. */
export function applyPatch(before: Readonly<WorldEntity>, patch: Readonly<EntityPatch>): WorldEntity {
  const next = { ...before } as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'linvel' || key === 'angvel') continue;
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return next as unknown as WorldEntity;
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
  const message = parsed(worldMessage, value, '');
  assertMessageSize(message);
  return message;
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

export function isWorldMessage(value: unknown): value is WorldMessage {
  try {
    parseWorldMessage(value);
    return true;
  } catch {
    return false;
  }
}
