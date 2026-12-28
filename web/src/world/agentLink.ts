import type { QuatTuple, Vec3Tuple } from '../protocol/packets';
import type { AssetInfo, AssetListing } from './assets/worldAssets';
import {
  CAPTURE_DEFAULT_WIDTH,
  CAPTURE_MAX_WIDTH,
  CAPTURE_MIN_WIDTH,
  CAPTURE_VIEWS,
  type CaptureView,
} from '../scene/captureTypes';
import {
  cleanText,
  readAgent,
  readChange,
  readProviders,
  type Change,
  type HostedAgent,
  type ProvidersState,
} from '../agentUi/types';
import type { AutoApproveWish } from '../agentUi/hostedView';
import type { Transcript } from './agentTalk';
import {
  mergeChat,
  readAgentRef,
  readAgents,
  readChatHistory,
  readChatMessage,
  readSessions,
  type AgentSessions,
  type AgentInfo,
  type AgentRef,
  type ChatMessage,
} from './agentChat';
import {
  WorldError,
  type EntityPatch,
  type EntitySpec,
  type PhysicsConfig,
  type WorldChange,
  type WorldEntity,
  type WorldEvent,
  type WorldStore,
} from './types';
import type { SavedGameInfo } from './rules/savedGames';
import type { RuleSetInfo, RulesHost, RulesLoadArgs } from './rules/types';

/**
 * The page's end of the lobby bridge (tools/lobby-bridge), the local program through which the
 * player's own AI agent acts in the room. It carries out the agent's ops on the `WorldStore` and
 * passes on what the player says and what happens in the world.
 *
 * Nothing contacts localhost until `connect` is called: from an HTTPS page that makes Chrome ask
 * for local network access, which only a player who turned the agent on should see.
 */

// --- Protocol. The source of truth is tools/lobby-bridge/src/protocol.js; change both together.

export const DEFAULT_BRIDGE_URL = 'ws://127.0.0.1:47810/page';
/** Close codes: the bridge says why, where a refused handshake would tell the page nothing. */
export const CLOSE_BAD_TOKEN = 4401;
export const CLOSE_REPLACED = 4409;
export const MAX_REQUEST_CHARS = 4000;
export const MAX_SAY_CHARS = 500;
/** Base64 of a 30 s clip (audio/clip.ts); the bridge refuses more. */
export const MAX_SPEECH_B64_CHARS = 1_280_060;
/** Least time between two pictures of the room. */
export const SCREENSHOT_INTERVAL_MS = 330;
/** The whole answer of a hosted agent's turn. */
export const MAX_REPLY_CHARS = 8000;

export interface PageOps {
  spawn: { args: { spec: unknown }; result: { entity: WorldEntity } };
  update: { args: { id: string; patch: unknown }; result: { entity: WorldEntity } };
  remove: { args: { id: string }; result: { removed: string } };
  /** `removed`: how many entities there were. */
  clear: { args: Record<string, never>; result: { removed: number } };
  get: { args: Record<string, never>; result: RoomView };
  set_physics: { args: { physics: unknown }; result: { physics: PhysicsConfig } };
  /** `agent`: who says it. */
  say: { args: { text: string; agent?: AgentRef }; result: Record<string, never> };
  // Assets: carried out by `asyncOps`, which main.ts fills from assets/assetOps.ts.
  asset_put: { args: { mime?: string; data_b64: string }; result: AssetInfo };
  asset_list: { args: Record<string, never>; result: AssetListing };
  play_sound: { args: { id: string; stop?: boolean }; result: Record<string, never> };
  /** The sound of what an agent just said, made by the bridge: played from its body's head (world/agentVoice.ts). */
  speak: { args: { audio_b64: string; mime: string; agent?: AgentRef; convo?: string }; result: { seconds: number; from: 'body' | 'nowhere'; waiting: number } };
  /** `view` defaults to `player`, `width` (256 to 1024, 4:3) to 768. Shared screens are blank in it. */
  screenshot: { args: { view?: CaptureView; width?: number }; result: Screenshot };
  // Puppets (main.ts `puppetOps`, passed via `asyncOps`; docs/EMBODIED-AGENTS.md).
  puppet_list: { args: { convo?: string }; result: { puppets: unknown[]; yours: string | null } };
  puppet_spawn: { args: { id?: string; name?: string; pos: Vec3Tuple; look_at?: Vec3Tuple }; result: { puppet: unknown } };
  puppet_move: { args: { id?: string; pos: Vec3Tuple; speed?: number; convo?: string }; result: { id: string; pos: Vec3Tuple; arrived: boolean; eta_s?: number } };
  puppet_look: { args: { id?: string; at?: Vec3Tuple; entity?: string; player?: 'mine' | 'friend'; convo?: string }; result: { puppet: unknown } };
  puppet_remove: { args: { id: string }; result: { removed: string } };
  puppet_grab: { args: { id?: string; entity: string; hand?: 'left' | 'right'; convo?: string }; result: { id: string; hand: 'left' | 'right'; holding: string } };
  puppet_release: { args: { id?: string; hand?: 'left' | 'right'; at?: Vec3Tuple; convo?: string }; result: { id: string; hand: 'left' | 'right'; holding: null; released: string } };
  puppet_throw: { args: { id?: string; hand?: 'left' | 'right'; at?: Vec3Tuple; entity?: string; player?: 'mine' | 'friend'; speed?: number; convo?: string }; result: { id: string; hand: 'left' | 'right'; holding: null; released: string; velocity: Vec3Tuple; reaches: boolean } };
  puppet_reach: { args: { id?: string; hand?: 'left' | 'right'; at: Vec3Tuple | null; convo?: string }; result: { puppet: unknown } };
  puppet_catch: { args: { id?: string; entities?: string[]; tag?: string; hand?: 'left' | 'right'; move?: boolean; speed?: number; stop?: boolean; convo?: string }; result: { id: string; catches: object | null } };
  puppet_sense: { args: { id?: string; radius?: number; tag?: string; max?: number; convo?: string }; result: object };
  // Rule sets (world/rules/).
  /** Answers once a script runs, or has failed to. */
  /** With `save` the set is also kept in this browser as a game the player can start from the wrist menu. */
  rules_load: { args: { name: string; rules?: unknown; script?: string; vars?: unknown; shared?: boolean; save?: unknown }; result: RuleSetInfo };
  /** With `forget` the saved game of that name goes too; it need not be loaded then. */
  rules_unload: { args: { name: string; forget?: boolean }; result: { unloaded: string } };
  rules_list: { args: Record<string, never>; result: { sets: RuleSetInfo[]; friend: string[]; saved?: SavedGameInfo[] } };
  /** The panel the player's hosted agent wrote for them, as the player sees it. `width` is 256 to 1024. */
  ui_screenshot: { args: { width?: number }; result: UiScreenshot };
}

