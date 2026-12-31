import { ListenStream, type ListenOptions } from '../audio/listenStream.ts';
import type { AgentSettings } from '../settings/agentAccess.ts';
import { readTrace, type TracePiece } from './agentTrace.ts';
import { readBridgeConfig, type BridgeConfig } from './bridgeSettings.ts';
import { VOICE_CAPABILITY, createVoiceFrames, type VoiceLink } from './voices/voiceLink.ts';
import { gizmoNote } from './sets.ts';
import type { QuatTuple, Vec3Tuple } from '../protocol/packets';
import { createBridgeVideo, type BridgeVideoState } from './bridgeVideo.ts';
import { BRIDGE_LISTEN_PATH, BRIDGE_PAGE_PATH, BRIDGE_PROTOCOL_VERSION, type BridgeMessage, type LinkContentKind, type PageMessage, type Picture, type ScriptAnswer } from './bridgeV2.ts';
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
import {
  mergeChat,
  readAgentRef,
  readAgents,
  readChatHistory,
  readChatMessage,
  PERSONA_CHOICE,
  HOSTED_AGENT_ID,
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
import type { OpCaller } from './agentBodies.ts';
import { actingPlayer, changeSide, peerOfSide, type PlayerSide } from '../ui/guest.ts';
import type { AgentInput } from '../screen/desktopAgent.ts';
import type { KeyboardInput } from '../screen/forwardedScreens.ts';

/**
 * The page's end of the lobby bridge (bridge/), the local program through which the player's own AI
 * agent acts in the room. It carries out the agent's ops on the `WorldStore`, passes on what the player
 * says and what happens in the world, and opens what else the bridge offers: speech and video.
 *
 * Nothing contacts localhost until `connect` is called: from an HTTPS page that makes Chrome ask
 * for local network access, which only a player who turned the agent on should see.
 */

// --- Protocol: protocol/bridge-v2.md. Its types are generated (bridgeV2.ts) from the bridge's.

export const DEFAULT_BRIDGE_URL = `ws://127.0.0.1:47810${BRIDGE_PAGE_PATH}`;
const MINIMAL_PAGE_PATH = '/minimal/v1';
/** Close codes: the bridge says why, where a refused handshake would tell the page nothing. */
export const CLOSE_PROTOCOL = 4400;
export const CLOSE_BAD_TOKEN = 4401;
export const CLOSE_REPLACED = 4409;
export const MAX_REQUEST_CHARS = 100_000;
export const MAX_SAY_CHARS = 500;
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
  /** `agent`: who says it. `convo`: of the hosted agent, the open conversation it is said in. */
  room_caption: { args: { text: string; agent?: AgentRef; convo?: string }; result: Record<string, never> };
  // Assets: carried out by `asyncOps`, which main.ts fills from assets/assetOps.ts.
  asset_put: { args: { mime?: string; data_b64: string }; result: AssetInfo };
  asset_list: { args: Record<string, never>; result: AssetListing };
  play_sound: { args: { id: string; stop?: boolean }; result: Record<string, never> };
  /** The sound of what an agent just said, made by the bridge: played from its body's head (world/agentVoice.ts). */
  speak: { args: { audio_b64: string; mime: string; agent?: AgentRef; convo?: string }; result: { seconds: number; from: 'body' | 'nowhere'; waiting: number } | { muted: true } };
  /** `view` defaults to `player`, `width` (256 to 1024, 4:3) to 768. */
  screenshot: { args: { view?: CaptureView; width?: number }; result: Screenshot };
  /** The caller's own voice (world/roomVoices.ts). Without `volume` it only asks. */
  puppet_volume: { args: { volume?: number; agent?: AgentRef; convo?: string }; result: { volume: number } };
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

/** Result of asking the bridge to fetch a web URL or local file for a reader panel. */
export interface LinkFetchResult {
  ok: boolean;
  kind?: LinkContentKind | undefined;
  title?: string | undefined;
  final_url?: string | undefined;
  body?: string | undefined;
  truncated?: boolean | undefined;
  error?: string | undefined;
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
  /** `voice`: written down from speech, so words may be misheard, and it may be a command for the lobby. */
  source?: 'typed' | 'voice';
  picture?: Picture;
  /** Further ones, for a bridge that takes several. */
  more_pictures?: Picture[];
}

/** `source`: an agent's tool call, this player (or their simulation), or the friend's side. */
export type WorldNotice = { source: 'agent' | 'local' | 'friend' } & (
  | { kind: 'spawn'; entity: WorldEntity }
  | { kind: 'remove'; id: string }
  | { kind: 'reset' }
  | { kind: 'physics'; physics: PhysicsConfig }
  | { kind: 'event'; event: WorldEvent }
);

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
  onopen: (() => void) | null;
  onmessage: ((ev: MessageEvent) => void) | null;
  onclose: ((ev: CloseEvent) => void) | null;
  send(data: string): void;
  close(): void;
}

