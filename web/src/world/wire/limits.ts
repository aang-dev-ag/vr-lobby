/** The world protocol's version, names, limits and fixed lists (protocol/world.md). */

export const WORLD_VERSION = 1;
/** Reliable, ordered data channel carrying `WorldMessage` JSON. Opened by the host. */
export const WORLD_CHANNEL = 'world';
/** Unreliable, unordered data channel carrying binary body-state packets. Opened by the host. */
export const WORLD_STATE_CHANNEL = 'world-state';

/** A side that holds this many cannot spawn more. */
export const WORLD_MAX_ENTITIES = 15_000;
/**
 * Both sides may reach the limit at the same moment, so a receiver holds twice as many before it
 * drops a spawn: dropping it earlier would leave the two sides with different worlds.
 */
export const WORLD_MAX_ENTITIES_HELD = 2 * WORLD_MAX_ENTITIES;
/**
 * As many a page holds that does not say `many` in its hello (every one until 2027-01-02). It refuses a hello or a
 * join that says more, and drops the spawns after these.
 */
export const WORLD_FEW_ENTITIES_HELD = 512;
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

// --- End of assets. ---

/** A shared script is sent in at most this many `world_script` messages, and an answer about behaviors in as many (protocol/world.md §8). */
export const WORLD_SCRIPT_MAX_PARTS = 64;

/** How many puppets one side may have in the room. A receiver keeps no more of the sender's. */
export const WORLD_MAX_ACTORS = 32;
export const WORLD_MAX_ACTOR_NAME_CHARS = 80;
/** `idle`: waiting. `working`: its agent is in a turn. `asking`: it waits for its player's answer. `looking`: it takes a picture now. */
export const WORLD_ACTOR_STATES = ['idle', 'working', 'asking', 'looking'] as const;
export type WorldActorState = (typeof WORLD_ACTOR_STATES)[number];

/** A puppet's voice, sent to the friend, is at most this much sound. More is heard only by its own player. */
export const WORLD_VOICE_MAX_BYTES = 2 * 1024 * 1024;
/** The bytes of sound in one `world_voice`, before base64. */
export const WORLD_VOICE_PART_BYTES = 9000;
export const WORLD_VOICE_MAX_PARTS = Math.ceil(WORLD_VOICE_MAX_BYTES / WORLD_VOICE_PART_BYTES);
/** The characters of base64 one part holds at most. */
export const WORLD_VOICE_PART_CHARS = Math.ceil(WORLD_VOICE_PART_BYTES / 3) * 4;

/** `queued`: it has something to say that has not begun (its voice is being made, or it waits for its turn). */
export const PUPPET_VOICES = ['silent', 'queued', 'speaking', 'paused'] as const;
export type PuppetVoice = (typeof PUPPET_VOICES)[number];

/** Rooms (world/rooms/). */
export const ROOM_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;
export const ROOM_NAME_MAX_CHARS = 80;

// --- Audio zones (protocol/world.md). ---

export const AUDIO_ZONE_PROFILES = ['normal', 'muffled', 'reverb', 'cathedral', 'underwater', 'echo', 'radio', 'bright'] as const;
export type AudioZoneProfile = (typeof AUDIO_ZONE_PROFILES)[number];

export const AUDIO_ZONE_TARGETS = ['all', 'voice', 'agents', 'screens', 'world'] as const;
export type AudioZoneTarget = (typeof AUDIO_ZONE_TARGETS)[number];

export const AUDIO_ZONE_MAX_GAIN = 2;
export const AUDIO_ZONE_MIN_PRIORITY = -1000;
export const AUDIO_ZONE_MAX_PRIORITY = 1000;
export const AUDIO_ZONE_MIN_FADE_S = 0.02;
export const AUDIO_ZONE_MAX_FADE_S = 5;
export const AUDIO_ZONE_MAX_TARGETS = AUDIO_ZONE_TARGETS.length;
export const AUDIO_ZONE_MIN_LOWPASS_HZ = 100;
export const AUDIO_ZONE_MAX_LOWPASS_HZ = 20_000;
