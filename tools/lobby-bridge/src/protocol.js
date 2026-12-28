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
 * @property {{ args: { text: string, agent?: AgentRef, convo?: string, reply?: true }, result: {} }} say  `agent`: who says it, for the caption.
 *   `convo`: the hosted agent's open conversation it is of; `reply`: it is the answer of a turn, which is in the chat's lines whole, so
 *   that a notice that there is one will do.
 * @property {{ args: { mime?: string, data_b64: string }, result: AssetInfo }} asset_put  Checks an asset and keeps it.
 * @property {{ args: {}, result: { assets: unknown[], total_bytes: number, limits: unknown } }} asset_list
 * @property {{ args: { id: string, stop?: boolean }, result: {} }} play_sound  Starts or stops an entity's sound, on both sides.
 * @property {{ args: { view?: 'player' | 'overview' | 'top' | 'puppet', width?: number, puppet?: string, convo?: string }, result: Screenshot }} screenshot
 *   `puppet`: from the eyes of the puppet named, or else of the caller's own body. `convo`, here and below: the hosted agent's
 *   open conversation the call is of, which says whose body that is; without it, the body of the page's one window for everything.
 * @property {{ args: { convo?: string }, result: { puppets: Puppet[], yours: string | null } }} puppet_list  This player's puppets, and the caller's own body.
 * @property {{ args: { id?: string, name?: string, pos: Vec3, look_at?: Vec3 }, result: { puppet: Puppet } }} puppet_spawn
 * @property {{ args: { id?: string, pos: Vec3, speed?: number, convo?: string }, result: { id: string, pos: Vec3, arrived: boolean, eta_s?: number } }} puppet_move
 *   Answers when it is there, or was sent elsewhere, or after 12 s on the way: give the request 15 s.
 * @property {{ args: { id?: string, at?: Vec3, entity?: string, player?: 'mine' | 'friend', convo?: string }, result: { puppet: Puppet } }} puppet_look
 * @property {{ args: { id: string }, result: { removed: string } }} puppet_remove  Not an agent's body.
 * @property {{ args: { id?: string, entity: string, hand?: 'left' | 'right', convo?: string }, result: { id: string, hand: 'left' | 'right', holding: string } }} puppet_grab
 *   Answers when the hand has it, which may take 12 s when the puppet has to go there: give the request 15 s. So for `puppet_release` with `at`.
 * @property {{ args: { id?: string, hand?: 'left' | 'right', at?: Vec3, convo?: string }, result: { id: string, hand: 'left' | 'right', holding: null, released: string } }} puppet_release
 * @property {{ args: { id?: string, hand?: 'left' | 'right', at?: Vec3, entity?: string, player?: 'mine' | 'friend', speed?: number, convo?: string }, result: { id: string, hand: 'left' | 'right', holding: null, released: string, velocity: Vec3, reaches: boolean } }} puppet_throw
 * @property {{ args: { id?: string, hand?: 'left' | 'right', at: Vec3 | null, convo?: string }, result: { puppet: Puppet } }} puppet_reach
 * @property {{ args: { id?: string, entities?: string[], tag?: string, hand?: 'left' | 'right', move?: boolean, speed?: number, stop?: boolean, convo?: string }, result: { id: string, catches: object | null } }} puppet_catch
 *   A standing order: what the puppet catches by itself from now on. `stop: true` ends it.
 * @property {{ args: { audio_b64: string, mime: string, agent: AgentRef, convo?: string }, result: { seconds: number, from: 'body' | 'nowhere' } }} speak
 *   The sound of what an agent just said (speak.js): played from its body's head, if it has a body.
 * @property {{ args: { id?: string, radius?: number, tag?: string, max?: number, convo?: string }, result: object }} puppet_sense
 *   What the puppet perceives: things, players and puppets, each with `dist` and `bearing` (web/src/world/senses.ts).
 * @property {{ args: { name: string, rules?: unknown, script?: string, vars?: unknown, shared?: boolean, save?: { title: string, tag?: string, assets?: string[] } }, result: RuleSetInfo }} rules_load
 *   Answers once a script runs, or has failed to: up to about 3 s.
 * @property {{ args: { name: string, forget?: boolean }, result: { unloaded: string } }} rules_unload
 * @property {{ args: {}, result: { sets: RuleSetInfo[], friend: string[], saved?: Array<{ name: string, title: string, running: boolean }> } }} rules_list
 * @property {{ args: { width?: number }, result: UiScreenshot }} ui_screenshot
 *   The panel of the hosted agent as the player sees it, 256 to 1024 pixels wide. Only sent while the bridge hosts an agent.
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
 * @typedef {object} Puppet  A head in the room that agents and scripts move: docs/EMBODIED-AGENTS.md.
 * @property {string} id
 * @property {string} name
 * @property {Vec3} pos  Of its eyes.
 * @property {Quat} rot  It looks along -Z of this.
 * @property {'idle' | 'working' | 'asking' | 'looking'} state
 * @property {true} [agent]  It is an agent's body.
 * @property {{ left?: string, right?: string }} [holding]  The entities in its hands, where one is full.
 * @property {object} [catches]  What it catches by itself, as `puppet_catch` set it.
 *
 * @typedef {object} Screenshot  The room, with the shared screens blank.
 * @property {string} mime  `image/jpeg`
 * @property {string} data_b64
 * @property {number} width
 * @property {number} height
 * @property {string} view
 *
 * @typedef {object} UiScreenshot  Contract: protocol/agent-ui.md §7.
 * @property {string} mime
 * @property {string} data_b64
 * @property {number} width
 * @property {number} height
 *
 * @typedef {object} RuleSetInfo  Defined in `web/src/world/rules/types.ts`.
 * @property {string} name
 * @property {'table' | 'script'} kind
 * @property {'running' | 'stopped' | 'error'} state
 * @property {string} [reason]
 * @property {Record<string, number | string | boolean>} vars
 * @property {string[]} log
 * @property {true} [shared]  A script that the friend's page runs a copy of.
 * @property {'none' | 'running' | 'stopped'} [friend_copy]  With `shared`: what became of that copy.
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
 * @typedef {{ event: 'agents', count: number, agents: AgentInfo[] }} AgentsEvent
 *   Always the first frame after connecting, and again whenever the list or somebody's `listening` changes.
 * @typedef {{ event: 'chat_history', messages: ChatMessage[] }} ChatHistoryEvent
 *   The second frame after connecting: the conversation so far, oldest first, at most `MAX_CHAT_MESSAGES`.
 * @typedef {{ event: 'chat', message: ChatMessage }} ChatEvent
 *   A new message, or one that changed (same `id`): an agent took it, or it was lost.
 * @typedef {{ event: 'transcript', text: string } | { event: 'transcript', error: OpError }} TranscriptEvent
 *   One for every `speech`. A refusal (`stt_busy`, `invalid`) comes at once, so it can overtake an earlier recording. `code` of the error: see `SpeechError` in transcribe.js.
 *
 * Bridge → page, only from a bridge that hosts an agent over ACP (normative: protocol/agent-ui.md §7). After connecting,
 * `agent`, `agent_change` and `ui` follow the two frames above, in this order:
 * @typedef {{ event: 'agent', agent: import('./acp/host.js').HostedAgent }} AgentEvent  At every change of its status.
 * @typedef {{ event: 'agent_reply' } & import('./acp/host.js').Reply} AgentReplyEvent
 *   A piece of the answer in turn `turn`, to append; with `done`, the whole of it. The answer is a `chat` message as well.
 * @typedef {{ event: 'agent_change', change: import('./ui/changes.js').Change | null }} AgentChangeEvent
 * @typedef {{ event: 'ui' } & (import('./ui/index.js').UiFullFrame | import('./ui/index.js').UiStateFrame)} UiEvent
 *   Without `panel` the state alone changed.
 * @typedef {import('./acp/host.js').SessionInfo & { state?: 'working' | 'asking' | 'starting' | 'ready' | 'error' | 'desktop' }} SessionRow
 *   A conversation of the hosted agent. With `state` it is open, with a process of its own: what that is doing.
 * @typedef {{ key: string, id: string | null, title: string, state: NonNullable<SessionRow['state']>, can_desktop?: boolean }} OpenConvo
 *   A conversation that has an agent process: `key` names it while it is open, in `convo` of the chat's lines and in `session_open`.
 *   `can_desktop`: `session_desktop` can hand it to the Claude desktop app. With the state `desktop` the app has it, and it has no process here.
 * @typedef {{ event: 'sessions', sessions: SessionRow[], current: string | null, can: boolean, open: OpenConvo[], front: string, archived?: SessionRow[] }} SessionsEvent
 *   The agent's conversations in its workspace, after the three above and whenever they may have changed.
 * @typedef {{ id: string, name: string, transport: 'stdio' | 'relay' | 'ws' | 'http' }} ProviderInfo
 * @typedef {{ event: 'providers', active: string | null, providers: ProviderInfo[] }} ProvidersEvent
 * @typedef {AgentEvent | AgentReplyEvent | AgentChangeEvent | UiEvent | SessionsEvent | ProvidersEvent} HostedEvent
 *
 * Page → bridge:
 * @typedef {{ code: string, message: string }} OpError
 *   `code`: a `WorldError` code (`invalid`, `exists`, `not_found`, `limit`), `unknown_op` or `internal`.
 * @typedef {{ id: number, ok: true, result: unknown } | { id: number, ok: false, error: OpError }} OpReply
 * @typedef {{ event: 'request', request: PlayerRequest }} RequestEvent
 * @typedef {{ event: 'wake', wake: PlayerRequest & { rules: string, convo?: string, to?: string } }} WakeEvent
 *   A rule set asks an agent to take a turn (`world.wake`). `convo`: the hosted agent's open conversation it is for.
 *   The page sends at most 6 a minute for one conversation.
 * @typedef {{ event: 'world', change: WorldNotice }} WorldNoticeEvent
 * @typedef {{ event: 'speech', audio_b64: string, peer_id: number, at_ms: number, pointing_at?: string,
 *   head?: { pos: Vec3, rot: Quat } }} SpeechEvent
 *   `audio_b64`: a WAV of 16 kHz mono PCM16 with the plain 44-byte header, at most 30 s.
 *
 * To a bridge that hosts an agent; others ignore these:
 * @typedef {{ event: 'ui_input', revision: number, widget: string, node: string, value?: number | boolean }} UiInputEvent
 * @typedef {{ event: 'agent_cancel' }} AgentCancelEvent
 * @typedef {{ event: 'permission_answer', id: string, option_id?: string }} PermissionAnswerEvent
 * @typedef {{ event: 'change_action', action: 'keep' | 'undo' }} ChangeActionEvent
 * @typedef {{ event: 'agent_restart' }} AgentRestartEvent
 *   Start the hosted agent again. Honoured while its status is `error` or `stopped`; else answered with the current `agent`.
 * @typedef {{ event: 'agent_auto_approve', on: boolean, id?: string, permission_id?: string }} AgentAutoApproveEvent
 *   The player's switch: the bridge answers what the agent asks in their place. Off at once with `on: false`. With `on: true` alone
 *   the bridge answers with a `confirm` in `agent`, and only `on: true` with its `id` switches it on. `permission_id`: the
 *   question the player saw waiting and wants allowed with it.
 * @typedef {{ event: 'session_browse' }} SessionBrowseEvent  Asks for `sessions` once more.
 * @typedef {{ event: 'session_open', session?: string }} SessionOpenEvent
 *   The conversation of the hosted agent to go on with: the `id` of one in the last `sessions`, or without `session` a new one. The
 *   agent is started again for it, which ends a running turn. Always answered with `sessions`.
 * @typedef {{ event: 'provider_select', id: string }} ProviderSelectEvent
 * @typedef {{ event: 'agent_config', kind: 'model' | 'effort', value: string }} AgentConfigEvent
 *
 * Bridge → page, for the hosted agent: `{ event: 'sessions', sessions: [{ id, title, changed_ms }], current: id | null, can: boolean }`.
 * Its conversations in the workspace, newest first, at most 9, and the one that is open (null: a new one that has nothing in it yet).
 * `can: false`: this agent cannot list or load them, and `sessions` is empty. Titles are the agent's own words.
 *
 * @typedef {object} PlayerRequest  Something the player typed or said to the agent.
 * @property {string} text
 * @property {number} peer_id
 * @property {number} at_ms  `Date.now()` on the page.
 * @property {string} [pointing_at]  Id of the entity the player was pointing at.
 * @property {{ pos: Vec3, rot: Quat }} [head]
 * @property {true} [spoken]  Written down from speech by the bridge, so words may be misheard.
 * @property {string} [rules]  Not from the player: the rule set of this name, a script that runs in the room, woke the agent with this text.
 *
 * From the page, a `request` and a `speech` may also carry `to`: the `id` of the one agent it is for.
 * Without it, the request goes to whichever agent asks first; if the bridge hosts an agent, always to that one
 * (`HOSTED_AGENT_ID`), as a prompt. The agent is not given `to`.
 *
 * @typedef {object} AgentRef  An agent session, as the bridge names it.
 * @property {string} id  Given by the bridge and never reused while it runs: `a1`, `a2`, …; `api` for callers of the HTTP API; `acp` for the agent the bridge hosts.
 * @property {string} name  `Agent 1` until the agent names itself with `lobby_set_name`.
 *
 * @typedef {object} AgentInfo
 * @property {string} id
 * @property {string} name
 * @property {string} [client]  The program, as it introduced itself over MCP (`claude-code`).
 * @property {boolean} listening  It is waiting in `lobby_next_request` now. The hosted agent: it is idle.
 * @property {true} [silent]  Not heard from for a minute: thinking for long, or gone without saying so. After five it is off the list.
 *
 * @typedef {object} ChatMessage  One line of the conversation between the player and their agents. Kept by the bridge, in memory.
 * @property {number} id
 * @property {number} at_ms
 * @property {'player' | 'agent'} from
 * @property {string} text
 * @property {AgentRef} [agent]  From an agent: who said it. From the player: whom it was for; absent when for any agent.
 * @property {true} [spoken]  From the player, by voice.
 * @property {string} [rules]  Marked `from: 'player'`, yet not the player's: a rule set of this name woke the agent with it.
 * @property {true} [panel]  From the player, by pressing a button on the hosted agent's panel: the text is the button's.
 * @property {string} [host]  From the player, by voice: a command for the lobby itself, which no agent gets. What came of it, in a few words.
 * @property {AgentRef} [taken_by]  From the player: the agent that received it. Absent while it waits, also for the hosted agent to be started again.
 * @property {true} [past]  Said before this conversation was opened: told again from the agent's own record of it.
 * @property {string} [convo]  With the hosted agent: the `key` of the open conversation it belongs to (`sessions`).
 * @property {true} [undelivered]  From the player: no agent will get it. The agent it was for has left, or too many were waiting; the hosted agent was not running, or too many waited for it.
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
/**
 * The ops of the page protocol that `/api/<op>` takes, by the names used on the wire. `ui_screenshot` is left out: it is
 * for the hosted agent to check its own panel, which is private to the player, and has an MCP tool.
 */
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
export const MAX_AGENT_NAME_CHARS = 24;
/** The id of the agent the bridge itself hosts (`--acp-agent`), among the `agents`. */
export const HOSTED_AGENT_ID = 'acp';
/** Widths `ui_screenshot` may ask for, in pixels. */
export const UI_SCREENSHOT_WIDTH = Object.freeze({ min: 256, max: 1024, default: 768 });
/** Of a permission's `id` and of the ids of its options. */
export const MAX_PERMISSION_ID_CHARS = 64;
/** How much of the conversation the bridge keeps. */
export const MAX_CHAT_MESSAGES = 1000;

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

