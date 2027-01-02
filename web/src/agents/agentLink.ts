import type { ListenStream } from '../audio/listenStream.ts';
import type { AgentSettings } from '../settings/agentAccess.ts';
import type { TracePiece } from './agentTrace.ts';
import type { BridgeConfig } from './bridgeSettings.ts';
import type { VoiceLink } from './voices/voiceLink.ts';
import type { VoiceTemplateAccess } from './voices/templateLink.ts';
import type { QuatTuple, Vec3Tuple } from '../protocol/packets';
import type { BridgeVideoState } from '../screen/bridgeVideo.ts';
import type { BridgeMessage, LinkContentKind, PageMessage, Picture } from './linkFrames.ts';
import type { AssetInfo, AssetListing } from '../world/assets/worldAssets';
import type { CaptureView } from '../scene/captureTypes';
import type { PanelDoc, PanelState } from '../agentUi/panelSchema.ts';
import type { Change, HostedAgent, ProvidersState } from '../agentUi/types';
import type { PermissionWish } from '../agentUi/hostedView';
import type { AgentSessions, AgentInfo, AgentRef, ChatMessage } from './agentChat';
import type { PhysicsConfig, WorldEntity, WorldEvent, WorldStore } from '../world/types';
import type { FriendBehaviors } from './friendBehaviorTypes.ts';
import type { GamesFolder } from '../world/gamesFolderTypes.ts';
import type { SavedGameInfo } from '../world/rules/savedGames';
import type { PageStallInfo, RuleSetInfo, RulesHost } from '../world/rules/types';
import type { OpCaller } from './body/agentBodies.ts';
import type { PlayerSide } from '../ui/guest.ts';
import type { AgentInput } from '../screen/desktopAgent.ts';
import type { KeyboardInput } from '../screen/forwardedScreens.ts';
import { isObject } from '../shared/json.ts';

/**
 * What the page's link to the player's bridge is: the local program through which the player's own AI
 * agent acts in the room. The link carries out the agent's ops on the `WorldStore`, passes on what the
 * player says and what happens in the world, and opens what else the bridge offers: speech and video.
 * The client behind it is src/agents/host/, loaded by bridgeLink.ts.
 *
 * Nothing contacts localhost until `connect` is called: from an HTTPS page that makes Chrome ask
 * for local network access, which only a player who turned the agent on should see.
 */

/** The bridge's socket for the page (protocol/minimal-bridge-v1.md). */
const BRIDGE_PAGE_PATH = '/minimal/v1';
/** Where a bridge listens unless told otherwise; a pasted token alone means this one. */
export const DEFAULT_BRIDGE_URL = `ws://127.0.0.1:47815${BRIDGE_PAGE_PATH}`;
export const MAX_REQUEST_CHARS = 100_000;
export const MAX_SAY_CHARS = 500;
/** Least time between two pictures of the room. */
export const SCREENSHOT_INTERVAL_MS = 330;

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
  // Rooms (world/rooms/rooms.ts, passed via `asyncOps`; docs/ROOMS.md).
  room_list: { args: Record<string, never>; result: { current: string; rooms: Array<{ id: string; name: string; things: number; here: boolean }> } };
  room_go: { args: { room: string }; result: { room: { id: string; name: string; things: number; here: boolean } } };
  // Shared files (fileShare/agentOps.ts).
  file_offer: { args: { name: string; blob: Blob; about?: string; agent: string }; result: object };
  file_offers: { args: { take_back?: string }; result: object };
  // Assets: carried out by `asyncOps`, which main.ts fills from assets/assetOps.ts.
  asset_put: { args: { mime?: string; data_b64: string }; result: AssetInfo };
  asset_list: { args: Record<string, never>; result: AssetListing };
  play_sound: { args: { id: string; stop?: boolean }; result: Record<string, never> };
  /** The sound of what an agent just said, made by the bridge: played from its body's head (agents/voices/agentVoice.ts). */
  speak: { args: { audio_b64: string; mime: string; agent?: AgentRef; convo?: string }; result: { seconds: number; from: 'body' | 'nowhere'; waiting: number } | { muted: true; seconds?: number } };
  /** `view` defaults to `player`, `width` (256 to 1024, 4:3) to 768. */
  screenshot: { args: { view?: CaptureView; width?: number }; result: Screenshot };
  /** The caller's own voice (agents/voices/roomVoices.ts). Without `volume` it only asks. */
  puppet_volume: { args: { volume?: number; agent?: AgentRef; convo?: string }; result: { volume: number } };
  // Puppets (world/puppets/puppetOps.ts `ops`, passed via `asyncOps`; docs/EMBODIED-AGENTS.md).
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
  rules_list: { args: Record<string, never>; result: { sets: RuleSetInfo[]; friend: string[]; saved?: SavedGameInfo[]; page_stalls?: PageStallInfo[] } };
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