export interface UiScreenshot {
  mime: string;
  data_b64: string;
  width: number;
  height: number;
}

export interface Screenshot {
  mime: 'image/jpeg';
  data_b64: string;
  width: number;
  height: number;
  view: CaptureView;
}

export interface RoomView {
  local_peer_id: number;
  entities: WorldEntity[];
  physics: PhysicsConfig;
  engines: string[];
  players: unknown;
}

/**
 * Bridge → page. `agents` is always the first frame after connecting, `chat_history` the second. A
 * `chat` is a new message, or one that changed (same `id`).
 */
export type BridgeMessage =
  | { id: number; op: keyof PageOps; args: Record<string, unknown> }
  | { event: 'agents'; count: number; agents?: AgentInfo[] }
  | { event: 'chat_history'; messages: ChatMessage[] }
  | { event: 'chat'; message: ChatMessage }
  | ({ event: 'transcript' } & Transcript)
  // Only from a bridge that hosts an agent itself (protocol/agent-ui.md §7).
  | ({ event: 'providers' } & ProvidersState)
  | { event: 'agent'; agent: HostedAgent }
  | ({ event: 'agent_reply' } & AgentReply)
  | { event: 'agent_change'; change: Change | null }
  | { event: 'sessions'; sessions: unknown[]; current: string | null; can: boolean; open?: unknown[]; front?: string; archived?: unknown[] }
  | ({ event: 'ui' } & UiFrame);

/** A piece of what the hosted agent says in `turn`; with `done`, the whole answer, in place of the pieces. */
export interface AgentReply {
  turn: number;
  text: string;
  done: boolean;
  /** It is thinking aloud. */
  thought?: true;
  /** With `done`: why the turn ended (`end_turn`, `cancelled`, `error`, …). */
  stop?: string;
}

/** The agent's panel and its state, unchecked: `PanelModel.applyUi` reads it. Without `panel` the state alone changed. */
export interface UiFrame {
  revision: number;
  panel?: unknown;
  state?: unknown;
  errors?: unknown;
}

/** What the player did on the agent's panel: a press (no `value`), a toggle or a slider let go. */
export interface UiInput {
  revision: number;
  widget: string;
  node: string;
  value?: boolean | number;
}

/** `code`: a `WorldError` code, `unknown_op` or `internal`. */
export interface OpError {
  code: string;
  message: string;
}

export interface PlayerRequest {
  text: string;
  peer_id: number;
  /** `Date.now()`. */
  at_ms: number;
  /** Id of the entity the player was pointing at. */
  pointing_at?: string;
  head?: { pos: Vec3Tuple; rot: QuatTuple };
  /** Added by the bridge to what it wrote down from speech. */
  spoken?: true;
}

/** `source`: an agent's tool call, this player (or their simulation), or the friend's side. */
export type WorldNotice = { source: 'agent' | 'local' | 'friend' } & (
  | { kind: 'spawn'; entity: WorldEntity }
  | { kind: 'remove'; id: string }
  | { kind: 'reset' }
  | { kind: 'physics'; physics: PhysicsConfig }
  | { kind: 'event'; event: WorldEvent }
);