export interface SpeechPrefsAccess {
  get(): { stt?: object | undefined; tts?: object | undefined };
  /** Empty leaves it to the server. */
  setWord(kind: 'stt' | 'tts', field: 'language' | 'model' | 'voice', value: string): void;
}

export interface AgentLinkOptions {
  /** The page's config map, where the client of the bridge offers it to agents (Minimal Bridge). */
  settings?: AgentSettings;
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
  /** The screens the bridge can forward, and the one that is shown. */
  onVideo?: (video: BridgeVideoState) => void;
  /** Personas (docs/PERSONAS.md): every `persona.*` frame. With it the page says that it knows them. */
  onPersona?: (frame: BridgeMessage) => void;
  /** A bridge that knows personas connected, or it is gone. */
  onPersonaBridge?: (up: boolean) => void;
  /**
   * The bridge asks whether a script may run (`script.prompt`), or no longer asks: `null`, also when the
   * bridge is gone. With it the page says that it knows the question.
   */
  onScriptPrompt?: (prompt: unknown) => void;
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
  /** What a conversation of the hosted agent thought and did; with `reset`, all there is of it. */
  onTrace?: (convo: string, pieces: TracePiece[], reset: boolean) => void;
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
  /** The lobby's own sound, which a screen that is heard from where it stands needs kept on the headset. */
  lobbyAudio?: () => Promise<AudioContext>;
  /** For tests. */
  WebSocket?: new (url: string, protocols?: string[]) => AgentSocket;
  listenSocket?: ListenOptions['connect'];
  createPeer?: () => RTCPeerConnection;
}

export interface RequestContext {
  /** Id of the one agent this is for. */
  to?: string;
  pointing_at?: string;
  head?: { pos: Vec3Tuple; rot: QuatTuple };
  source?: 'typed' | 'voice';
  /** Who of the two said or pressed it; who is acting now where it is left out (ui/guest.ts). */
  player?: PlayerSide;
  /** What the player saw; dropped for a bridge that does not take pictures (`canSendPictures`). */
  pictures?: readonly Picture[] | undefined;
}

export interface IdeasFile {
  path: string;
  text: string;
}

export type IdeasResult = { ok: true; files: IdeasFile[]; warning?: string } | { ok: false; error: string };

/** The players' private ideas repository on a connected bridge's computer (minimalBridge/ideasRepo.ts). */
export interface IdeasSource {
  /** Some connected bridge is configured to read it. */
  readonly available: boolean;
  /** `pull`: brings the clone up to date first. Never rejects. */
  load(pull: boolean): Promise<IdeasResult>;
}

