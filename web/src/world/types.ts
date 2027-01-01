/**
 * The shared contract of the agent world ("World v1"): what an entity is, what goes over the
 * wire, and the interfaces the store, the physics backends, the scene view and the agent link
 * are written against. Design: docs/AGENT-WORLD.md. Wire spec: protocol/world.md.
 *
 * Nothing in this file may import three.js or touch the DOM: the store and the codecs run in
 * unit tests and are the model for the native client.
 */
import type { QuatTuple, Vec3Tuple } from '../protocol/packets';

export const WORLD_VERSION = 1;
/** Reliable, ordered data channel carrying `WorldMessage` JSON. Opened by the host. */
export const WORLD_CHANNEL = 'world';
/** Unreliable, unordered data channel carrying binary body-state packets. Opened by the host. */
export const WORLD_STATE_CHANNEL = 'world-state';

/** A side that holds this many cannot spawn more. */
export const WORLD_MAX_ENTITIES = 256;
/**
 * Both sides may reach the limit at the same moment, so a receiver holds twice as many before it
 * drops a spawn: dropping it earlier would leave the two sides with different worlds.
 */
export const WORLD_MAX_ENTITIES_HELD = 2 * WORLD_MAX_ENTITIES;
export const WORLD_MAX_MESSAGE_BYTES = 16_384;
/** Entity ids and tags. */
export const WORLD_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const WORLD_ENGINE_PATTERN = /^[a-z0-9][a-z0-9:_-]{0,63}$/;
export const WORLD_COLOR_PATTERN = /^#[0-9a-f]{6}$/;
/** Positions are kept within ±this many metres of the room origin on every axis. */
export const WORLD_BOUNDS_M = 30;
export const WORLD_MIN_SIZE_M = 0.005;
export const WORLD_MAX_SIZE_M = 20;
export const WORLD_MIN_SCALE = 0.01;
export const WORLD_MAX_SCALE = 20;
export const WORLD_MAX_LABEL_CHARS = 200;
export const WORLD_MAX_TAGS = 8;
export const WORLD_MIN_MASS_KG = 0.001;
export const WORLD_MAX_MASS_KG = 10_000;
/** Per axis, for `linvel` (m/s) and `angvel` (rad/s). */
export const WORLD_MAX_SPEED = 300;
export const WORLD_MAX_GRAVITY = 100;
/** Entries in `PhysicsConfig.params` and `WorldEvent.data`. */
export const WORLD_MAX_PARAMS = 16;
export const WORLD_MAX_PARAM_CHARS = 200;
export const WORLD_PARAM_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,47}$/;
export const WORLD_MAX_ENGINES = 32;
/** How far from length 1 a quaternion may be; anything closer is normalised. */
export const WORLD_QUAT_TOLERANCE = 0.1;
/** Highest `rev` and ownership `seq`. */
export const WORLD_MAX_REV = 0xffffffff;
/**
 * A `rev` (other than a `world_join`'s) or ownership `seq` further than this above the
 * receiver's own is dropped: sides in step are never that far apart, and accepting it would
 * carry the receiver's counter to the limit.
 */
export const WORLD_MAX_REV_JUMP = 1_048_576;
/** Removed ids each side remembers, to ignore an older spawn that arrives late. */
export const WORLD_MAX_TOMBSTONES = 512;
/** Body states are streamed at most this often by the peer that simulates them. */
export const WORLD_STATE_HZ = 30;

/**
 * Network ids, used only in body-state packets. The spawning side allocates them:
 * the host (peer 0) from 1..32767, the guest (peer 1) from 32768..65534. 0 and 65535 are invalid.
 */
export const WORLD_NID_HOST_MIN = 1;
export const WORLD_NID_HOST_MAX = 32767;
export const WORLD_NID_GUEST_MIN = 32768;
export const WORLD_NID_GUEST_MAX = 65534;

// --- Assets: models, pictures and sounds, sent between the pages by hash (protocol/world.md §7). ---