/** Page → bridge. `to`: the `id` of the one agent a request is for; without it, any agent may take it. */
export type PageMessage =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: OpError }
  | { event: 'request'; request: PlayerRequest & { to?: string } }
  | ({ event: 'speech'; audio_b64: string; to?: string } & Omit<PlayerRequest, 'text' | 'spoken'>)
  | { event: 'world'; change: WorldNotice }
  | ({ event: 'ui_input' } & UiInput)
  | { event: 'agent_cancel' }
  /** Honoured while the hosted agent's status is `error` or `stopped`. */
  | { event: 'agent_restart' }
  /** Without `option_id`: the question was dismissed. */
  | { event: 'permission_answer'; id: string; option_id?: string }
  | { event: 'change_action'; action: 'keep' | 'undo' }
  /** The hosted agent's conversation to go on with: one of `sessions`, or without `session` a new one. It is started again for it. */
  | { event: 'session_open'; session?: string; key?: string }
  | { event: 'session_archive'; session: string; archived: boolean }
  /** Hands an open conversation to the Claude desktop app; without `key`, the one that is talked to. */
  | { event: 'session_desktop'; key?: string }
  | { event: 'session_browse' }
  /** `on: true` alone brings up a `confirm`; with its `id` it switches auto-approve on. */
  | { event: 'agent_auto_approve'; on: boolean; id?: string; permission_id?: string }
  /** Switch active configured ACP provider. */
  | { event: 'provider_select'; id: string }
  /** Change the active session's model or effort/thought level. */
  | { event: 'agent_config'; kind: 'model' | 'effort'; value: string }
  /** A rule set in the room asks an agent to take a turn. */
  | { event: 'wake'; wake: PlayerRequest & { rules: string; convo?: string; to?: string } };

// --- Client.

/**
 * `connecting`: first attempt, or the connection just dropped. `unreachable`: no answer, still
 * retrying (the bridge is not running, does not allow this page's origin, or the browser blocked
 * it; a page cannot tell these apart). `unauthorized`: wrong token, not retrying.
 */
export type AgentLinkState = 'off' | 'connecting' | 'connected' | 'unauthorized' | 'unreachable';

/** The part of `WebSocket` the link uses. */
export interface AgentSocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  onmessage: ((ev: MessageEvent) => void) | null;
  onclose: ((ev: CloseEvent) => void) | null;
  send(data: string): void;
  close(): void;
}

export interface AgentLinkOptions {
  store: WorldStore;
  /** Head and hand poses of both players, for the agent's `world_get`. */
  getPlayers: () => unknown;
  /** Names of the physics engines this page can run. */
  listEngines: () => string[];
  /** An agent has something to tell the player (≤ MAX_SAY_CHARS). Show it as text, never as HTML. */
  /** `about`: of the hosted agent, the open conversation it is said in, and whether it is the answer of a turn. */
  onSay: (text: string, agent?: AgentRef, about?: { convo: string; reply: boolean }) => void;
  onStatus: (state: AgentLinkState, agents: number) => void;
  /** The list of agents changed, or what one of them is doing. */
  onAgents?: (agents: readonly AgentInfo[]) => void;
  /** The conversation changed. Show it as text, never as HTML. */
  onChat?: (chat: readonly ChatMessage[]) => void;
  /** Ops that live elsewhere or take a while, by name. A rejection becomes the op's error. */
  asyncOps?: Record<string, (args: Record<string, unknown>) => Promise<unknown>>;
  /** Throws a `WorldError` when a spec or patch refers to an asset the room does not have. */
  requireAssets?: (change: unknown) => void;
  /** Takes a picture of the room for the agent. Without it the page does not know the op. */
  /** `who`: the op's arguments, which say which puppet the view `puppet` is from. */
  takeScreenshot?: (view: CaptureView, width: number, who: Record<string, unknown>) => Promise<Screenshot>;
  /** What the bridge made of the last `sendSpeech`. */
  onTranscript?: (result: Transcript) => void;
  /** Rule sets; without it the page does not know their ops. */
  rules?: Pick<RulesHost, 'load' | 'unload' | 'list' | 'friendSets'> & {
    /** Saved games (world/rules/savedGames.ts); without these the page keeps none. */
    forget?: (name: string) => boolean;
    saved?: () => SavedGameInfo[];
  };
  /**
   * The agent the bridge itself runs: how it is, or null when there is none or the bridge is gone. The
   * player's panel and all that follows is only ever about this one.
   */
  onHostedAgent?: (agent: HostedAgent | null) => void;
  /** The configured ACP providers exposed by the bridge, and which one is active. */
  onProviders?: (providers: ProvidersState) => void;
  /** What it is saying right now. The finished answer also comes as a chat message. Show it as text, never as HTML. */
  onAgentReply?: (reply: AgentReply) => void;
  /** Its conversations to choose from, and the one that is open; null when the bridge is gone. Titles are text, never HTML. */
  onSessions?: (sessions: AgentSessions | null) => void;
  /** What it changed in its workspace and the player has yet to keep or undo, or null. */
  onAgentChange?: (change: Change | null) => void;
  /** Its panel. When the bridge goes away, one with `panel: null` and no state. */
  onUi?: (frame: UiFrame) => void;
  /** Takes a picture of the panel; null when that cannot be done here. Without it the page does not know the op. */
  takeUiScreenshot?: (width: number) => UiScreenshot | null;
  /** For tests. */
  WebSocket?: new (url: string) => AgentSocket;
}

