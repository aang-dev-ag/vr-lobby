/**
 * Everything on the reliable `world` channel (protocol/world.md). Each message has one schema, which its type, its
 * check and protocol/world-messages.schema.json come from.
 *
 * `rev` is a Lamport clock over all changes in the room. A change is stamped `(rev, peer_id of the
 * side that made it)`; the higher `rev` wins and on a tie the lower `peer_id`, per entity and per
 * patch key, so both sides end up the same whatever crossed on the wire. Rules: protocol/world.md §5.
 *
 * `nid` in a message about an entity says which one is meant when an id has been used again.
 */
import * as z from 'zod/mini';
import { flag, listOf, matching, maybe, oneOf, oneOfParts, onlyTrue, partOf, show, textUpTo, wholeWithin, within } from '../../protocol/parts.ts';
import { MAX_VOLUME } from '../../ui/soundOptions.ts';
import {
  PUPPET_VOICES, ROOM_ID_PATTERN, ROOM_NAME_MAX_CHARS, WORLD_ACTOR_STATES, WORLD_ASSET_TYPES, WORLD_MAX_ACTOR_NAME_CHARS, WORLD_MAX_ASSET_BYTES, WORLD_MAX_ENGINES, WORLD_MAX_ENTITIES_HELD,
  WORLD_MAX_REV, WORLD_SCRIPT_MAX_PARTS, WORLD_VERSION, WORLD_VOICE_MAX_PARTS, WORLD_VOICE_PART_CHARS, type WorldAssetMime,
} from './limits.ts';
import { entity, entityPatch, nid, physicsConfig, position, side, worldEvent } from './entity.ts';
import { assetHash, engine, quat, textWithin, worldId } from './parts.ts';

const rev = wholeWithin(1, WORLD_MAX_REV);
const engines = listOf(engine, WORLD_MAX_ENGINES, 'engine names');
const entities = wholeWithin(0, WORLD_MAX_ENTITIES_HELD);

// --- The world itself.

export const WORLD_SCHEMAS = {
  /**
   * `entities` is never said to be more than 512, which is what a page that does not know `many` takes: only whether
   * there are any counts. `many`: a `world_join` of more than that may come.
   */
  WorldMsgHello: z.object({ type: z.literal('world_hello'), v: z.literal(WORLD_VERSION, `must be ${WORLD_VERSION}`), peer_id: side, engines, entities, many: maybe(onlyTrue), audio_zones: maybe(onlyTrue), audio_zones_mic: maybe(onlyTrue) }),
  /** After the hellos, from the side whose world stays: replace yours with the `entities` spawns that follow. */
  WorldMsgJoin: z.object({ type: z.literal('world_join'), rev, physics: physicsConfig, entities }),
  /** A player cleared the world: remove every entity spawned before this. Physics stay. */
  WorldMsgReset: z.object({ type: z.literal('world_reset'), rev }),
  WorldMsgSpawn: z.object({ type: z.literal('world_spawn'), rev, entity }),
  WorldMsgUpdate: z.object({ type: z.literal('world_update'), rev, id: worldId, nid, patch: entityPatch }),
  WorldMsgRemove: z.object({ type: z.literal('world_remove'), rev, id: worldId }),
  WorldMsgPhysics: z.object({ type: z.literal('world_physics'), rev, physics: physicsConfig }),
  /** `peer_id` now simulates `id`. Higher `seq` wins; on a tie the lower `peer_id` does. */
  WorldMsgOwn: z.object({ type: z.literal('world_own'), id: worldId, nid, peer_id: side, seq: rev }),
  WorldMsgEvent: z.object({ type: z.literal('world_event'), event: worldEvent }),
  /**
   * The sender's engines changed since its `world_hello` (one failed to load, or loaded after
   * all). Replaces the list from the hello; the receiver simulates what the sender no longer can.
   */
  WorldMsgEngines: z.object({ type: z.literal('world_engines'), engines }),
};

// --- Beside the world: at any time after the hello. They change nothing in it.

/** `part` counts from 0. The `text`s of all `parts`, joined, are JSON (parts.ts). */
const textParts = { ...partOf(WORLD_SCRIPT_MAX_PARTS), text: z.string('must be text') };

const assetMessages = {
  /** Send me this asset. */
  WorldMsgAssetNeed: z.object({ type: z.literal('world_asset_need'), hash: assetHash }),
  /** I have it: its bytes follow on `world-assets` if you asked, or will if you ask now. */
  WorldMsgAssetMeta: z.object({
    type: z.literal('world_asset_meta'),
    hash: assetHash,
    size: wholeWithin(1, WORLD_MAX_ASSET_BYTES),
    mime: oneOf(Object.keys(WORLD_ASSET_TYPES) as WorldAssetMime[]),
  }),
  /** I do not have it. */
  WorldMsgAssetNone: z.object({ type: z.literal('world_asset_none'), hash: assetHash }),
};

