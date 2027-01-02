/**
 * What the parts of the Minimal Bridge client share (docs/MINIMAL-BRIDGE-PLAN.md). The
 * bridge only forwards, so everything else happens in the page, behind these interfaces. The
 * adapter puts them together into the `AgentLink` that the rest of the page already knows.
 *
 * Everything in src/minimalBridge/ is loaded with a dynamic `import()`: nothing outside it may import
 * a value from it statically. The wire types are wire.ts, generated from the bridge's.
 */
import type { PermissionChoice } from '../agentUi/permissionModes.ts';
import type { ListenStream } from '../audio/listenStream.ts';
import type { PanelState } from '../agentUi/panelSchema.ts';
import type { AgentRef, ChatMessage } from '../agents/agentChat.ts';
import type { AgentLink, AgentLinkOptions, AgentLinkState, PageOps } from '../agents/agentLink.ts';
import type { BridgeVideo, BridgeVideoState } from '../screen/bridgeVideo.ts';
import type { AgentInput } from '../screen/desktopAgent.ts';
import type { KeyboardInput } from '../screen/forwardedScreens.ts';
import type { BridgeFrame, Manifest, PageFrame } from './wire.ts';

export const MINIMAL_DB_NAME = 'vr-lobby.minimal-bridge.v1';

// --- Transport, federation and storage.

/** The frames with a `req_id`, and what answers each. A refusal is an `error` frame, and rejects. */
export interface MinimalReplies {
  'exec.spawn': 'exec.spawned';
  'exec.attach': 'exec.attached';
  'exec.list': 'exec.listed';
  'exec.run': 'exec.result';
  'http.request': 'http.response';
  'stream.open': 'stream.opened';
  'web.fetch': 'web.fetched';
  'url.open': 'url.opened';
  'fs.read': 'fs.read_result';
  'fs.list': 'fs.listed';
}

export type RequestType = keyof MinimalReplies;
export type PageFrameOf<T extends PageFrame['type']> = Extract<PageFrame, { type: T }>;
export type BridgeFrameOf<T extends BridgeFrame['type']> = Extract<BridgeFrame, { type: T }>;
/** The transport numbers the requests itself. */
export type RequestBody<T extends RequestType> = Omit<PageFrameOf<T>, 'req_id'>;

/** The binary socket of a `stream.open`. */
export interface MinimalStream {
  readonly id: string;
  send(data: string | ArrayBufferView<ArrayBuffer>): void;
  close(): void;
  onmessage: ((data: string | ArrayBuffer) => void) | null;
  onclose: ((code: number) => void) | null;
}

/** One connection to one minimal bridge, made again when it drops. */
export interface MinimalTransport {
  readonly state: AgentLinkState;
  /** Of the last `welcome`; null unless `connected`. */
  readonly manifest: Manifest | null;
  /** The protocol version of the connection: the lower of the two ends'. 0 unless `connected`. */
  readonly version?: number;
  connect(url: string, token: string): void;
  disconnect(): void;
  /** For a frame without an answer of its own. False unless connected. */
  send(frame: Exclude<PageFrame, { type: 'hello' | RequestType }>): boolean;
  request<T extends RequestType>(frame: RequestBody<T>): Promise<BridgeFrameOf<MinimalReplies[T]>>;
  openStream(open: Omit<RequestBody<'stream.open'>, 'type'>): Promise<MinimalStream>;
  /** Every frame received. Gives what takes the listener away again. */
  onFrame(listener: (frame: BridgeFrame) => void): () => void;
  onState(listener: (state: AgentLinkState) => void): () => void;
  dispose(): void;
}

/** A further minimal bridge: dialled directly over `wss:`, or through a `ws` endpoint of the first. */
export type RemoteBridge =
  | { id: string; kind: 'direct'; url: string; token: string }
  | { id: string; kind: 'tunneled'; endpoint_id: string; token: string };

export interface FederationManager {
  readonly primary: MinimalTransport;
  readonly remotes: readonly RemoteBridge[];
  add(remote: RemoteBridge): void;
  remove(id: string): void;
  /** `''` is the primary one. Null for an id that is not there. */
  transport(id: string): MinimalTransport | null;
  /** The primary one and the remotes, with their ids, whenever the list or a state changes. */
  onChange(listener: (all: ReadonlyArray<{ id: string; transport: MinimalTransport }>) => void): () => void;
  dispose(): void;
}