export interface RequestContext {
  /** Id of the one agent this is for. */
  to?: string;
  pointing_at?: string;
  head?: { pos: Vec3Tuple; rot: QuatTuple };
}

export interface AgentLink {
  readonly state: AgentLinkState;
  /** Agent sessions connected to the bridge; 0 unless `connected`. */
  readonly agents: number;
  /** Who they are; empty unless `connected`, and with a bridge that does not name them. */
  readonly agentList: readonly AgentInfo[];
  /** The conversation so far, oldest first. Kept by the bridge; what was last seen stays here while it is away. */
  readonly chat: readonly ChatMessage[];
  connect(url: string, token: string): void;
  disconnect(): void;
  /**
   * Sends what the player typed or said. While the connection is being made it waits here. False
   * when there is nothing to send, or the link is off or refused.
   */
  sendRequest(text: string, context?: RequestContext): boolean;
  /**
   * Sends a recording (base64 of a WAV, see audio/clip.ts) to be written down and queued like a typed
   * request. False unless connected: a recording is not kept waiting.
   */
  sendSpeech(audioB64: string, context?: RequestContext): boolean;
  /**
   * A rule set in the room asks an agent to take a turn. `convo`: the hosted agent's open conversation it is for;
   * `to`: the one agent. False when the link is not up: a wake does not wait.
   */
  sendWake(text: string, wake: { rules: string; convo?: string; to?: string }): boolean;
  /** The agent the bridge hosts; null unless `connected`, and with a bridge that hosts none. */
  readonly hostedAgent: HostedAgent | null;
  /** Configured ACP providers exposed by the bridge; empty unless `connected`. */
  readonly providers: ProvidersState;
  /** Its change that waits for keep or undo. */
  readonly agentChange: Change | null;
  /** Its conversations, as the bridge last said; null before it has. */
  readonly sessions: AgentSessions | null;
  /** Goes on in that conversation of the hosted agent, or (null) in a new one. Ends a turn that runs. */
  openSession(id: string | null): boolean;
  /** Talks to one that is open already, by its key. It goes on with what it is doing. */
  frontConvo(key: string): boolean;
  /** Puts a conversation away (true): it is kept but no longer listed. False brings it back. */
  archiveSession(id: string, archived: boolean): boolean;
  /** Hands an open conversation to the Claude desktop app, which goes on with the same one. It comes back when the app lets it go. */
  desktopConvo(key: string): boolean;
  // What the player does with it. Each is false unless connected: none is kept for later.
  sendUiInput(input: UiInput): boolean;
  /** Stops the hosted agent's turn. */
  cancelAgent(): boolean;
  /** Starts the hosted agent again after it has ended. */
  restartAgent(): boolean;
  /** Switches to another configured ACP provider. */
  selectProvider(id: string): boolean;
  /** Changes the active session's model or effort/thought level. */
  setAgentConfig(kind: 'model' | 'effort', value: string): boolean;
  answerPermission(id: string, optionId?: string): boolean;
  resolveChange(action: 'keep' | 'undo'): boolean;
  setAutoApprove(wish: AutoApproveWish): boolean;
  dispose(): void;
}

const OPEN = 1;
const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 30_000;
const MAX_WAITING_REQUESTS = 10;
/** World notices are dropped while this much is unsent; replies and requests never are. */
const MAX_BUFFERED_BYTES = 1024 * 1024;

