/**
 * The bridge ⇄ page protocol: JSON text frames on `ws://127.0.0.1:<port>/page?token=…`.
 *
 * This file is the source of truth. `web/src/world/agentLink.ts` repeats these definitions, because
 * the page must not import from `tools/`: change both together. No dependencies in here.
 *
 * World data (entities, patches, physics) is described by `web/src/world/types.ts`. The bridge
 * passes it through without looking inside; the page's `WorldStore` is what validates it.
 *
 * @typedef {[number, number, number]} Vec3
 * @typedef {[number, number, number, number]} Quat
 *
 * What each op takes and gives back:
 *
 * @typedef {object} PageOps
 * @property {{ args: { spec: unknown }, result: { entity: unknown } }} spawn
 * @property {{ args: { id: string, patch: unknown }, result: { entity: unknown } }} update
 * @property {{ args: { id: string }, result: { removed: string } }} remove
 * @property {{ args: {}, result: { removed: number } }} clear  How many entities there were.
 * @property {{ args: {}, result: RoomView }} get
 * @property {{ args: { physics: unknown }, result: { physics: unknown } }} set_physics
 * @property {{ args: { text: string }, result: {} }} say
 * @property {{ args: { mime?: string, data_b64: string }, result: AssetInfo }} asset_put  Checks an asset and keeps it.
 * @property {{ args: {}, result: { assets: unknown[], total_bytes: number, limits: unknown } }} asset_list
 * @property {{ args: { id: string, stop?: boolean }, result: {} }} play_sound  Starts or stops an entity's sound, on both sides.
 * @property {{ args: { view?: 'player' | 'overview' | 'top', width?: number }, result: Screenshot }} screenshot
 * @property {{ args: { name: string, rules?: unknown, script?: string, vars?: unknown, save?: { title: string, tag?: string, assets?: string[] } }, result: RuleSetInfo }} rules_load
 *   Answers once a script runs, or has failed to: up to about 3 s.
 * @property {{ args: { name: string, forget?: boolean }, result: { unloaded: string } }} rules_unload
 * @property {{ args: {}, result: { sets: RuleSetInfo[], friend: string[], saved?: Array<{ name: string, title: string, running: boolean }> } }} rules_list
 *
 * @typedef {object} AssetInfo
 * @property {string} hash  What entities refer to it by.
 * @property {number} size  Bytes.
 * @property {string} mime
 * @property {'model' | 'image' | 'sound'} kind
 * @property {{ triangles: number, textures: number, bounds: { min: Vec3, max: Vec3 } | null }} [model]
 * @property {{ width: number, height: number }} [image]
 * @property {{ seconds: number }} [sound]
 *
 * @typedef {object} Screenshot  The room, with the shared screens blank.
 * @property {string} mime  `image/jpeg`
 * @property {string} data_b64
 * @property {number} width
 * @property {number} height
 * @property {string} view
 *
 * @typedef {object} RuleSetInfo  Defined in `web/src/world/rules/types.ts`.
 * @property {string} name
 * @property {'table' | 'script'} kind
 * @property {'running' | 'stopped' | 'error'} state
 * @property {string} [reason]
 * @property {Record<string, number | string | boolean>} vars
 * @property {string[]} log
 *
 * @typedef {object} RoomView
 * @property {number} local_peer_id  The player this bridge belongs to.
 * @property {unknown[]} entities
 * @property {unknown} physics
 * @property {string[]} engines
 * @property {unknown} players
 *
 * @typedef {keyof PageOps} PageOp
 *
 * Bridge → page:
 * @typedef {{ id: number, op: PageOp, args: Record<string, unknown> }} OpRequest
 * @typedef {{ event: 'agents', count: number }} AgentsEvent  Always the first frame after connecting.
 * @typedef {{ event: 'transcript', text: string } | { event: 'transcript', error: OpError }} TranscriptEvent
 *   One for every `speech`. A refusal (`stt_busy`, `invalid`) comes at once, so it can overtake an earlier recording. `code` of the error: see `SpeechError` in transcribe.js.
 *
 * Page → bridge:
 * @typedef {{ code: string, message: string }} OpError
 *   `code`: a `WorldError` code (`invalid`, `exists`, `not_found`, `limit`), `unknown_op` or `internal`.
 * @typedef {{ id: number, ok: true, result: unknown } | { id: number, ok: false, error: OpError }} OpReply
 * @typedef {{ event: 'request', request: PlayerRequest }} RequestEvent
 * @typedef {{ event: 'world', change: WorldNotice }} WorldNoticeEvent
 * @typedef {{ event: 'speech', audio_b64: string, peer_id: number, at_ms: number, pointing_at?: string,
 *   head?: { pos: Vec3, rot: Quat } }} SpeechEvent
 *   `audio_b64`: a WAV of 16 kHz mono PCM16 with the plain 44-byte header, at most 30 s.
 *
 * @typedef {object} PlayerRequest  Something the player typed or said to the agent.
 * @property {string} text
 * @property {number} peer_id
 * @property {number} at_ms  `Date.now()` on the page.
 * @property {string} [pointing_at]  Id of the entity the player was pointing at.
 * @property {{ pos: Vec3, rot: Quat }} [head]
 * @property {true} [spoken]  Written down from speech by the bridge, so words may be misheard.
 *
 * @typedef {{ source: 'agent' | 'local' | 'friend' } & (
 *   | { kind: 'spawn', entity: unknown }
 *   | { kind: 'remove', id: string }
 *   | { kind: 'reset' }
 *   | { kind: 'physics', physics: unknown }
 *   | { kind: 'event', event: unknown }
 * )} WorldNotice
 *   `source`: an agent's tool call, this player (or their simulation), or the friend's side.
 */