/** They give the other side a copy of a rule script to run (rules/sharedScript.ts), and take it back. */
const scriptMessages = {
  /** The parts of one `load` of the set `name` follow each other; joined: `{ script, vars }`. The last starts the copy. */
  WorldMsgScript: z.object({ type: z.literal('world_script'), name: worldId, load: rev, ...textParts }).check(oneOfParts),
  /** The sender no longer runs `name`: end the copy. */
  WorldMsgScriptEnd: z.object({ type: z.literal('world_script_end'), name: worldId }),
};

/** One side asks for the behaviors (rule scripts kept by name) saved on the other's computer, and the other answers (friendBehaviors.ts). */
const behaviorMessages = {
  /** Send me the one of that `name` with its script, or without `name` all of them without. */
  WorldMsgBehaviorsNeed: z.object({ type: z.literal('world_behaviors_need'), req: rev, name: maybe(worldId) }),
  /** The answer to `req`; joined: `{ behaviors }`. */
  WorldMsgBehaviors: z.object({ type: z.literal('world_behaviors'), req: rev, ...textParts }).check(oneOfParts),
};

/** The sender began (`on`) or stopped speaking to their agent, and the receiver plays the chime the sender hears. */
const talk = z.object({ type: z.literal('world_talk'), on: flag });

/**
 * Which room the world shows (world/rooms/). Without `go`: the room the sender is in, said when the channel
 * opens and again while it lasts; a page that says it knows of rooms. `go: 'leave'`: the sender takes both
 * players to `room`, and the `world_reset` and the spawns that follow are the journey, not a clear.
 * `go: 'arrive'`: all of that room has been sent. `name` is what the players call the room.
 */
const room = z.object({
  type: z.literal('world_room'),
  room: matching(ROOM_ID_PATTERN, "a room's id"),
  name: maybe(textUpTo(ROOM_NAME_MAX_CHARS)),
  go: maybe(oneOf(['leave', 'arrive'])),
});

/**
 * A puppet: a head in the room that an agent or a script moves (docs/EMBODIED-AGENTS.md). Not an entity and not
 * a peer: it belongs to the side that sent it, which alone moves it, so no two changes ever cross.
 */