type OpResult = PageOps[keyof PageOps]['result'];

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export function createAgentLink(opts: AgentLinkOptions): AgentLink {
  const { store } = opts;
  const Socket = opts.WebSocket ?? (WebSocket as unknown as new (url: string) => AgentSocket);

  let ws: AgentSocket | null = null;
  let target = '';
  let wanted = false;
  let disposed = false;
  let state: AgentLinkState = 'off';
  let agents = 0;
  let retryMs = RETRY_MIN_MS;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** An op is being carried out: store changes made now are the agent's. */
  let inOp = false;
  let waiting: Array<PlayerRequest & { to?: string }> = [];
  let agentList: AgentInfo[] = [];
  let chat: ChatMessage[] = [];
  let hostedAgent: HostedAgent | null = null;
  let providers: ProvidersState = { active: null, providers: [] };
  let agentChange: Change | null = null;
  /** A panel or its state arrived on this connection, so there is something to clear. */
  let uiShown = false;
  let sessions: AgentSessions | null = null;

  const setStatus = (next: AgentLinkState, count = 0, list: AgentInfo[] = []): void => {
    const changed = next !== state || count !== agents;
    const listChanged = JSON.stringify(list) !== JSON.stringify(agentList);
    // A hosted agent is only known through its bridge.
    const gone = next !== 'connected';
    const agentGone = gone && hostedAgent !== null;
    const providersGone = gone && (providers.providers.length > 0 || providers.active !== null);
    const changeGone = gone && agentChange !== null;
    const uiGone = gone && uiShown;
    const sessionsGone = gone && sessions !== null;
    // All of it before any callback: what one of them reads has to fit together.
    state = next;
    agents = count;
    if (listChanged) agentList = list;
    if (gone) {
      hostedAgent = null;
      providers = { active: null, providers: [] };
      agentChange = null;
      uiShown = false;
      sessions = null;
    }
    if (changed) opts.onStatus(state, agents);
    if (listChanged) opts.onAgents?.(agentList);
    if (providersGone) opts.onProviders?.(providers);
    if (agentGone) opts.onHostedAgent?.(null);
    if (changeGone) opts.onAgentChange?.(null);
    if (sessionsGone) opts.onSessions?.(null);
    if (uiGone) opts.onUi?.({ revision: 0, panel: null, state: {}, errors: [] });
  };

  const send = (msg: PageMessage): void => {
    if (ws?.readyState === OPEN) ws.send(JSON.stringify(msg));
  };

  /** For what makes no sense any more once the bridge is back. */
  const sendNow = (msg: PageMessage): boolean => {
    if (state !== 'connected' || ws?.readyState !== OPEN) return false;
    send(msg);
    return true;
  };

  /** The rule set ops; undefined for any other. */
  const runRulesOp = (op: unknown, args: Record<string, unknown>): OpResult | Promise<OpResult> | undefined => {
    const { rules } = opts;
    if (!rules) return undefined;
    if (op === 'rules_load') return rules.load(args as RulesLoadArgs);
    if (op === 'rules_list') return { sets: rules.list(), friend: rules.friendSets(), ...(rules.saved ? { saved: rules.saved() } : {}) };
    if (op !== 'rules_unload') return undefined;
    const name = String(args.name);
    const forgotten = args.forget === true && rules.forget?.(name) === true;
    if (!rules.unload(name) && !forgotten) throw new WorldError('not_found', `there is no rule set "${name}"; rules_list names them`);
    return { unloaded: name };
  };

  const checkWidth = (width: unknown): number => {
    if (!Number.isInteger(width) || (width as number) < CAPTURE_MIN_WIDTH || (width as number) > CAPTURE_MAX_WIDTH) {
      throw new WorldError('invalid', `width must be a whole number from ${CAPTURE_MIN_WIDTH} to ${CAPTURE_MAX_WIDTH}`);
    }
    return width as number;
  };

  const uiScreenshot = (width: unknown): UiScreenshot => {
    const shot = opts.takeUiScreenshot!(checkWidth(width));
    if (!shot) throw new WorldError('unavailable', 'this page cannot take a picture of the panel');
    return shot;
  };

  const runOp = (op: unknown, args: Record<string, unknown>): OpResult | Promise<OpResult> => {
    const ruled = runRulesOp(op, args);
    if (ruled) return ruled;
    if (op === 'ui_screenshot' && opts.takeUiScreenshot) return uiScreenshot(args.width ?? CAPTURE_DEFAULT_WIDTH);
    switch (op) {
      case 'spawn':
        if (!isObject(args.spec)) throw new WorldError('invalid', 'spec must be an object');
        opts.requireAssets?.(args.spec);
        return { entity: store.spawn(args.spec as EntitySpec) };
      case 'update':
        if (!isObject(args.patch)) throw new WorldError('invalid', 'patch must be an object');
        opts.requireAssets?.(args.patch);
        return { entity: store.update(String(args.id), args.patch as EntityPatch) };
      case 'remove': {
        const id = String(args.id);
        if (!store.remove(id)) throw new WorldError('not_found', `there is no entity "${id}"`);
        return { removed: id };
      }
      case 'clear': {
        const removed = store.size;
        store.clear();
        return { removed };
      }
      case 'get':
        return {
          local_peer_id: store.localPeerId,
          entities: [...store.entities()],
          physics: store.physics,
          engines: opts.listEngines(),
          players: opts.getPlayers(),
        };
      case 'set_physics':
        if (!isObject(args.physics)) throw new WorldError('invalid', 'physics must be an object');
        store.setPhysics(args.physics as unknown as PhysicsConfig);
        return { physics: store.physics };
      case 'say': {
        const text = typeof args.text === 'string' ? args.text.trim() : '';
        if (!text || text.length > MAX_SAY_CHARS) {
          throw new WorldError('invalid', `text must be 1 to ${MAX_SAY_CHARS} characters`);
        }
        const who = readAgentRef(args.agent) ?? undefined;
        if (typeof args.convo === 'string' && /^c\d{1,9}$/.test(args.convo)) opts.onSay(text, who, { convo: args.convo, reply: args.reply === true });
        else opts.onSay(text, who);
        return {};
      }
      default:
        throw Object.assign(new Error(`this lobby page does not know "${String(op)}"; it may need a reload`), {
          code: 'unknown_op',
        });
    }
  };

  /** For `asyncOps`. Only what one changes before it first waits counts as the agent's. */
  const answerLater = async (id: number, run: Promise<unknown>): Promise<void> => {
    const from = ws;
    let reply: PageMessage;
    try {
      reply = { id, ok: true, result: await run };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      reply = { id, ok: false, error: { code: err instanceof WorldError ? err.code : 'internal', message } };
    }
    // Ids belong to a connection: another one may use the same number for something else.
    if (ws === from) send(reply);
  };

  // --- Screenshots: the one op that takes time, and changes nothing in the store.

  let shooting = false;
  let lastShotMs = -Infinity;

  const screenshot = async (args: Record<string, unknown>): Promise<Screenshot> => {
    const { view = 'player' } = args;
    if (!CAPTURE_VIEWS.includes(view as CaptureView)) {
      throw new WorldError('invalid', `view must be one of ${CAPTURE_VIEWS.join(', ')}`);
    }
    const width = checkWidth(args.width ?? CAPTURE_DEFAULT_WIDTH);
    if (shooting || Date.now() - lastShotMs < SCREENSHOT_INTERVAL_MS) {
      throw new WorldError('limit', 'at most 3 screenshots a second, one at a time: try again in a moment');
    }
    shooting = true;
    lastShotMs = Date.now();
    try {
      return await opts.takeScreenshot!(view as CaptureView, width, args);
    } finally {
      shooting = false;
    }
  };

  const answerScreenshot = (id: number, args: Record<string, unknown>): void => {
    const asked = ws;
    // A connection made meanwhile numbers its own calls.
    const reply = (msg: PageMessage): void => {
      if (ws === asked) send(msg);
    };
    screenshot(args).then(
      (result) => reply({ id, ok: true, result }),
      (err: unknown) => {
        const code = err instanceof WorldError ? err.code : 'internal';
        reply({ id, ok: false, error: { code, message: err instanceof Error ? err.message : String(err) } });
      },
    );
  };

  const answer = (id: number, op: unknown, args: Record<string, unknown>): void => {
    if (op === 'screenshot' && opts.takeScreenshot) return answerScreenshot(id, args);
    if (typeof op === 'string' && opts.asyncOps && Object.hasOwn(opts.asyncOps, op)) {
      inOp = true;
      const run = opts.asyncOps[op](args);
      inOp = false;
      void answerLater(id, run);
      return;
    }
    const refuse = (err: unknown): PageMessage => {
      const known = err instanceof WorldError || (err as { code?: unknown } | null)?.code === 'unknown_op';
      return {
        id,
        ok: false,
        error: {
          code: known ? (err as unknown as OpError).code : 'internal',
          message: err instanceof Error ? err.message : String(err),
        },
      };
    };
    inOp = true;
    let reply: PageMessage;
    try {
      const result = runOp(op, args);
      if (result instanceof Promise) {
        // Changes made after this are not counted as the agent's own.
        // Ids belong to a connection: another one may use the same number for something else.
        const from = ws;
        const later = (msg: PageMessage): void => {
          if (ws === from) send(msg);
        };
        result.then((late) => later({ id, ok: true, result: late }), (err) => later(refuse(err)));
        return;
      }
      reply = { id, ok: true, result };
    } catch (err) {
      reply = refuse(err);
    } finally {
      inOp = false;
    }
    send(reply);
  };

  const receive = (data: unknown): void => {
    if (typeof data !== 'string') return;
    let msg: unknown;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    if (!isObject(msg)) return;
    if (msg.event === 'agents' && typeof msg.count === 'number') {
      retryMs = RETRY_MIN_MS;
      setStatus('connected', msg.count, readAgents(msg.agents));
      const requests = waiting;
      waiting = [];
      for (const request of requests) send({ event: 'request', request });
    } else if (msg.event === 'chat_history') {
      chat = readChatHistory(msg.messages);
      opts.onChat?.(chat);
    } else if (msg.event === 'chat') {
      const message = readChatMessage(msg.message);
      if (!message) return;
      chat = mergeChat(chat, message);
      opts.onChat?.(chat);
    } else if (msg.event === 'transcript') {
      if (typeof msg.text === 'string') {
        opts.onTranscript?.({ text: msg.text.slice(0, MAX_REQUEST_CHARS) });
      } else if (isObject(msg.error)) {
        const { code, message } = msg.error;
        opts.onTranscript?.({ error: { code: String(code), message: String(message).slice(0, MAX_SAY_CHARS) } });
      }
    } else if (msg.event === 'providers') {
      providers = readProviders(msg);
      opts.onProviders?.(providers);
    } else if (msg.event === 'agent') {
      hostedAgent = readAgent(msg.agent);
      opts.onHostedAgent?.(hostedAgent);
    } else if (msg.event === 'agent_change') {
      agentChange = readChange(msg.change);
      opts.onAgentChange?.(agentChange);
    } else if (msg.event === 'sessions') {
      sessions = readSessions(msg);
      opts.onSessions?.(sessions);
    } else if (msg.event === 'agent_reply') {
      if (typeof msg.turn !== 'number' || !Number.isFinite(msg.turn)) return;
      opts.onAgentReply?.({
        turn: msg.turn,
        text: cleanText(msg.text, MAX_REPLY_CHARS, true),
        done: msg.done === true,
        ...(msg.thought === true ? { thought: true as const } : {}),
        ...(typeof msg.stop === 'string' ? { stop: cleanText(msg.stop, 40) } : {}),
      });
    } else if (msg.event === 'ui') {
      if (typeof msg.revision !== 'number' || !Number.isFinite(msg.revision)) return;
      uiShown = true;
      const { revision, panel, state: values, errors } = msg;
      // Whether there is a `panel` at all says what kind of frame it is.
      opts.onUi?.({ revision, ...('panel' in msg ? { panel, errors } : {}), state: values });
    } else if (typeof msg.id === 'number') {
      answer(msg.id, msg.op, isObject(msg.args) ? msg.args : {});
    }
  };

  /** Ends the current socket and any retry, without reporting. */
  const drop = (): void => {
    if (retryTimer !== null) clearTimeout(retryTimer);
    retryTimer = null;
    const old = ws;
    ws = null;
    if (!old) return;
    old.onmessage = null;
    old.onclose = null;
    try {
      old.close();
    } catch {
      // already closed
    }
  };

  const stop = (final: AgentLinkState): void => {
    wanted = false;
    waiting = [];
    drop();
    setStatus(final);
  };

  const open = (): void => {
    let socket: AgentSocket;
    try {
      socket = new Socket(target);
    } catch {
      stop('unreachable'); // not an address a socket can be opened to; retrying would not help
      return;
    }
    ws = socket;
    socket.onmessage = (ev) => {
      if (ws === socket) receive(ev.data);
    };
    socket.onclose = (ev) => {
      if (ws !== socket) return;
      ws = null;
      if (ev.code === CLOSE_BAD_TOKEN) return stop('unauthorized');
      // Another tab, or a newer build of this page, has the bridge now.
      if (ev.code === CLOSE_REPLACED) return stop('off');
      if (!wanted) return;
      setStatus(state === 'connected' ? 'connecting' : 'unreachable');
      // onStatus may have turned the link off or connected it elsewhere.
      if (!wanted || ws !== null || retryTimer !== null) return;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        open();
      }, retryMs);
      retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
    };
  };

  const notice = (change: WorldChange): WorldNotice | null => {
    const source = inOp ? 'agent' : 'remote' in change && change.remote ? 'friend' : 'local';
    switch (change.kind) {
      case 'spawn':
        return { kind: 'spawn', source, entity: change.entity };
      case 'remove':
        return { kind: 'remove', source, id: change.entity.id };
      case 'reset':
        return { kind: 'reset', source };
      case 'physics':
        return { kind: 'physics', source, physics: change.physics };
      case 'event':
        return { kind: 'event', source, event: change.event };
      default:
        return null; // updates and ownership are mostly motion: the agent asks with world_get
    }
  };

  const unsubscribe = store.subscribe((change) => {
    if (state !== 'connected' || !ws || ws.bufferedAmount > MAX_BUFFERED_BYTES) return;
    const msg = notice(change);
    if (msg) send({ event: 'world', change: msg });
  });

  return {
    get state() {
      return state;
    },
    get agents() {
      return agents;
    },
    get agentList() {
      return agentList;
    },
    get chat() {
      return chat;
    },
    get hostedAgent() {
      return hostedAgent;
    },
    get providers() {
      return providers;
    },
    get agentChange() {
      return agentChange;
    },
    get sessions() {
      return sessions;
    },
    openSession: (id) => sendNow({ event: 'session_open', ...(id !== null ? { session: id } : {}) }),
    frontConvo: (key) => sendNow({ event: 'session_open', key }),
    archiveSession: (id, archived) => sendNow({ event: 'session_archive', session: id, archived }),
    desktopConvo: (key) => sendNow({ event: 'session_desktop', key }),

    connect(url, token) {
      if (disposed) return;
      drop();
      wanted = true;
      retryMs = RETRY_MIN_MS;
      try {
        const u = new URL(url.trim() || DEFAULT_BRIDGE_URL);
        u.searchParams.set('token', token.trim());
        target = u.toString();
      } catch {
        stop('unreachable');
        return;
      }
      setStatus('connecting');
      if (wanted && ws === null) open();
    },

    disconnect: () => stop('off'),

    sendRequest(text, context = {}) {
      const trimmed = text.trim().slice(0, MAX_REQUEST_CHARS);
      if (!trimmed || !wanted) return false;
      const request: PlayerRequest & { to?: string } = { text: trimmed, peer_id: store.localPeerId, at_ms: Date.now() };
      if (context.to !== undefined) request.to = context.to;
      if (context.pointing_at !== undefined) request.pointing_at = context.pointing_at;
      if (context.head) request.head = context.head;
      if (state === 'connected' && ws?.readyState === OPEN) {
        send({ event: 'request', request });
      } else {
        if (waiting.length >= MAX_WAITING_REQUESTS) return false;
        waiting.push(request);
      }
      return true;
    },

    sendSpeech(audioB64, context = {}) {
      if (state !== 'connected' || ws?.readyState !== OPEN) return false;
      if (!audioB64 || audioB64.length > MAX_SPEECH_B64_CHARS) return false;
      const { pointing_at, head, to } = context;
      send({
        event: 'speech',
        audio_b64: audioB64,
        peer_id: store.localPeerId,
        at_ms: Date.now(),
        ...(to !== undefined ? { to } : {}),
        ...(pointing_at !== undefined ? { pointing_at } : {}),
        ...(head ? { head } : {}),
      });
      return true;
    },

    sendWake(text, { rules, convo, to }) {
      const trimmed = text.trim().slice(0, MAX_REQUEST_CHARS);
      if (!trimmed || state !== 'connected' || ws?.readyState !== OPEN) return false;
      send({
        event: 'wake',
        wake: { text: trimmed, rules, peer_id: store.localPeerId, at_ms: Date.now(), ...(convo !== undefined ? { convo } : {}), ...(to !== undefined ? { to } : {}) },
      });
      return true;
    },

    sendUiInput: ({ revision, widget, node, value }) =>
      sendNow({ event: 'ui_input', revision, widget, node, ...(value !== undefined ? { value } : {}) }),
    cancelAgent: () => sendNow({ event: 'agent_cancel' }),
    restartAgent: () => sendNow({ event: 'agent_restart' }),
    selectProvider: (id) => sendNow({ event: 'provider_select', id }),
    setAgentConfig: (kind, value) => sendNow({ event: 'agent_config', kind, value }),
    answerPermission: (id, optionId) =>
      sendNow({ event: 'permission_answer', id, ...(optionId !== undefined ? { option_id: optionId } : {}) }),
    resolveChange: (action) => sendNow({ event: 'change_action', action }),
    setAutoApprove: ({ on, id, permissionId }) =>
      sendNow({ event: 'agent_auto_approve', on, ...(id !== undefined ? { id } : {}), ...(permissionId !== undefined ? { permission_id: permissionId } : {}) }),

    dispose() {
      disposed = true;
      unsubscribe();
      stop('off');
    },
  };
}