export const DEFAULT_PORT = 47810;
export const PAGE_PATH = '/page';
export const MCP_PATH = '/mcp';
/** Plain HTTP: `POST /api/<op>`, `POST /api/asset`, and `GET /api/events`, `next_request` and `assets`. */
export const API_PATH = '/api/';
/** The ops of the page protocol, by the names used on the wire. */
export const API_OPS = [
  'spawn', 'update', 'remove', 'clear', 'get', 'set_physics', 'say', 'asset_list', 'play_sound', 'screenshot',
  'rules_load', 'rules_unload', 'rules_list',
];

/** Close codes. A browser cannot see why a handshake was refused, but it can read these. */
export const CLOSE_BAD_TOKEN = 4401;
/** Another lobby page connected; the closed one must not reconnect or the two would fight. */
export const CLOSE_REPLACED = 4409;

export const MAX_REQUEST_CHARS = 4000;
export const MAX_SAY_CHARS = 500;

/**
 * The part of a page link that pairs it with a bridge. In the fragment, so it is never sent to
 * the server the page comes from.
 * @param {number} port
 * @param {string} token
 */
export function pairingFragment(port, token) {
  return `#agent=${encodeURIComponent(`ws://127.0.0.1:${port}${PAGE_PATH}?token=${token}`)}`;
}

/** @param {unknown} v @returns {v is Record<string, unknown>} */
export function isObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** @param {unknown} v @param {number} length */
function isTuple(v, length) {
  return Array.isArray(v) && v.length === length && v.every((n) => typeof n === 'number' && Number.isFinite(n));
}

/**
 * Reads what a page sent as a player request; null when there is no usable text in it. Optional
 * parts that are malformed are left out: what the player said still has to arrive.
 * @param {unknown} raw
 * @returns {PlayerRequest | null}
 */
export function readPlayerRequest(raw) {
  if (!isObject(raw) || typeof raw.text !== 'string') return null;
  const text = raw.text.trim().slice(0, MAX_REQUEST_CHARS);
  if (!text) return null;
  /** @type {PlayerRequest} */
  const request = {
    text,
    peer_id: typeof raw.peer_id === 'number' ? raw.peer_id : 0,
    at_ms: typeof raw.at_ms === 'number' ? raw.at_ms : Date.now(),
  };
  if (typeof raw.pointing_at === 'string') request.pointing_at = raw.pointing_at.slice(0, 64);
  if (isObject(raw.head) && isTuple(raw.head.pos, 3) && isTuple(raw.head.rot, 4)) {
    request.head = { pos: /** @type {Vec3} */ (raw.head.pos), rot: /** @type {Quat} */ (raw.head.rot) };
  }
  return request;
}