/**
 * What a rule set wakes an agent with: a request that says which rule set it is from.
 * @param {unknown} raw  The `wake` of a `wake` event.
 * @returns {{ request: PlayerRequest, convo?: string } | null}
 */
export function readWake(raw) {
  const request = readPlayerRequest(raw);
  if (!request || !isObject(raw) || typeof raw.rules !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(raw.rules)) return null;
  delete request.pointing_at;
  delete request.head;
  request.rules = raw.rules;
  return { request, ...(typeof raw.convo === 'string' && /^c\d{1,9}$/.test(raw.convo) ? { convo: raw.convo } : {}) };
}

/**
 * The agent a request from the page is addressed to, if any.
 * @param {unknown} raw  The `request` of a `request` event, or a `speech` event.
 * @returns {string | undefined}
 */
export function readAddressee(raw) {
  return isObject(raw) && typeof raw.to === 'string' && raw.to ? raw.to.slice(0, 64) : undefined;
}

/** Widgets and the controls in them, as in protocol/agent-ui.md §1 and §3. */
const UI_ID = /^[a-z][a-z0-9_-]{0,31}$/;

/**
 * The readers below take the frames about the hosted agent and its panel. A frame that is not as
 * agreed is null, and nothing is done: guessing what was pressed is worse than another press.
 *
 * @param {unknown} raw  A `ui_input` event.
 * @returns {{ revision: number, widget: string, node: string, value?: number | boolean } | null}
 */