export interface StoredPanel {
  /** `null` where the agent has no panel. */
  panel: unknown;
  state: PanelState;
  /** As it was before the change that waits for keep or undo. */
  before?: { panel: unknown; state: PanelState };
}

export interface StoredBehavior {
  name: string;
  script: string;
  description?: string;
  updated_ms: number;
}

/**
 * A folder of the games folder as it was last read: the texts of `game.json` and of its scripts, by path, and its
 * models, pictures and sounds in base64.
 */
export interface StoredGameFolder {
  folder: string;
  files: Record<string, { text: string; stamp?: string }>;
}

/** What one instance of a persona keeps of its own, filed under the key of its conversation. */
export interface StoredMemory {
  convo: string;
  /** What the instance was called when it last wrote. */
  name: string;
  notes: Array<{ name: string; about: string; text: string; updated_ms: number }>;
  /** What was said to and by the one it was refreshed from, where that was brought along. */
  history?: Array<{ from: 'player' | 'agent'; text: string }>;
}

/** A conversation between two personas (agents/host/personaTalk.ts), keyed by its id in the `talks` store. */
export interface StoredTalk {
  id: string;
  /** The names of the two, as they are called on this page. */
  between: [string, string];
  /** The keys of those of the two that ran on this page. */
  convos: string[];
  started_ms: number;
  lines: Array<{ from: string; text: string; at_ms: number }>;
  ended?: true;
}

/** An event that can trigger a persistent wake hook. */
export type WakeEvent = 'page_refresh';

/** A scheduled wake-up or event hook for one hosted conversation, keyed by `${convo}:${name}` in the `wakes` store. */
export interface StoredWake {
  id: string;
  convo: string;
  name: string;
  reason: string;
  text: string;
  due_ms?: number;
  every_s?: number;
  on?: WakeEvent;
  repeat?: boolean;
  /** Page boot id where this event hook was registered or last fired. */
  boot?: string;
  /** Build id where this event hook was registered or last fired. */
  build?: string;
  created_ms: number;
}

export interface StoredPicture {
  id: string;
  mime: string;
  data: Blob;
  at_ms: number;
}

export interface StoredApproval {
  /** The friend's ECDSA public key. */
  peer_key: string;
  persona_id: string;
  /** Of what was approved: a changed persona is asked about again. */
  digest: string;
  at_ms: number;
  /**
   * The permission mode the owner allowed this persona for this person, by the agent's id of it; without
   * one it asks. Only the owner's own computer keeps it.
   */
  mode?: string;
  /** From before a mode was chosen: on counts as the agent's `auto` mode, where it has one. */
  auto_approve?: boolean;
}

export interface StoredSession {
  /** The ACP session's. */
  id: string;
  /** The executable or endpoint of the manifest that has it. */
  source: string;
  title?: string;
  archived: boolean;
  updated_ms: number;
  /** Of the process that last ran it, to `exec.attach` after a reload. */
  handle_id?: string;
}

/** The object stores of [`MINIMAL_DB_NAME`] and what each holds. */
export interface MinimalStores {
  chat: ChatMessage;
  panels: StoredPanel;
  behaviors: StoredBehavior;
  games: StoredGameFolder;
  memories: StoredMemory;
  wakes: StoredWake;
  talks: StoredTalk;
  pictures: StoredPicture;
  approvals: StoredApproval;
  sessions: StoredSession;
  prefs: MinimalBridgePrefs;
}

export interface MinimalStorage {
  get<K extends keyof MinimalStores>(store: K, key: string): Promise<MinimalStores[K] | undefined>;
  put<K extends keyof MinimalStores>(store: K, key: string, value: MinimalStores[K]): Promise<void>;
  delete(store: keyof MinimalStores, key: string): Promise<void>;
  /** In the order of the keys. */
  list<K extends keyof MinimalStores>(store: K): Promise<Array<MinimalStores[K]>>;
  close(): void;
}

// --- The preferences the browser keeps: the bridge's config.toml has none of them.

export interface VideoStreamPrefs {
  width: number;
  height: number;
  fps: number;
  bitrate_kbps: number;
  app: string;
}

export interface SpeechToTextPrefs {
  protocol: 'deepgram' | 'openai-realtime' | 'openai-batch' | 'wyoming' | 'oneshot-file';
  /** The endpoint or executable of the manifest. */
  source: string;
  model?: string;
  language?: string;
}

export interface TextToSpeechPrefs {
  protocol: 'openai-http' | 'wyoming' | 'oneshot-file';
  source: string;
  model?: string;
  voice?: string;
}