/** Reliable, ordered data channel carrying binary asset chunks. Opened by the host. */
export const WORLD_ASSETS_CHANNEL = 'world-assets';
/** An asset's name: the lower-case hex SHA-256 of its bytes. */
export const WORLD_ASSET_PATTERN = /^[0-9a-f]{64}$/;
export const WORLD_MAX_ASSET_BYTES = 4 * 1024 * 1024;
/** Per room, and as much as the cache keeps. */
export const WORLD_MAX_ASSETS = 64;
export const WORLD_MAX_ASSETS_BYTES = 48 * 1024 * 1024;
/** Payload of one chunk; its header comes on top. */
export const WORLD_ASSET_CHUNK_BYTES = 16_384;
export const WORLD_MAX_MODEL_TRIANGLES = 200_000;
export const WORLD_MAX_MODEL_TEXTURES = 16;
/** Meshes a model may draw one by one: each is a draw call per eye. */
export const WORLD_MAX_MODEL_PARTS = 512;
/** Pixels in all pictures of one asset together, before scaling down: a small file can hold a huge picture. */
export const WORLD_MAX_IMAGE_PIXELS = 8192 * 8192;
/** Larger pictures are scaled down to this on their longer side when shown. */
export const WORLD_MAX_TEXTURE_PX = 2048;
/** Decoded sound takes far more memory than the file. */
export const WORLD_MAX_SOUND_S = 300;
/** `model.scale`: files are often made in millimetres or centimetres. */
export const WORLD_MIN_MODEL_SCALE = 0.0001;
export const WORLD_MAX_MODEL_SCALE = 1000;
export const WORLD_MIN_REF_DISTANCE_M = 0.1;
export const WORLD_MAX_REF_DISTANCE_M = 20;

export const WORLD_ASSET_TYPES = {
  'model/gltf-binary': 'model',
  'image/png': 'image',
  'image/jpeg': 'image',
  'image/webp': 'image',
  'audio/mpeg': 'sound',
  'audio/ogg': 'sound',
  'audio/wav': 'sound',
} as const;
export type WorldAssetMime = keyof typeof WORLD_ASSET_TYPES;
export type WorldAssetKind = (typeof WORLD_ASSET_TYPES)[WorldAssetMime];

/** A GLB drawn in place of the `shape`, which stays the collider and what a pointer hits. */
export interface WorldModel {
  asset: string;
  /** Uniform, on top of the entity's `scale`. Default 1: glTF is in metres. */
  scale?: number;
  /** Metres from the entity's position to the model's origin, in the entity's frame before its `scale`. */
  offset?: Vec3Tuple;
}

/** Heard from where the entity is. */
export interface WorldSound {
  asset: string;
  /** 0..1. Default 1. */
  volume?: number;
  loop?: boolean;
  /** Start when the entity is spawned or gets this sound; otherwise a `play` event starts it. */
  autoplay?: boolean;
  /** Metres within which it is at full volume. Default 1. */
  ref_distance?: number;
}

/** On the `world` channel, at any time after the hello. They change nothing in the world. */
export type WorldAssetMessage =
  /** Send me this asset. */
  | { type: 'world_asset_need'; hash: string }
  /** I have it: its bytes follow on `world-assets` if you asked, or will if you ask now. */
  | { type: 'world_asset_meta'; hash: string; size: number; mime: WorldAssetMime }
  /** I do not have it. */
  | { type: 'world_asset_none'; hash: string };

// --- End of assets. ---

/** A shared script is sent in at most this many `world_script` messages, and an answer about behaviors in as many (protocol/world.md §8). */
export const WORLD_SCRIPT_MAX_PARTS = 64;

/**
 * On the `world` channel, at any time after the hello. They change nothing in the world: they give
 * the other side a copy of a rule script to run (rules/sharedScript.ts), and take it back.
 */
export type WorldScriptMessage =
  /**
   * Part `part` (from 0) of `parts` of what the set `name` is. The parts of one `load` follow each
   * other; their `text`s, joined, are JSON: `{ script, vars }`. The last part starts the copy.
   */
  | { type: 'world_script'; name: string; load: number; part: number; parts: number; text: string }
  /** The sender no longer runs `name`: end the copy. */
  | { type: 'world_script_end'; name: string };

/**
 * On the `world` channel, at any time after the hello. They change nothing in the world: one side asks for the
 * behaviors (rule scripts kept by name) saved on the other's computer, and the other answers (friendBehaviors.ts).
 */