export function readUiInput(raw) {
  if (!isObject(raw)) return null;
  const { revision, widget, node, value } = raw;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) return null;
  if (typeof widget !== 'string' || !UI_ID.test(widget) || typeof node !== 'string' || !UI_ID.test(node)) return null;
  if (value === undefined) return { revision, widget, node };
  if (typeof value !== 'boolean' && !(typeof value === 'number' && Number.isFinite(value))) return null;
  return { revision, widget, node, value };
}

/**
 * @param {unknown} raw  A `permission_answer` event.
 * @returns {{ id: string, option_id?: string } | null}  Without `option_id`: cancelled.
 */
export function readPermissionAnswer(raw) {
  /** @param {unknown} v @returns {v is string} */
  const isId = (v) => typeof v === 'string' && v.length > 0 && v.length <= MAX_PERMISSION_ID_CHARS;
  if (!isObject(raw) || !isId(raw.id)) return null;
  if (raw.option_id === undefined) return { id: raw.id };
  return isId(raw.option_id) ? { id: raw.id, option_id: raw.option_id } : null;
}

/**
 * @param {unknown} raw  An `agent_auto_approve` event.
 * @returns {{ on: boolean, id?: string, permission_id?: string } | null}
 */
export function readAutoApprove(raw) {
  if (!isObject(raw) || typeof raw.on !== 'boolean') return null;
  /** @type {{ on: boolean, id?: string, permission_id?: string }} */
  const read = { on: raw.on };
  for (const key of /** @type {const} */ (['id', 'permission_id'])) {
    const v = raw[key];
    if (v === undefined) continue;
    if (typeof v !== 'string' || !v || v.length > MAX_PERMISSION_ID_CHARS) return null;
    read[key] = v;
  }
  return read;
}

