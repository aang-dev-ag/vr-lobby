/**
 * The shared contract of the agent world ("World v1"): what an entity is, what goes over the
 * wire, and the interfaces the store, the physics backends, the scene view and the agent link
 * are written against. Design: docs/AGENT-WORLD.md. Wire spec: protocol/world.md.
 *
 * Nothing in this file may import three.js or touch the DOM: the store and the codecs run in
 * unit tests and are the model for the native client.
 */
import type { QuatTuple, Vec3Tuple } from '../protocol/packets';
import type { EntityPatch, EntitySpec, PhysicsConfig, WorldBody, WorldEntity, WorldEvent, WorldShape } from './wire/entity.ts';

export * from './wire/limits.ts';
// What is in the world and what is said about it: each has one schema in wire/, which its type comes from.
export type { BodyType, EntityPatch, EntitySpec, PhysicsConfig, ShapeKind, WorldAudioZone, WorldBody, WorldEntity, WorldEvent, WorldLabel, WorldMaterial, WorldModel, WorldShape, WorldSound } from './wire/entity.ts';
export type {
  WorldActor, WorldActorMessage, WorldAssetMessage, WorldBehaviorsMessage, WorldMessage, WorldRoomMessage, WorldScriptMessage, WorldTalkMessage,
  WorldVoiceMessage,
} from './wire/messages.ts';

/** What a room has until somebody chooses otherwise. */
export const DEFAULT_PHYSICS: PhysicsConfig = { engine: 'box3d', gravity: [0, -9.81, 0] };
/** What builds before 2027-01-02 had instead: nobody's choice either, where it comes from one of them. */
export const OLD_DEFAULT_PHYSICS: PhysicsConfig = { engine: 'simple', gravity: [0, -9.81, 0] };

/** One body in a `world-state` packet. */
export interface BodyState {
  nid: number;
  pos: Vec3Tuple;
  rot: QuatTuple;
  /** m/s, for extrapolation between packets. */
  linvel: Vec3Tuple;
  sleeping: boolean;
}

export interface BodyStatePacket {
  peer_id: number;
  seq: number;
  bodies: BodyState[];
}

export class WorldError extends Error {
  constructor(
    readonly code: 'invalid' | 'exists' | 'not_found' | 'limit' | 'unavailable',
    message: string,
  ) {
    super(message);
    this.name = 'WorldError';
  }
}

/** `update` carries only the keys that took effect; a change that lost to a newer one is not reported. */
export type WorldChange =
  | { kind: 'spawn'; entity: WorldEntity; remote: boolean }
  | { kind: 'update'; entity: WorldEntity; patch: EntityPatch; remote: boolean }
  | { kind: 'remove'; entity: WorldEntity; remote: boolean }
  /** `join`: the friend's world took this one's place; nothing was removed by anybody. */
  | { kind: 'reset'; remote: boolean; join?: true }
  /** `carried`: brought along from the page before a live update, not set now. */
  | { kind: 'physics'; physics: PhysicsConfig; remote: boolean; carried?: true }
  | { kind: 'owner'; entity: WorldEntity; previous: number }
  | { kind: 'event'; event: WorldEvent; remote: boolean };

/**
 * The replicated set of entities. Local callers (the agent link, the scene, rule sets) use the
 * mutating methods, which validate, apply, notify listeners and send to the peer. Messages from
 * the peer go through `handleMessage`, which validates and applies them the same way.
 */
export interface WorldStore {
  readonly localPeerId: number;
  readonly physics: PhysicsConfig;
  readonly size: number;
  /** Goes up whenever a pose or the set of entities may have changed; while it stands still, neither has. */
  readonly poseRevision?: number;
  entities(): IterableIterator<WorldEntity>;
  get(id: string): WorldEntity | undefined;
  getByNid(nid: number): WorldEntity | undefined;

  /** Throws `WorldError`. */
  spawn(spec: EntitySpec): WorldEntity;
  /** Throws `WorldError`. */
  update(id: string, patch: EntityPatch): WorldEntity;
  remove(id: string): boolean;
  clear(): void;
  /** Throws `WorldError`. */
  setPhysics(physics: PhysicsConfig): void;
  /** Take over simulating `id` (a grab, or a moving body of ours hit it). False if unknown. */
  claim(id: string): boolean;
  /** Report something that happened; `forward` also sends it to the peer. Throws `WorldError`. */
  emit(event: WorldEvent, forward?: boolean): void;
  /**
   * The simulation moved a body: store the pose without telling the peer on the reliable
   * channel and without an `update` change (poses travel in body-state packets).
   */
  setPose(id: string, pos: Readonly<Vec3Tuple>, rot: Readonly<QuatTuple>): void;

  subscribe(listener: (change: WorldChange) => void): () => void;

  /** The `world` channel opened: say hello and, if this side holds the world, send it. */
  peerOpened(): void;
  /** The channel closed: this side takes over everything the peer owned. */
  peerClosed(): void;
  /** Anything received on the `world` channel, already JSON-parsed. Invalid input is dropped. */
  handleMessage(message: unknown): void;
}

export interface BodyPose {
  pos: Vec3Tuple;
  rot: QuatTuple;
  linvel: Vec3Tuple;
  angvel: Vec3Tuple;
  sleeping: boolean;
}

export interface PhysicsContact {
  kind: 'contact' | 'enter' | 'leave';
  a: string;
  b: string;
}

/**
 * One physics engine. The runtime owns exactly one at a time and swaps it when
 * `PhysicsConfig.engine` changes: it creates the new backend (which may take a download)
 * while the old one keeps stepping, then reads every body's `BodyPose`, disposes the old
 * backend and adds the bodies to the new one with their poses and velocities.
 *
 * A `dynamic` body the other peer owns is added as `dynamic` too when both sides run the engine,
 * and corrected with `setPose` and `setVelocity` as its states arrive. Other bodies of the peer's,
 * and things in a hand, are added as `kinematic` and driven with `setPose`.
 */
export interface PhysicsBackend {
  readonly engine: string;
  configure(config: PhysicsConfig): void;
  /** `shape` and `scale` give the collider. Replaces a body with the same id. */
  addBody(id: string, body: WorldBody, shape: WorldShape, scale: number, pose: BodyPose): void;
  removeBody(id: string): void;
  /** Teleport, keeping the velocities, or drive a kinematic body. With a new velocity, `setVelocity` comes first. */
  setPose(id: string, pos: Readonly<Vec3Tuple>, rot: Readonly<QuatTuple>): void;
  setVelocity(id: string, linvel: Readonly<Vec3Tuple>, angvel: Readonly<Vec3Tuple>): void;
  applyImpulse(id: string, impulse: Readonly<Vec3Tuple>): void;
  /** Advance by `dtSec` of real time (the backend applies `time_scale` and substeps). */
  step(dtSec: number): void;
  /** False when the id is unknown. Writes into `out`. */
  readBody(id: string, out: BodyPose): boolean;
  /** Contacts and sensor overlaps since the last call. */
  drainContacts(): PhysicsContact[];
  /** The same engine in another place, once the room is to go on there. The runtime then moves the bodies over. */
  moveOn?(): PhysicsBackend | null;
  dispose(): void;
}

/** May load code or WASM on first use, so engines nobody asked for cost nothing. */
export type PhysicsBackendFactory = (config: PhysicsConfig) => Promise<PhysicsBackend>;