export type WorldBehaviorsMessage =
  /** Send me the one of that `name` with its script, or without `name` all of them without. */
  | { type: 'world_behaviors_need'; req: number; name?: string }
  /** Part `part` (from 0) of the answer to `req`, in parts as a `world_script` is: joined, JSON `{ behaviors }`. */
  | { type: 'world_behaviors'; req: number; part: number; parts: number; text: string };

/**
 * On the `world` channel, at any time after the hello. Changes nothing in the world: the sender began
 * (`on`) or stopped speaking to their agent, and the receiver plays the chime the sender hears.
 */
export type WorldTalkMessage = { type: 'world_talk'; on: boolean };

/**
 * Which room the world shows (world/rooms/). Without `go`: the room the sender is in, said when the channel
 * opens and again while it lasts; a page that says it knows of rooms. `go: 'leave'`: the sender takes both
 * players to `room`, and the `world_reset` and the spawns that follow are the journey, not a clear.
 * `go: 'arrive'`: all of that room has been sent. `name` is what the players call the room.
 */
export type WorldRoomMessage = { type: 'world_room'; room: string; name?: string; go?: 'leave' | 'arrive' };

/** How many puppets one side may have in the room. A receiver keeps no more of the sender's. */
export const WORLD_MAX_ACTORS = 32;
export const WORLD_MAX_ACTOR_NAME_CHARS = 80;
/** `idle`: waiting. `working`: its agent is in a turn. `asking`: it waits for its player's answer. `looking`: it takes a picture now. */
export const WORLD_ACTOR_STATES = ['idle', 'working', 'asking', 'looking'] as const;
export type WorldActorState = (typeof WORLD_ACTOR_STATES)[number];

/**
 * A puppet: a head in the room that an agent or a script moves (docs/EMBODIED-AGENTS.md). Not an entity and not
 * a peer: it belongs to the side that sent it, which alone moves it, so no two changes ever cross.
 */
export interface WorldActor {
  /** Unique among its side's actors. */
  id: string;
  /** Shown over its head. Text, never HTML. */
  name: string;
  /** Its eyes, in the room frame. */
  pos: Vec3Tuple;
  /** Where it looks: -Z of this rotation. */
  rot: QuatTuple;
  state: WorldActorState;
  /** Its agent is still at work on something, which a sign over it says. */
  busy?: true;
  /** It is the body of one of its side's agents; without it, a puppet that is nobody's body. */
  agent?: true;
  /** Optional `#rrggbb` shell colour for an agent's body; the collar keeps the owner's colour. */
  color?: string;
  /** Its left and right hand, in the room frame, while either is away from its side. Without it: both by its sides. */
  hands?: [Vec3Tuple, Vec3Tuple];
}

/**
 * On the `world` channel, at any time after the hello. Change nothing in the world. `world_actor`: the
 * sender has this actor, or it moved, was renamed or does something else now; whole each time.
 * `world_actor_gone`: it has it no longer.
 */
export type WorldActorMessage = ({ type: 'world_actor' } & WorldActor) | { type: 'world_actor_gone'; id: string };

/** A puppet's voice, sent to the friend, is at most this much sound. More is heard only by its own player. */
export const WORLD_VOICE_MAX_BYTES = 2 * 1024 * 1024;
/** The bytes of sound in one `world_voice`, before base64. */
export const WORLD_VOICE_PART_BYTES = 9000;
export const WORLD_VOICE_MAX_PARTS = Math.ceil(WORLD_VOICE_MAX_BYTES / WORLD_VOICE_PART_BYTES);
/** The characters of base64 one part holds at most. */
export const WORLD_VOICE_PART_CHARS = Math.ceil(WORLD_VOICE_PART_BYTES / 3) * 4;

/**
 * On the `world` channel, at any time after the hello. Change nothing in the world.
 * `world_voice_hears`: whether the sender's player listens to puppets' voices; until it says `on`, send it none.
 * `world_voice`: a piece of the sound of what the sender's puppet `actor` just said, as base64; `say` numbers the
 * things said, and the `parts` of one come in order; `volume` is how loud that agent set its own voice.
 * `world_hush`: the puppet `actor` was slapped and is silent: the sender's, or with `yours` the receiver's.
 * `world_speaking`: the sender's player is speaking, or no longer: both pages hold their agents' voices meanwhile.
 * Said again while it lasts (world/voiceShare.ts).
 * `world_voice_pause`: a player holds what the puppet `actor` says (`on`), or lets it go on: the sender's, or with
 * `yours` the receiver's, which then answers with what holds. Said again while it is held (world/voicePause.ts).
 * `world_voice_state`: what the voice of the sender's puppet `actor` is doing, for the receiver's scripts and agents:
 * `queued`, `speaking`, `paused` or `silent`. Said when it changes, and again while it is not silent (world/puppetSpeech.ts).
 */