/**
 * @param {unknown} raw  A `session_open` event.
 * @returns {{ session: string | null } | { key: string } | null}  `session: null`: a new one. `key`: one that is open.
 */
export function readSessionOpen(raw) {
  if (!isObject(raw)) return null;
  if (raw.key !== undefined) return typeof raw.key === 'string' && /^c\d{1,9}$/.test(raw.key) ? { key: raw.key } : null;
  if (raw.session === undefined) return { session: null };
  return typeof raw.session === 'string' && raw.session && raw.session.length <= 512 ? { session: raw.session } : null;
}

/**
 * @param {unknown} raw  A `session_archive` event: puts a conversation away, or (`archived: false`) back in the list.
 * @returns {{ session: string, archived: boolean } | null}
 */
export function readSessionArchive(raw) {
  if (!isObject(raw) || typeof raw.session !== 'string' || !raw.session || raw.session.length > 512) return null;
  return { session: raw.session, archived: raw.archived !== false };
}

/**
 * @param {unknown} raw  A `session_desktop` event: hands an open conversation to the Claude desktop app.
 * @returns {{ key?: string } | null}  `key`: one that is open; without it, the one the player talks to.
 */
export function readSessionDesktop(raw) {
  if (!isObject(raw)) return null;
  if (raw.key === undefined) return {};
  return typeof raw.key === 'string' && /^c\d{1,9}$/.test(raw.key) ? { key: raw.key } : null;
}

/** @param {unknown} raw  A `change_action` event. @returns {'keep' | 'undo' | null} */
export function readChangeAction(raw) {
  return isObject(raw) && (raw.action === 'keep' || raw.action === 'undo') ? raw.action : null;
}

const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** @param {unknown} raw  A `provider_select` event. @returns {string | null} */
export function readProviderSelect(raw) {
  return isObject(raw) && typeof raw.id === 'string' && PROVIDER_ID_RE.test(raw.id) ? raw.id : null;
}

/** @param {unknown} raw  An `agent_config` event. @returns {{ kind: 'model' | 'effort', value: string } | null} */
export function readAgentConfig(raw) {
  if (!isObject(raw)) return null;
  if (raw.kind !== 'model' && raw.kind !== 'effort') return null;
  if (typeof raw.value !== 'string' || !raw.value || raw.value.length > 160) return null;
  return { kind: raw.kind, value: raw.value };
}