/** A T3 Code thread, as `agent_set_name` names it. */
export interface GuestThread {
  thread_id: string;
  /** Of a thread on a linked environment. */
  environment_id?: string;
}

/** A guest as it is kept across a reload of the page. */
export interface StoredGuest extends GuestThread {
  name: string;
  /** The key of the MCP session it was last heard from, so that the same one is the same puppet. */
  session: string;
}

/**
 * An agent that connected by itself and gave itself a name, kept across a reload of the page: its MCP session goes
 * on in the bridge, and is the same agent with the same puppet when it is next heard from.
 */
export interface StoredAgentName {
  name: string;
  /** The key of its MCP session. */
  session: string;
}

/** A T3 Code thread a conversation asked to be told about (t3/watcher.ts). */
export interface StoredThreadWatch {
  convo: string;
  thread_id: string;
  /** Of a thread on a linked environment. */
  environment_id?: string;
  title: string;
  /** The marker of what the conversation last heard or saw. */
  seen: string;
  changed_ms: number;
}

export interface MinimalBridgePrefs {
  version: 1;
  thread_watches?: StoredThreadWatch[];
  /** The puppets of T3 Code threads that are not settled (mcp/guests.ts). */
  thread_guests?: StoredGuest[];
  /** The names of the agents that connected by themselves, by their sessions (mcp/sessions.ts). */
  agent_names?: StoredAgentName[];
  /** By video source. */
  video: Record<string, VideoStreamPrefs>;
  /**
   * True asks for the sound of forwarded screens, for the friend. Off unless chosen: a PC's capture has all
   * it plays, the lobby's voices included (audio/pcSound.ts).
   */
  screen_sound?: boolean;
  /**
   * With `screen_sound`: the screens are another computer's, so their sound is played here too. Without it they
   * are taken for this PC's, which plays it itself.
   */
  screen_sound_here?: boolean;
  stt?: SpeechToTextPrefs;
  tts?: TextToSpeechPrefs;
  /** Additional TTS sources offered to personas beyond `tts`. */
  voice_offers?: Array<Pick<TextToSpeechPrefs, 'protocol' | 'source' | 'model'>>;
  /** Manifest `http` endpoint ids opted in as MCP tool offers for personas. */
  mcp_offers?: string[];
  /** Discovered models, efforts, and voices across agents/sources so non-active ones remain pickable. */
  catalog?: {
    agents?: Record<string, { models: string[]; efforts: string[] }>;
    voices?: Record<string, string[]>;
  };
  /** The executable or endpoint of the hosted agent. */
  agent?: string;
  model?: string;
  effort?: string;
  /** The number of the last conversation: none is given twice. */
  conversations?: number;
  /**
   * The old switch for all agents, from before a mode was chosen for each: on counts as the agent's `auto`
   * mode for an agent that nothing was chosen for since (acp/modeChoice.ts `chosenMode`).
   */
  auto_approve: boolean;
  /** The permission mode the owner chose for each agent, by the agent's id of it; empty: one that asks. */
  permission_modes?: Record<string, string>;
  /** The modes each agent last offered, to choose among before it has started. */
  agent_modes?: Record<string, PermissionChoice[]>;
  /** Whether personas of the friend may be offered what this bridge has. */
  lend: boolean;
  remotes: RemoteBridge[];
}

// --- The MCP server the bridge forwards to.