const actor = {
  /** Unique among its side's puppets. */
  id: worldId,
  /** Shown over its head. Text, never HTML. */
  name: textWithin(1, WORLD_MAX_ACTOR_NAME_CHARS),
  /** Its eyes, in the room frame. */
  pos: position,
  /** Where it looks: -Z of this rotation. */
  rot: quat,
  state: oneOf(WORLD_ACTOR_STATES),
  /** Its agent is still at work on something, which a sign over it says. */
  busy: maybe(onlyTrue),
  /** It is the body of one of its side's agents; without it, a puppet that is nobody's body. */
  agent: maybe(onlyTrue),
  /** The shell of an agent's body; the collar keeps the owner's colour. */
  color: maybe(matching(/^#[0-9a-fA-F]{6}$/, 'a #rrggbb hex colour').check(z.overwrite((hex) => hex.toLowerCase()))),
  /** Its left and right hand, in the room frame, while either is away from its side. Without it: both by its sides. */
  hands: maybe(z.tuple([position, position], 'must be the positions of the left and the right hand')),
};
const actorShape = z.object(actor);
export type WorldActor = z.infer<typeof actorShape>;

const actorMessages = {
  /** The sender has this actor, or it moved, was renamed or does something else now; whole each time. */
  WorldMsgActor: z.object({ type: z.literal('world_actor'), ...actor }),
  /** It has it no longer. */
  WorldMsgActorGone: z.object({ type: z.literal('world_actor_gone'), id: worldId }),
};

/** What is said about puppets' voices. `actor` is a puppet of the sender's, or with `yours` the receiver's. */
const voiceMessages = {
  /** Whether the sender's player listens to puppets' voices; until it says `on`, send it none. */
  WorldMsgVoiceHears: z.object({
    type: z.literal('world_voice_hears'),
    on: flag,
    /** It keeps a voice marked `cued` until the sender's `world_voice_start`, so that both players hear it together. */
    cues: maybe(onlyTrue),
  }),
  /**
   * The sender's player is speaking, or no longer: both pages hold their agents' voices meanwhile. Said again while
   * it lasts (voiceShare.ts).
   */
  WorldMsgSpeaking: z.object({ type: z.literal('world_speaking'), on: flag }),
  /**
   * A player holds what the puppet says (`on`), or lets it go on. Asked about one of its own (`yours`), the receiver
   * answers with what holds. Said again while it is held (voicePause.ts).
   */
  WorldMsgVoicePause: z.object({ type: z.literal('world_voice_pause'), actor: worldId, on: flag, yours: maybe(onlyTrue) }),
  /**
   * What the voice of the sender's puppet is doing, for the receiver's scripts and agents. Said when it changes, and
   * again while it is not silent (puppetSpeech.ts).
   */
  WorldMsgVoiceState: z.object({ type: z.literal('world_voice_state'), actor: worldId, voice: oneOf(PUPPET_VOICES) }),
  /** The puppet was slapped and is silent. */
  WorldMsgHush: z.object({ type: z.literal('world_hush'), actor: worldId, yours: maybe(onlyTrue) }),
  /** A piece of the sound of what the sender's puppet just said. */
  WorldMsgVoice: z
    .object({
      type: z.literal('world_voice'),
      actor: worldId,
      /** Numbers the things said; the `parts` of one come in order. */
      say: wholeWithin(0, 0xffffffff),
      ...partOf(WORLD_VOICE_MAX_PARTS),
      data: matching(/^[A-Za-z0-9+/]+={0,2}$/, 'base64').check(z.maxLength(WORLD_VOICE_PART_CHARS, `must be at most ${WORLD_VOICE_PART_CHARS} characters`)),
      /** How loud that agent set its own voice. */
      volume: maybe(within(0, MAX_VOLUME)),
      /** Play it at its `world_voice_start`, not when it is here. Only to a side that said `cues`. */
      cued: maybe(onlyTrue),
    })
    .check(oneOfParts),
  /** The receiver's voice `say`, which is `cued`, is here and can begin (or never will): the one who sent it need not wait. */
  WorldMsgVoiceReady: z.object({ type: z.literal('world_voice_ready'), actor: worldId, say: wholeWithin(0, 0xffffffff) }),
  /** How long a word takes to get there: it comes back at once as it is, with `back`. `at` means something to who asked alone; `here` is the other side's clock, in ms. */
  WorldMsgVoiceEcho: z.object({ type: z.literal('world_voice_echo'), at: within(0, 1e12), back: maybe(onlyTrue), here: maybe(within(0, 1e12)) }),
  /** The sender's voice `say` begins now, or goes on after it was held, `from` so many seconds into it. `at`: when, by the receiver's clock (`here` of its echo). */
  WorldMsgVoiceStart: z.object({ type: z.literal('world_voice_start'), actor: worldId, say: wholeWithin(0, 0xffffffff), from: maybe(within(0, 600)), at: maybe(within(0, 1e12)) }),
};

export const BESIDE_SCHEMAS = {
  ...assetMessages,
  ...scriptMessages,
  ...behaviorMessages,
  WorldMsgTalk: talk,
  WorldMsgRoom: room,
  ...actorMessages,
  ...voiceMessages,
};

type Of<T extends Record<string, z.ZodMiniType>> = z.infer<T[keyof T]>;
export type WorldAssetMessage = Of<typeof assetMessages>;
export type WorldScriptMessage = Of<typeof scriptMessages>;
export type WorldBehaviorsMessage = Of<typeof behaviorMessages>;
export type WorldTalkMessage = z.infer<typeof talk>;
export type WorldRoomMessage = z.infer<typeof room>;
export type WorldActorMessage = Of<typeof actorMessages>;
export type WorldVoiceMessage = Of<typeof voiceMessages>;
/** Changes nothing in the world, and does not end a join either. */
export type BesideWorldMessage = Of<typeof BESIDE_SCHEMAS>;
export type WorldMessage = Of<typeof WORLD_SCHEMAS> | BesideWorldMessage;

type OneOrMore<T> = [T, ...T[]];
type MessageSchema = (typeof WORLD_SCHEMAS)[keyof typeof WORLD_SCHEMAS] | (typeof BESIDE_SCHEMAS)[keyof typeof BESIDE_SCHEMAS];
const beside = Object.values(BESIDE_SCHEMAS);

export const worldMessage = z.discriminatedUnion('type', [...Object.values(WORLD_SCHEMAS), ...beside] as OneOrMore<MessageSchema>, {
  error: ({ input }) => (input && typeof input === 'object' ? `unknown world message ${show((input as { type?: unknown }).type)}` : 'must be an object'),
});

const BESIDE_TYPES: ReadonlySet<string> = new Set(beside.map((schema) => schema.shape.type.def.values[0]));
export const isBesideWorld = (message: WorldMessage): message is BesideWorldMessage => BESIDE_TYPES.has(message.type);