export type WorldVoiceMessage =
  | { type: 'world_voice_hears'; on: boolean }
  | { type: 'world_speaking'; on: boolean }
  | { type: 'world_voice_pause'; actor: string; on: boolean; yours?: true }
  | { type: 'world_voice_state'; actor: string; voice: 'silent' | 'queued' | 'speaking' | 'paused' }
  | { type: 'world_hush'; actor: string; yours?: true }
  | { type: 'world_voice'; actor: string; say: number; part: number; parts: number; data: string; volume?: number };

export type ShapeKind = 'box' | 'sphere' | 'cylinder' | 'capsule' | 'cone' | 'torus';

/**
 * A primitive, centred on the entity's origin, sizes in metres:
 * box `[x, y, z]` full extents · sphere `[radius]` · cylinder, capsule, cone `[radius, height]`
 * (axis along +Y; a capsule's height includes both caps) · torus `[radius, tube]` (in the XZ plane).
 */
export interface WorldShape {
  kind: ShapeKind;
  size: number[];
}

export interface WorldMaterial {
  /** `#rrggbb`, lower case. Default `#cccccc`. */
  color?: string;
  emissive?: string;
  /** 0..1. Default 1. */
  opacity?: number;
  /** 0..1. */
  metalness?: number;
  /** 0..1. */
  roughness?: number;
  /** Hash of a picture shown on the `shape`, multiplied by `color`, which is then white by default. */
  texture?: string;
}

export type BodyType = 'dynamic' | 'fixed' | 'kinematic';

/**
 * Presence of `body` puts the entity into the physics world; its collider is its `shape`. Local
 * callers cannot make a body without a shape, but one side removing the shape while the other adds
 * a body does: such a body is stored, and is not simulated until the entity has a shape again.
 */
export interface WorldBody {
  type: BodyType;
  /** kg, dynamic bodies only. Default 1. */
  mass?: number;
  /** 0..1. Default 0.3. */
  restitution?: number;
  /** 0..2. Default 0.6. */
  friction?: number;
  /** 0..100. Default 0.05. */
  linear_damping?: number;
  /** 0..100. Default 0.05. */
  angular_damping?: number;
  /** -10..10. Default 1. */
  gravity_scale?: number;
  /** Reports overlaps as events and collides with nothing. */
  sensor?: boolean;
}

export interface WorldLabel {
  text: string;
  /** Text height in metres, 0.01..2. Default 0.08. */
  size?: number;
  color?: string;
}

export interface WorldEntity {
  id: string;
  nid: number;
  /** peer_id of the side that spawned it. Never changes. */
  creator: number;
  /** peer_id of the side that simulates it now and streams its body state. */
  owner: number;
  /** Room frame, metres, +Y up; the floor is y = 0. */
  pos: Vec3Tuple;
  /** Unit quaternion `[x, y, z, w]`. */
  rot: QuatTuple;
  /** Uniform scale, default 1. */
  scale?: number;
  shape?: WorldShape;
  material?: WorldMaterial;
  body?: WorldBody;
  /** A player can pick it up; picking it up takes ownership. */
  grabbable?: boolean;
  label?: WorldLabel;
  /** Free-form handles for rule sets and agents. */
  tags?: string[];
  model?: WorldModel;
  sound?: WorldSound;
}

/** What a caller gives `WorldStore.spawn`: the store fills in `nid`, `creator`, `owner` and defaults. */
export interface EntitySpec {
  /** Optional; the store generates one (`<kind>-<n>`) when absent. */
  id?: string;
  /** Default `[0, 1, 0]`. */
  pos?: Vec3Tuple;
  rot?: QuatTuple;
  scale?: number;
  shape?: WorldShape;
  material?: WorldMaterial;
  body?: WorldBody;
  grabbable?: boolean;
  label?: WorldLabel;
  tags?: string[];
  model?: WorldModel;
  sound?: WorldSound;
}