export interface McpSession {
  id: string;
  /** Of the bridge it came through, as in [`FederationManager.transport`]. */
  bridge: string;
  tag?: string;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export type McpContent = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

export interface McpToolResult {
  content: McpContent[];
  isError?: boolean;
}

/** A group of tools. The server asks each for its own. */
export interface McpToolProvider {
  tools(session: McpSession): readonly McpToolDefinition[];
  /** `signal` ends with `mcp.cancel`, or when the session or the bridge goes. */
  call(session: McpSession, name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<McpToolResult>;
}

export type McpBridgeFrame = BridgeFrameOf<'mcp.session_open' | 'mcp.request' | 'mcp.notify' | 'mcp.session_close' | 'mcp.cancel'>;

export interface McpIngressHost {
  readonly sessions: readonly McpSession[];
  /** A frame of that bridge. Answers go back through its transport. */
  frame(bridge: string, frame: McpBridgeFrame): void;
  addTools(provider: McpToolProvider): () => void;
  /** The bridge is gone, and its sessions with it. */
  drop(bridge: string): void;
  dispose(): void;
}

// --- The ACP client and its conversations.

export type AcpCallbacks = Pick<AgentLinkOptions, 'onSay' | 'onHostedAgent' | 'onProviders' | 'onTrace' | 'onAgentReply' | 'onSessions'>;

export interface AcpHost
  extends Pick<
    AgentLink,
    | 'hostedAgent'
    | 'providers'
    | 'sessions'
    | 'canControlConvo'
    | 'openSession'
    | 'frontConvo'
    | 'archiveSession'
    | 'cancelAgent'
    | 'restartAgent'
    | 'stopConvo'
    | 'resumeConvo'
    | 'selectProvider'
    | 'setAgentConfig'
    | 'answerPermission'
    | 'setPermissionMode'
  > {
  /** A request or a wake for the hosted agent. False when there is none. */
  prompt(text: string, about?: { rules?: string; convo?: string }): boolean;
  /** Takes up the processes that outlived a reload. */
  attach(): Promise<void>;
  dispose(): void;
}

// --- The agent's panel.

export type AgentUiCallbacks = Pick<AgentLinkOptions, 'onUi' | 'onAgentChange' | 'takeUiScreenshot'>;

export interface AgentUiHost extends Pick<AgentLink, 'agentChange' | 'sendUiInput' | 'resolveChange'>, McpToolProvider {
  /** What was changed from here to `endTurn` can be kept or undone as one. */
  beginTurn(convo: string): void;
  endTurn(convo: string): void;
  dispose(): void;
}

// --- Speech and links.

/** Makes the sound of one part of an answer. `'usual'`: it is said in the player's usual voice; null: not at all. */
export type SoundProducer = (words: string) => Promise<{ audio_b64: string; mime: string } | 'usual' | null>;

/** One answer, whose parts are said in order. Once its speaker was stopped, nothing more of it is said. */
export interface SpokenAnswer {
  /** Resolves once these parts were given to the page, or dropped. In `voice` or by `produce`, else in the usual voice. */
  say(parts: readonly string[], voice?: string, produce?: SoundProducer): Promise<void>;
  /** What the page does not have yet is not said. */
  drop(): void;
}

/**
 * `listen` gives the page's own `ListenStream`, which keeps the recording until its text is there:
 * give it a `connect` that answers as a Deepgram-style listen socket does, from the speech worker.
 */
export interface SpeechHost extends Pick<AgentLink, 'canListen'> {
  /** `prefs`: instead of the player's own speech to text, as for what the friend borrows. */
  listen(onText?: (text: string) => void, prefs?: SpeechToTextPrefs): ListenStream | null;
  /** Says what an agent said, sentence by sentence, through `play`; in `voice`, else in the player's usual one. */
  speak(text: string, about?: { agent?: AgentRef; convo?: string }, voice?: string): Promise<void>;
  /** An answer that is said part by part, as it is written. */
  answer(about?: { agent?: AgentRef; convo?: string }): SpokenAnswer;
  /** Of one speaker (its conversation's key, or else its agent's id), or of all. */
  stopSpeaking(speaker?: string): void;
  dispose(): void;
}

export interface SpeechCallbacks {
  /** The page's `speak` op. */
  play: (args: PageOps['speak']['args']) => Promise<PageOps['speak']['result']>;
  /** Something an agent said was not turned into sound, and why, in words for the player. */
  unspoken?: (why: string, about: { agent?: AgentRef; convo?: string }) => void;
  /** What an agent said is taken to be spoken (`AgentLinkOptions.onSaying`). */
  saying?: AgentLinkOptions['onSaying'];
}

export interface LinkReaderHost extends Pick<AgentLink, 'canFetchLinks' | 'fetchLink' | 'openLinkExternal'> {
  dispose(): void;
}

// --- Personas and video.

export type PersonaCallbacks = Pick<AgentLinkOptions, 'onPersona' | 'onPersonaBridge'>;

/** Speaks the `persona.*` frames (agents/linkFrames.ts) with the page. */
export interface PersonaHost extends Pick<AgentLink, 'sendPersona'> {
  dispose(): void;
}

export type VideoBridgeFrame = BridgeFrameOf<'video.offer' | 'video.state'>;

export interface MinimalVideoHost extends Pick<BridgeVideo, 'start' | 'stop' | 'reset'> {
  readonly state: BridgeVideoState;
  /** The sources of the manifest, and whether each may be controlled. */
  sources(manifest: Manifest): void;
  frame(frame: VideoBridgeFrame): void;
  pointer(sourceId: string, input: AgentInput): boolean;
  keyboard(sourceId: string, input: KeyboardInput): boolean;
}