// --- Pairing: the bridge's address and token, from the link it prints.

export interface AgentPairing {
  url: string;
  token: string;
}

export const AGENT_PAIRING_KEY = 'vr-lobby.agent';

type PairingStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/**
 * Splits `ws://127.0.0.1:47810/page?token=…`. Only an address on this computer is accepted: the text
 * can come from a link somebody else made, and whoever runs the bridge controls the room.
 */
function parseBridgeAddress(text: string): AgentPairing | null {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  const token = url.searchParams.get('token')?.trim();
  if (!token || url.protocol !== 'ws:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return null;
  return { url: `ws://${url.host}${url.pathname}`, token };
}

/**
 * Reads the pairing from `location.hash` (`#agent=…`), where the bridge's link puts it: a browser
 * never sends the fragment to the server. Remove it from the address bar afterwards with
 * `stripAgentFragment` and `history.replaceState`, so that it is not shared with a copied link.
 */
export function parseAgentFragment(hash: string): AgentPairing | null {
  const value = new URLSearchParams(hash.replace(/^#/, '')).get('agent');
  return value === null ? null : parseBridgeAddress(value.trim());
}

/** `hash` without its `agent` part, everything else (such as an invite) untouched; '' when nothing is left. */
export function stripAgentFragment(hash: string): string {
  const rest = hash
    .replace(/^#/, '')
    .split('&')
    .filter((part) => part !== '' && !/^agent(=|$)/.test(part))
    .join('&');
  return rest ? `#${rest}` : '';
}

/** What a player may paste into a settings field: the whole link, the bridge address, or just the token. */
export function parseAgentPairing(text: string): AgentPairing | null {
  const trimmed = text.trim();
  if (/^[A-Za-z0-9_-]{32,}$/.test(trimmed)) return { url: DEFAULT_BRIDGE_URL, token: trimmed };
  const hashAt = trimmed.indexOf('#');
  return hashAt >= 0 ? parseAgentFragment(trimmed.slice(hashAt)) : parseBridgeAddress(trimmed);
}

export function loadAgentPairing(storage: PairingStorage): AgentPairing | null {
  try {
    const saved: unknown = JSON.parse(storage.getItem(AGENT_PAIRING_KEY) ?? 'null');
    if (!isObject(saved) || typeof saved.url !== 'string' || typeof saved.token !== 'string' || !saved.token) return null;
    return { url: saved.url, token: saved.token };
  } catch {
    return null; // storage unavailable or not ours
  }
}

/** Keeps the pairing in this browser; null forgets it. */
export function saveAgentPairing(storage: PairingStorage, pairing: AgentPairing | null): void {
  try {
    if (pairing) storage.setItem(AGENT_PAIRING_KEY, JSON.stringify(pairing));
    else storage.removeItem(AGENT_PAIRING_KEY);
  } catch {
    // storage unavailable (private mode): the pairing lasts until the page closes
  }
}