export interface AgentLink {
  readonly state: AgentLinkState;
  /** Agent sessions connected to the bridge; 0 unless `connected`. */
  readonly agents: number;
  /** Who they are; empty unless `connected`, and with a bridge that does not name them. */
  readonly agentList: readonly AgentInfo[];
  /** There are no agents to talk to by themselves, only personas' instances and guests (world/talkList.ts). */
  readonly personasOnly?: boolean;
  /** The conversation so far, oldest first. Kept by the bridge; what was last seen stays here while it is away. */
  readonly chat: readonly ChatMessage[];
  connect(url: string, token: string): void;
  disconnect(): void;
  /**
   * Sends what the player typed or said. While the connection is being made it waits here. False
   * when there is nothing to send, or the link is off or refused.
   */
  sendRequest(text: string, context?: RequestContext): boolean;
  /** The bridge writes down speech. False unless connected. */
  readonly canListen: boolean;
  /** The bridge passes a request's picture on to the agent. False unless connected. */
  readonly canSendPictures: boolean;
  /** It passes several on with one request; without this only the first goes. */
  readonly canSendSeveralPictures: boolean;
  /** The bridge fetches web/local links for VR reader panels and opens external links. */
  readonly canFetchLinks: boolean;
  /**
   * Whether a rule script of `caller`'s may move the body `target` now; a false answer has the player asked
   * (minimalBridge/moveGate.ts). Without it nothing is held back.
   */
  mayMove?(caller: OpCaller, target: { id: string; name: string }): boolean;
  fetchLink(url: string, allowLocal: boolean): Promise<LinkFetchResult>;
  openLinkExternal(url: string): boolean;
  /** Only a Minimal Bridge's link has it. */
  readonly ideas?: IdeasSource | null;
  /**
   * A new recording for the bridge to write down while it is spoken (audio/listenStream.ts), or null
   * when it cannot. It keeps what it was given until the text is there, also across a lost connection.
   */
  /** `stt`: that speech to text (its `offerId`) instead of the player's own choice; null when there is none. */
  listen(onText?: (text: string) => void, stt?: string): ListenStream | null;
  readonly video: BridgeVideoState;
  /** Shows one more screen the bridge forwards. */
  startVideo(sourceId: string): boolean;
  /** Hides one, or all of them. */
  stopVideo(sourceId?: string): void;
  /** The player's pointer on the picture of a source. False when it is not shown. */
  videoPointer(sourceId: string, input: AgentInput): boolean;
  /** Types on the computer of a source. False when it is not shown. */
  videoKeyboard(sourceId: string, input: KeyboardInput): boolean;
  /**
   * A rule set in the room asks an agent to take a turn. `convo`: the hosted agent's open conversation it is for;
   * `to`: the one agent. False when the link is not up: a wake does not wait.
   */
  sendWake(text: string, wake: { rules: string; convo?: string; to?: string; player?: PlayerSide | undefined }): boolean;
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
  /** The bridge supports per-conversation pause/stop (`acp.cancel` with `key`/`pause`), `acp.restart` with `key`, and `acp.resume`. */
  readonly canControlConvo: boolean;
  /** Stops the hosted agent's turn. */
  cancelAgent(): boolean;
  /**
   * A player slapped a puppet (`key`: its conversation or its agent): stops what a hosted one is generating.
   * A T3 Code thread is left at work.
   */
  interrupt(key: string): void;
  /** Starts the hosted agent again after it has ended. */
  restartAgent(): boolean;
  /** Stops a conversation (cancels its active turn and pauses queued prompts/wakes). Falls back on older bridges. */
  stopConvo(key?: string): boolean;
  /** Resumes a paused, stopped, or errored conversation. Falls back on older bridges. */
  resumeConvo(key?: string, fallbackRestart?: boolean): boolean;
  /** False when no bridge that knows personas is connected. */
  sendPersona(frame: PageMessage): boolean;
  /** The player's answer to the bridge's question about a script. False when no bridge that asks is connected. */
  answerScript(answer: ScriptAnswer): boolean;
  /** Switches to another configured ACP provider. */
  selectProvider(id: string): boolean;
  /** Changes the active session's model or effort/thought level. */
  setAgentConfig(kind: 'model' | 'effort', value: string): boolean;
  answerPermission(id: string, optionId?: string): boolean;
  resolveChange(action: 'keep' | 'undo'): boolean;
  setAutoApprove(wish: AutoApproveWish): boolean;
  /** The player put a puppet away: that of a T3 Code thread settles the thread. Only the Minimal Bridge client has such. */
  putAway?(key: string): void;
  /** The bridge can tell its configuration; false unless `connected`, and with an older bridge. */
  readonly hasSettings: boolean;
  /** Its configuration; null until it has said. */
  readonly bridgeConfig: BridgeConfig | null;
  /** The words of the chosen speech servers, kept by the page; absent with a legacy bridge, which keeps them itself. */
  readonly speechPrefs?: SpeechPrefsAccess | undefined;
  /** Changes one of the offered settings in the bridge's config.toml. */
  setBridgeSetting(key: string, value: string): boolean;
  /** Has the bridge read its config.toml again. */
  reloadBridge(): boolean;
  /** The voices of the player's bridge, and the player's choice among them (voices/voiceLink.ts). */
  readonly voices: VoiceLink;
  dispose(): void;
}

const OPEN = 1;
/** The key of a conversation of the hosted agent. */
const CONVO_KEY = /^c\d{1,9}$/;
const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 30_000;
const MAX_WAITING_REQUESTS = 10;
/** World notices are dropped while this much is unsent; replies and requests never are. */
const MAX_BUFFERED_BYTES = 1024 * 1024;
const LINK_FETCH_TIMEOUT_MS = 15_000;
const LINK_KINDS: readonly string[] = ['markdown', 'html', 'text', 'video', 'image'];