/**
 * A change to an entity. Each key replaces that component whole; `null` removes an optional one;
 * an absent key leaves it alone.
 */
export interface EntityPatch {
  pos?: Vec3Tuple;
  rot?: QuatTuple;
  scale?: number | null;
  shape?: WorldShape | null;
  material?: WorldMaterial | null;
  body?: WorldBody | null;
  grabbable?: boolean | null;
  label?: WorldLabel | null;
  tags?: string[] | null;
  model?: WorldModel | null;
  sound?: WorldSound | null;
  /** Set together with `pos`/`rot` to launch or stop a body; not stored on the entity. */
  linvel?: Vec3Tuple;
  angvel?: Vec3Tuple;
}

/**
 * Which physics the room runs. Changing it at any time swaps the engine under the live world.
 * `engine` names a registered `PhysicsBackend`: built in are `none`, `simple` and `rapier`,
 * and `box3d` as a trial.
 */
export interface PhysicsConfig {
  engine: string;
  /** m/s², each within ±WORLD_MAX_GRAVITY. */
  gravity: Vec3Tuple;
  /** 0..4, default 1. 0 freezes the simulation. */
  time_scale?: number;
  /** An infinite floor at y = 0. Default true. */
  floor?: boolean;
  /** Engine-specific settings, at most WORLD_MAX_PARAMS scalar values. */
  params?: Record<string, number | string | boolean>;
}

export const DEFAULT_PHYSICS: PhysicsConfig = { engine: 'simple', gravity: [0, -9.81, 0] };

export interface WorldEvent {
  /** `contact`, `enter`, `leave`, `grab`, `release`, `play`, `stop`, or a rule set's own name (same pattern as ids). */
  name: string;
  id?: string;
  other?: string;
  /** peer_id of the player involved, if any. */
  peer_id?: number;
  data?: Record<string, number | string | boolean>;
}

/**
 * Everything on the reliable `world` channel.
 *
 * `rev` is a Lamport clock over all changes in the room. A change is stamped `(rev, peer_id of the
 * side that made it)`; the higher `rev` wins and on a tie the lower `peer_id`, per entity and per
 * patch key, so both sides end up the same whatever crossed on the wire. Rules: protocol/world.md §5.
 *
 * `nid` in a message about an entity says which one is meant when an id has been used again.
 */
export type WorldMessage =
  | { type: 'world_hello'; v: number; peer_id: number; engines: string[]; entities: number }
  /** After the hellos, from the side whose world stays: replace yours with the `entities` spawns that follow. */
  | { type: 'world_join'; rev: number; physics: PhysicsConfig; entities: number }
  /** A player cleared the world: remove every entity spawned before this. Physics stay. */
  | { type: 'world_reset'; rev: number }
  | { type: 'world_spawn'; rev: number; entity: WorldEntity }
  | { type: 'world_update'; rev: number; id: string; nid: number; patch: EntityPatch }
  | { type: 'world_remove'; rev: number; id: string }
  | { type: 'world_physics'; rev: number; physics: PhysicsConfig }
  /** `peer_id` now simulates `id`. Higher `seq` wins; on a tie the lower `peer_id` does. */
  | { type: 'world_own'; id: string; nid: number; peer_id: number; seq: number }
  | { type: 'world_event'; event: WorldEvent }
  /**
   * The sender's engines changed since its `world_hello` (one failed to load, or loaded after
   * all). Replaces the list from the hello; the receiver simulates what the sender no longer can.
   */
  | { type: 'world_engines'; engines: string[] }
  | WorldAssetMessage
  | WorldScriptMessage
  | WorldBehaviorsMessage
  | WorldTalkMessage
  | WorldRoomMessage
  | WorldActorMessage
  | WorldVoiceMessage;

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
  | { kind: 'physics'; physics: PhysicsConfig; remote: boolean }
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
  dispose(): void;
}

/** May load code or WASM on first use, so engines nobody asked for cost nothing. */
export type PhysicsBackendFactory = (config: PhysicsConfig) => Promise<PhysicsBackend>;