/** The agent's panel and its state. Without `panel` the state alone changed; null: there is none. */
export interface UiFrame {
  revision: number;
  panel?: PanelDoc | null;
  state: PanelState;
  /** With `panel`: what is wrong with the files it is made of. */
  errors?: readonly string[];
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

export interface PageBoot {
  /** Unique token for one mount of the page (reload or live update), stable across `rebuildWorld` and reconnects. */
  id: string;
  kind: 'reload' | 'live_update';
  build?: string;
}

export interface AgentLinkOptions {
  /** Current page mount identity, used to fire `page_refresh` hooks once per reload or live update. */
  pageBoot?: PageBoot;
  /** The page's config map, which the client of the bridge offers to agents. */
  settings?: AgentSettings;
  store: WorldStore;
  /** Head and hand poses of both players, for the agent's `world_get`. */
  getPlayers: () => unknown;
  /** Names of the physics engines this page can run. */
  listEngines: () => string[];
  /** An agent has something to tell the player (≤ MAX_SAY_CHARS). Show it as text, never as HTML. */
  /** `about`: of the hosted agent, the open conversation it is said in, and whether it is the answer of a turn. */
  onSay: (text: string, agent?: AgentRef, about?: { convo: string; reply: boolean }) => void;
  /**
   * What an agent said is taken to be spoken, so that its puppet is speaking from now on (world/puppets/puppetSpeech.ts).
   * The function it gives back is called once all of it was given to the page as sound, was dropped or failed;
   * with `voiced` false where nothing speaks here.
   */
  onSaying?: (text: string, about: { agent?: AgentRef; convo?: string }) => (voiced: boolean) => void;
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
  /** Rule sets; without it the page does not know their ops. */
  rules?: Pick<RulesHost, 'load' | 'unload' | 'list' | 'friendSets'> & Partial<Pick<RulesHost, 'pageStalls'>> & {
    /** Saved games (world/rules/savedGames.ts); without these the page keeps none. */
    forget?: (name: string) => boolean;
    saved?: () => Promise<SavedGameInfo[]>;
    /** What of the games folder was left out, and why. */
    problems?: () => readonly string[];
  };
  /** Behaviors saved on the friend's computer. Only a Minimal Bridge's link asks for them. */
  friendBehaviors?: FriendBehaviors;
  /** The games that are files on this player's computer: the link gives it the bridge's files. */
  gamesFolder?: GamesFolder;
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
  /** For tests. */
  WebSocket?: new (url: string, protocols?: string[]) => AgentSocket;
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
  /** There are no agents to talk to by themselves, only personas' instances and guests (agents/talk/talkList.ts). */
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
   * (agents/host/moveGate.ts). Without it nothing is held back.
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
  /** Switches to another configured ACP provider. */
  selectProvider(id: string): boolean;
  /** Changes the active session's model or effort/thought level. */
  setAgentConfig(kind: 'model' | 'effort', value: string): boolean;
  answerPermission(id: string, optionId?: string): boolean;
  resolveChange(action: 'keep' | 'undo'): boolean;
  setPermissionMode(wish: PermissionWish): boolean;
  /** The player put a puppet away: that of a T3 Code thread settles the thread. Only the Minimal Bridge client has such. */
  putAway?(key: string): void;
  /** The bridge can tell its configuration; false unless `connected`, and with an older bridge. */
  readonly hasSettings: boolean;
  /** Its configuration; null until it has said. */
  readonly bridgeConfig: BridgeConfig | null;
  /** The words of the chosen speech servers, kept by the page. */
  readonly speechPrefs?: SpeechPrefsAccess | undefined;
  /**
   * Changes one of the offered settings, which are this player's own and kept by the page. It holds at once: what
   * runs follows by itself, and nothing has to be read again or started again by the player.
   */
  setBridgeSetting(key: string, value: string): boolean;
  /**
   * What the page is doing by itself, or waits for, so that a changed setting holds: a line for the menu, ''
   * when there is nothing. Asked whenever the menu is looked over.
   */
  readonly settingNote: string;
  /** The voices of the player's bridge, and the player's choice among them (voices/voiceLink.ts). */
  readonly voices: VoiceLink;
  /** Writable voice-cloning servers behind the player's bridge, for recording custom templates. */
  readonly voiceTemplates?: VoiceTemplateAccess | undefined;
  dispose(): void;
}

// --- Pairing: the bridge's address and token, from the link it prints.

export interface AgentPairing {
  url: string;
  token: string;
}

export const AGENT_PAIRING_KEY = 'vr-lobby.agent';

type PairingStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/**
 * Splits `ws://127.0.0.1:47815/minimal/v1?token=…`. Only an address on this computer is accepted: the text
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
  if (url.pathname !== BRIDGE_PAGE_PATH) return null;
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

/** False for a pairing kept from a bridge that this page no longer speaks to. */
export function isCurrentPairing({ url }: AgentPairing): boolean {
  try {
    const { pathname } = new URL(url);
    return pathname === BRIDGE_PAGE_PATH;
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