type OpResult = PageOps[keyof PageOps]['result'];

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export function createAgentLink(opts: AgentLinkOptions): AgentLink {
  const { store } = opts;
  const Socket = opts.WebSocket ?? (WebSocket as unknown as new (url: string, protocols?: string[]) => AgentSocket);

  let ws: AgentSocket | null = null;
  let target = '';
  let pairingToken = '';
  let capabilities: readonly string[] = [];
  const voiceFrames = createVoiceFrames((frame) => sendNow(frame));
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
  let bridgeConfig: BridgeConfig | null = null;
  let linkSerial = 0;
  const pendingLinks = new Map<number, { resolve: (result: LinkFetchResult) => void; timer: ReturnType<typeof setTimeout> }>();

  const settleLinks = (error: string): void => {
    for (const entry of pendingLinks.values()) {
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, error });
    }
    pendingLinks.clear();
  };

  const setStatus = (next: AgentLinkState, count = 0, list: AgentInfo[] = []): void => {
    const changed = next !== state || count !== agents;
    const listChanged = JSON.stringify(list) !== JSON.stringify(agentList);
    const personasCame = state !== 'connected' && next === 'connected' && capabilities.includes('personas');
    // A hosted agent is only known through its bridge.
    const gone = next !== 'connected';
    const agentGone = gone && hostedAgent !== null;
    const providersGone = gone && (providers.providers.length > 0 || providers.active !== null);
    const changeGone = gone && agentChange !== null;
    const uiGone = gone && uiShown;
    const sessionsGone = gone && sessions !== null;
    const personasGone = gone && capabilities.includes('personas');
    // All of it before any callback: what one of them reads has to fit together.
    state = next;
    agents = count;
    if (listChanged) agentList = list;
    if (gone) {
      capabilities = [];
      hostedAgent = null;
      providers = { active: null, providers: [] };
      agentChange = null;
      uiShown = false;
      sessions = null;
      bridgeConfig = null;
      settleLinks('Bridge disconnected.');
      voiceFrames.gone();
    }
    if (changed) opts.onStatus(state, agents);
    if (listChanged) opts.onAgents?.(agentList);
    if (providersGone) opts.onProviders?.(providers);
    if (agentGone) opts.onHostedAgent?.(null);
    if (changeGone) opts.onAgentChange?.(null);
    if (sessionsGone) opts.onSessions?.(null);
    if (uiGone) opts.onUi?.({ revision: 0, panel: null, state: {}, errors: [] });
    if (personasCame) opts.onPersonaBridge?.(true);
    if (personasGone) opts.onPersonaBridge?.(false);
    if (gone) {
      video.reset();
      // A question of the bridge's about a script goes with it.
      opts.onScriptPrompt?.(null);
    }
  };

  const send = (msg: PageMessage): void => {
    if (ws?.readyState === OPEN) ws.send(JSON.stringify(msg));
  };
  const reply = (id: number, result: unknown): void => send({ type: 'sys.result', id, ok: true, result });
  const refused = (id: number, error: OpError): void => send({ type: 'sys.result', id, ok: false, error });

  /** For what makes no sense any more once the bridge is back. */
  const sendNow = (msg: PageMessage): boolean => {
    if (state !== 'connected' || ws?.readyState !== OPEN) return false;
    send(msg);
    return true;
  };

  const video = createBridgeVideo({
    send: sendNow,
    onChange: (next) => opts.onVideo?.(next),
    ...(opts.createPeer ? { createPeer: opts.createPeer } : {}),
  });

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
      case 'spawn': {
        if (!isObject(args.spec)) throw new WorldError('invalid', 'spec must be an object');
        opts.requireAssets?.(args.spec);
        const entity = store.spawn(args.spec as EntitySpec);
        return { entity, ...gizmoNote(entity) };
      }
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
      case 'room_caption': {
        const text = typeof args.text === 'string' ? args.text.trim() : '';
        if (!text || text.length > MAX_SAY_CHARS) {
          throw new WorldError('invalid', `text must be 1 to ${MAX_SAY_CHARS} characters`);
        }
        const who = readAgentRef(args.agent) ?? undefined;
        if (typeof args.convo === 'string' && CONVO_KEY.test(args.convo)) opts.onSay(text, who, { convo: args.convo, reply: false });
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
    let result: unknown;
    let error: OpError | null = null;
    try {
      result = await run;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      error = { code: err instanceof WorldError ? err.code : 'internal', message };
    }
    // Ids belong to a connection: another one may use the same number for something else.
    if (ws !== from) return;
    if (error) refused(id, error);
    else reply(id, result);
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
    // A connection made meanwhile numbers its own calls.
    const asked = ws;
    screenshot(args).then(
      (result) => {
        if (ws === asked) reply(id, result);
      },
      (err: unknown) => {
        const code = err instanceof WorldError ? err.code : 'internal';
        if (ws === asked) refused(id, { code, message: err instanceof Error ? err.message : String(err) });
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
    const refusal = (err: unknown): OpError => {
      const known = err instanceof WorldError || (err as { code?: unknown } | null)?.code === 'unknown_op';
      return {
        code: known ? (err as unknown as OpError).code : 'internal',
        message: err instanceof Error ? err.message : String(err),
      };
    };
    inOp = true;
    let result: ReturnType<typeof runOp>;
    try {
      result = runOp(op, args);
    } catch (err) {
      return refused(id, refusal(err));
    } finally {
      inOp = false;
    }
    if (result instanceof Promise) {
      // Changes made after this are not counted as the agent's own.
      // Ids belong to a connection: another one may use the same number for something else.
      const from = ws;
      result.then(
        (late) => {
          if (ws === from) reply(id, late);
        },
        (err) => {
          if (ws === from) refused(id, refusal(err));
        },
      );
      return;
    }
    reply(id, result);
  };

  /** What the page does with each frame of the bridge, by its `type`. `video.*` are bridgeVideo.ts's. */
  const frames: Partial<Record<BridgeMessage['type'], (msg: Record<string, unknown>) => void>> = {
    'sys.welcome': (msg) => {
      capabilities = Array.isArray(msg.capabilities) ? msg.capabilities.filter((c): c is string => typeof c === 'string') : [];
      if (capabilities.includes('settings')) send({ type: 'sys.settings_get' });
      voiceFrames.welcome(capabilities);
    },
    ...voiceFrames.frames,
    'script.prompt': (msg) => {
      // Only a bridge that said it asks is listened to, as only such a one is answered.
      if (capabilities.includes('script_approval')) opts.onScriptPrompt?.(msg.prompt ?? null);
    },
    'sys.settings': (msg) => {
      bridgeConfig = readBridgeConfig(msg);
    },
    'link.result': (msg) => {
      if (typeof msg.id !== 'number') return;
      const pending = pendingLinks.get(msg.id);
      if (!pending) return;
      pendingLinks.delete(msg.id);
      clearTimeout(pending.timer);
      const kind = typeof msg.kind === 'string' && LINK_KINDS.includes(msg.kind) ? (msg.kind as LinkContentKind) : undefined;
      pending.resolve({
        ok: msg.ok === true,
        ...(kind ? { kind } : {}),
        ...(typeof msg.title === 'string' ? { title: cleanText(msg.title, 120) } : {}),
        ...(typeof msg.final_url === 'string' ? { final_url: msg.final_url.slice(0, 4096) } : {}),
        ...(typeof msg.body === 'string' ? { body: msg.body } : {}),
        ...(msg.truncated === true ? { truncated: true } : {}),
        ...(typeof msg.error === 'string' ? { error: cleanText(msg.error, 300) } : {}),
      });
    },
    'sys.error': (msg) => console.warn(`[vr-lobby] the bridge could not use a message: ${cleanText(msg.message, 300)}`),
    'sys.op': (msg) => {
      if (typeof msg.id === 'number') answer(msg.id, msg.op, isObject(msg.args) ? msg.args : {});
    },
    'acp.agents': (msg) => {
      if (typeof msg.count !== 'number') return;
      retryMs = RETRY_MIN_MS;
      setStatus('connected', msg.count, readAgents(msg.agents));
      const requests = waiting;
      waiting = [];
      for (const request of requests) send({ type: 'acp.request', request });
    },
    'acp.chat_history': (msg) => {
      chat = readChatHistory(msg.messages);
      opts.onChat?.(chat);
    },
    'acp.convo_message': (msg) => {
      const message = readChatMessage(msg.message);
      if (!message) return;
      chat = mergeChat(chat, message);
      opts.onChat?.(chat);
    },
    'acp.convo_reply': (msg) => {
      // The answer itself is a line of the conversation; this only says that it is there.
      const who = readAgentRef(msg.agent) ?? undefined;
      const text = cleanText(msg.text, MAX_SAY_CHARS, true);
      if (typeof msg.convo === 'string' && CONVO_KEY.test(msg.convo) && text) opts.onSay(text, who, { convo: msg.convo, reply: true });
    },
    'acp.providers': (msg) => {
      providers = readProviders(msg);
      opts.onProviders?.(providers);
    },
    'acp.agent': (msg) => {
      hostedAgent = readAgent(msg.agent);
      opts.onHostedAgent?.(hostedAgent);
    },
    'acp.sessions': (msg) => {
      sessions = readSessions(msg);
      opts.onSessions?.(sessions);
    },
    'acp.reply': (msg) => {
      if (typeof msg.turn !== 'number' || !Number.isFinite(msg.turn)) return;
      opts.onAgentReply?.({
        turn: msg.turn,
        text: cleanText(msg.text, MAX_REPLY_CHARS, true),
        done: msg.done === true,
        ...(msg.thought === true ? { thought: true as const } : {}),
        ...(typeof msg.stop === 'string' ? { stop: cleanText(msg.stop, 40) } : {}),
      });
    },
    'acp.trace': (msg) => {
      if (typeof msg.convo === 'string' && CONVO_KEY.test(msg.convo)) opts.onTrace?.(msg.convo, readTrace(msg.entries), msg.reset === true);
    },
    'ui.change': (msg) => {
      agentChange = readChange(msg.change);
      opts.onAgentChange?.(agentChange);
    },
    'ui.panel': (msg) => {
      if (typeof msg.revision !== 'number' || !Number.isFinite(msg.revision)) return;
      uiShown = true;
      const { revision, panel, state: values, errors } = msg;
      // Whether there is a `panel` at all says what kind of frame it is.
      opts.onUi?.({ revision, ...('panel' in msg ? { panel, errors } : {}), state: values });
    },
  };

  const receive = (data: unknown): void => {
    if (typeof data !== 'string') return;
    let msg: unknown;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    if (!isObject(msg) || typeof msg.type !== 'string') return;
    if (msg.type.startsWith('video.')) video.frame(msg);
    else if (msg.type.startsWith('persona.')) opts.onPersona?.(msg as unknown as BridgeMessage);
    // Its own keys only: a `type` such as `constructor` names no frame.
    else if (Object.hasOwn(frames, msg.type)) frames[msg.type as BridgeMessage['type']]!(msg);
  };

  /** Ends the current socket and any retry, without reporting. */
  const drop = (): void => {
    if (retryTimer !== null) clearTimeout(retryTimer);
    retryTimer = null;
    const old = ws;
    ws = null;
    if (!old) return;
    old.onopen = null;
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
      socket = new Socket(target, pairingToken ? ['token', pairingToken] : []);
    } catch {
      stop('unreachable'); // not an address a socket can be opened to; retrying would not help
      return;
    }
    ws = socket;
    socket.onopen = () => {
      if (ws !== socket) return;
      send({
        type: 'sys.hello',
        protocol_version: BRIDGE_PROTOCOL_VERSION,
        client_kind: 'web',
        capabilities: [
          'streaming_stt',
          ...(opts.createPeer || typeof RTCPeerConnection === 'function' ? ['video_webrtc'] : []),
          ...(opts.onPersona ? ['personas'] : []),
          ...(opts.onScriptPrompt ? ['script_approval'] : []),
          VOICE_CAPABILITY,
        ],
      });
    };
    socket.onmessage = (ev) => {
      if (ws === socket) receive(ev.data);
    };
    socket.onclose = (ev) => {
      if (ws !== socket) return;
      ws = null;
      if (ev.code === CLOSE_BAD_TOKEN) return stop('unauthorized');
      // Another tab, or a newer build of this page, has the bridge now.
      if (ev.code === CLOSE_REPLACED) return stop('off');
      // A bridge that speaks another protocol goes on doing so.
      if (ev.code === CLOSE_PROTOCOL) return stop('unreachable');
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
    const source = inOp ? 'agent' : changeSide(change, store.localPeerId) === 'friend' ? 'friend' : 'local';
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
    if (msg) send({ type: 'world.notice', change: msg });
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
    openSession: (id) =>
      sendNow({ type: 'acp.session_open', ...(id === null ? {} : id.startsWith(PERSONA_CHOICE) ? { key: id.slice(PERSONA_CHOICE.length) } : { session: id }) }),
    frontConvo: (key) => sendNow({ type: 'acp.session_open', key }),
    archiveSession: (id, archived) => sendNow({ type: 'acp.session_archive', session: id, archived }),
    desktopConvo: (key) => sendNow({ type: 'acp.session_desktop', key }),

    get canSendPictures() {
      return state === 'connected' && capabilities.includes('request_picture');
    },
    get canSendSeveralPictures() {
      return state === 'connected' && capabilities.includes('request_pictures');
    },
    get canFetchLinks() {
      return state === 'connected' && capabilities.includes('links');
    },
    fetchLink(url, allowLocal) {
      if (state !== 'connected' || !capabilities.includes('links') || ws?.readyState !== OPEN) {
        return Promise.resolve({ ok: false, error: 'Bridge does not support reading links.' });
      }
      const id = ++linkSerial;
      return new Promise<LinkFetchResult>((resolve) => {
        const timer = setTimeout(() => {
          pendingLinks.delete(id);
          resolve({ ok: false, error: 'Timed out waiting for the bridge to load this link.' });
        }, LINK_FETCH_TIMEOUT_MS);
        pendingLinks.set(id, { resolve, timer });
        send({ type: 'link.fetch', id, url, allow_local: allowLocal });
      });
    },
    openLinkExternal: (url) => capabilities.includes('links') && sendNow({ type: 'link.open', url }),
    get canListen() {
      return state === 'connected' && capabilities.includes('streaming_stt');
    },
    listen(onText, stt) {
      // A legacy bridge writes down with what it is set up with, and lends none.
      if (stt !== undefined) return null;
      if (state !== 'connected' || !capabilities.includes('streaming_stt')) return null;
      const url = new URL(target);
      url.pathname = BRIDGE_LISTEN_PATH;
      return new ListenStream({
        url: url.toString(),
        token: pairingToken,
        ...(onText ? { onText } : {}),
        ...(opts.listenSocket ? { connect: opts.listenSocket } : {}),
      });
    },
    get video() {
      return video.state;
    },
    startVideo: (sourceId) => state === 'connected' && video.start(sourceId),
    stopVideo: (sourceId) => video.stop(sourceId),
    videoPointer: (sourceId, input) => video.state.wanted.includes(sourceId) && sendNow({ type: 'video.pointer', source_id: sourceId, ...input }),
    // The legacy bridge presses no single keys.
    videoKeyboard: (sourceId, input) => input.action !== 'key' && video.state.wanted.includes(sourceId) && sendNow({ type: 'video.keyboard', source_id: sourceId, ...input }),

    connect(url, token) {
      if (disposed) return;
      drop();
      wanted = true;
      retryMs = RETRY_MIN_MS;
      // Sent as a subprotocol of the handshake, never in the address.
      pairingToken = token.trim();
      try {
        const u = new URL(url.trim() || DEFAULT_BRIDGE_URL);
        u.search = '';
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
      const request: PlayerRequest & { to?: string } = { text: trimmed, peer_id: peerOfSide(context.player ?? actingPlayer(), store.localPeerId), at_ms: Date.now(), source: context.source ?? 'typed' };
      if (context.to !== undefined) request.to = context.to;
      if (context.pointing_at !== undefined) request.pointing_at = context.pointing_at;
      if (context.head) request.head = context.head;
      const [picture, ...more] = context.pictures ?? [];
      if (picture && capabilities.includes('request_picture')) {
        request.picture = picture;
        if (more.length && capabilities.includes('request_pictures')) request.more_pictures = more;
      }
      if (state === 'connected' && ws?.readyState === OPEN) {
        send({ type: 'acp.request', request });
      } else {
        if (waiting.length >= MAX_WAITING_REQUESTS) return false;
        waiting.push(request);
      }
      return true;
    },

    sendWake(text, { rules, convo, to, player = 'mine' }) {
      const trimmed = text.trim().slice(0, MAX_REQUEST_CHARS);
      if (!trimmed || state !== 'connected' || ws?.readyState !== OPEN) return false;
      send({
        type: 'acp.wake',
        wake: { text: trimmed, rules, peer_id: peerOfSide(player, store.localPeerId), at_ms: Date.now(), ...(convo !== undefined ? { convo } : {}), ...(to !== undefined ? { to } : {}) },
      });
      return true;
    },

    sendUiInput: ({ revision, widget, node, value }) =>
      sendNow({ type: 'ui.input', revision, widget, node, ...(value !== undefined ? { value } : {}) }),
    get canControlConvo() {
      return state === 'connected' && capabilities.includes('convo_control');
    },
    cancelAgent: () => sendNow({ type: 'acp.cancel' }),
    // This bridge's other agents are programs of their own, which it cannot stop.
    interrupt(key) {
      if (key === HOSTED_AGENT_ID) sendNow({ type: 'acp.cancel' });
      else if (capabilities.includes('convo_control') && sessions?.open.some((o) => o.key === key)) sendNow({ type: 'acp.cancel', key });
    },
    restartAgent: () => sendNow({ type: 'acp.restart' }),
    stopConvo(key) {
      if (state !== 'connected' || ws?.readyState !== OPEN) return false;
      const convo = key !== undefined && CONVO_KEY.test(key) ? key : undefined;
      if (capabilities.includes('convo_control')) {
        return sendNow({ type: 'acp.cancel', ...(convo ? { key: convo } : {}), pause: true });
      }
      if (convo && convo !== sessions?.front) sendNow({ type: 'acp.session_open', key: convo });
      return sendNow({ type: 'acp.cancel' });
    },
    resumeConvo(key, fallbackRestart = false) {
      if (state !== 'connected' || ws?.readyState !== OPEN) return false;
      const convo = key !== undefined && CONVO_KEY.test(key) ? key : undefined;
      if (capabilities.includes('convo_control')) {
        return sendNow({ type: 'acp.resume', ...(convo ? { key: convo } : {}) });
      }
      if (convo && convo !== sessions?.front) sendNow({ type: 'acp.session_open', key: convo });
      if (fallbackRestart) return sendNow({ type: 'acp.restart' });
      return sendNow({
        type: 'acp.request',
        request: { text: 'Continue where you left off.', peer_id: store.localPeerId, at_ms: Date.now(), source: 'typed' },
      });
    },
    sendPersona: (frame) => capabilities.includes('personas') && sendNow(frame),
    answerScript: (answer) => capabilities.includes('script_approval') && sendNow({ type: 'script.answer', answer }),
    selectProvider: (id) => sendNow({ type: 'acp.provider_select', id }),
    setAgentConfig: (kind, value) => sendNow({ type: 'acp.config', kind, value }),
    answerPermission: (id, optionId) =>
      sendNow({ type: 'acp.permission_answer', id, ...(optionId !== undefined ? { option_id: optionId } : {}) }),
    resolveChange: (action) => sendNow({ type: 'ui.change_action', action }),
    setAutoApprove: ({ on, id, permissionId }) =>
      sendNow({ type: 'acp.auto_approve', on, ...(id !== undefined ? { id } : {}), ...(permissionId !== undefined ? { permission_id: permissionId } : {}) }),

    get hasSettings() {
      return state === 'connected' && capabilities.includes('settings');
    },
    get bridgeConfig() {
      return bridgeConfig;
    },
    // Only a bridge that says `settings` sends the configuration these are pressed from.
    setBridgeSetting: (key, value) => bridgeConfig !== null && sendNow({ type: 'sys.settings_set', key, value }),
    reloadBridge: () => bridgeConfig !== null && sendNow({ type: 'sys.reload' }),
    voices: voiceFrames.link,

    dispose() {
      disposed = true;
      settleLinks('Bridge disconnected.');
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
 * Splits `ws://127.0.0.1:47810/v2/page?token=…`. Only an address on this computer is accepted: the text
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
  if (!token || (url.protocol !== 'ws:' && url.protocol !== 'wss:') || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return null;
  // Accept legacy /v2/page and Minimal Bridge /minimal/v1 sockets only.
  if (url.pathname !== BRIDGE_PAGE_PATH && url.pathname !== MINIMAL_PAGE_PATH) return null;
  return { url: `${url.protocol}//${url.host}${url.pathname}`, token };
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

/** False for a pairing whose URL path is not the legacy v2 or Minimal Bridge socket. */
export function isCurrentPairing({ url }: AgentPairing): boolean {
  try {
    const { pathname } = new URL(url);
    return pathname === BRIDGE_PAGE_PATH || pathname === MINIMAL_PAGE_PATH;
  } catch {
    return false;
  }
}

export function loadAgentPairing(storage: PairingStorage): AgentPairing | null {
  try {
    const saved: unknown = JSON.parse(storage.getItem(AGENT_PAIRING_KEY) ?? 'null');
    if (!isObject(saved) || typeof saved.url !== 'string' || typeof saved.token !== 'string' || !saved.token) return null;
    const pairing = { url: saved.url, token: saved.token };
    return isCurrentPairing(pairing) ? pairing : null;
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
