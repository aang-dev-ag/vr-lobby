import './style.css';
import { Quaternion, Vector3 } from 'three';
import {
  PoseJitterBuffer,
  SpatialTemplate,
  avatarRegistry,
  createNeutralFaceFrame,
  type AvatarRenderer,
  type FaceDriver,
} from './avatar/index.ts';
import { GAME_VOICE_GRACE_MS, GAME_VOICE_REASON, GameVoice } from './audio/gameVoice.ts';
import { recordClip } from './audio/clipRecorder.ts';
import { playEarcon } from './audio/earcon.ts';
import { SpatialVoiceEngine } from './audio/spatialVoice.ts';
import {
  BUILD_ID,
  HANDOFF_CONTRACT,
  fetchEntryAssets,
  isHotLoading,
  setHotLoading,
  shouldAutoUpdate,
  waitForQuiet,
  claimReloadFor,
  QUIET_MS,
  QUIET_TYPING_MS,
  shouldTriggerAutoJoin,
  swapBody,
  swapStylesheets,
  takeHandoff,
  watchForUpdates,
} from './live/hotUpdate.ts';
import { LocalSignaling } from './net/localSignaling.ts';
import type { SignalingEvents, SignalingRole, SignalingTransport } from './net/signaling.ts';
import {
  TailcatSignaling,
  clearStoredLobby,
  parseInvite,
  readInviteFromHash,
  readStoredLobby,
  roleForInvite,
} from './net/tailcatSignaling.ts';
import { DEFAULT_ICE_SERVERS, WebRTCPeer, type PeerHandoff } from './net/webrtcPeer.ts';
import {
  AVATAR_FLAG_HAS_EYE_GAZE,
  AVATAR_FLAG_HAS_FACE,
  AVATAR_FLAG_HAS_HANDS,
  AVATAR_FLAG_SPEAKING,
  GAME_ART_MAX_B64_LENGTH,
  encodeEyeGazeDeg,
  packBlinkFlags,
  type ControlMessage,
  type LobbyLayout,
  type WireHands,
} from './protocol/packets.ts';
import { GameDesk, makeCoverThumbnail } from './games/gameDesk.ts';
import {
  ConsoleFlow,
  describeTv,
  ownership,
  parseChoices,
  sanitizeGames,
  serializeChoices,
  splitByChoice,
  type ConsoleCart,
  type GameEntry,
  carryOverChoices,
  isProgramId,
} from './games/library.ts';
import {
  DEFAULT_AGENT_URL,
  AGENT_LATEST_VERSION,
  HELPER_INSTALLER_FILE,
  installerDownloadName,
  installerVersion,
  DesktopAgentClient,
  helperSharePlan,
  launchHelper,
  personaliseInstaller,
  probeHelper,
  waitForHelper,
} from './screen/desktopAgent.ts';
import { createLocalScreenControls } from './screen/localScreenControls.ts';
import { createLocalScreens, handedScreens, type LocalScreen } from './screen/localScreens.ts';
import { type ScreenShareHandle } from './screen/screenCapture.ts';
import { LobbyScene, type SceneHandoff, type ScreenHit } from './scene/lobbyScene.ts';
import { ShareGovernor } from './screen/shareQuality.ts';
import { BACKDROPS, DEFAULT_BACKDROP_ID } from './scene/backdrops.ts';
import { handPoseToWire, type HandPose, type Handedness } from './xr/hands.ts';
import { FriendLog } from './diag/friendLog.ts';
import { readStored, writeStored } from './storedSettings.ts';
import { DiagnosticsMonitor } from './diag/monitor.ts';
import { DeferredChangeBoard } from './changes/deferredBoard.ts';
import { createRoomPlacements } from './place/room.ts';
import { PERSONAL_SPACE_M, comfortStore } from './xr/comfort.ts';
import { WristMenu, viewRect, type AgentMenuConfig, type MenuState, type MenuTarget, type MenuView } from './xr/wristMenu.ts';
import { createPinnedPanels, panelScreenId, panelWidth, type PanelSource } from './screen/pinnedPanels.ts';
import { facing as facingHead } from './screen/layout.ts';
import { PullHandle } from './agentUi/pullHandle.ts';
import { createRequestPicture } from './world/requestPicture.ts';
import { createShotTally } from './world/shotTally.ts';
import {
  createAgentLink,
  isCurrentPairing,
  loadAgentPairing,
  parseAgentFragment,
  parseAgentPairing,
  saveAgentPairing,
  stripAgentFragment,
  type AgentLink,
  type AgentLinkState,
  type AgentPairing,
  type RequestContext,
  type Screenshot,
  type UiScreenshot,
} from './world/agentLink.ts';
import { createAssetCache, indexedDbStorage, type AssetMeta } from './world/assets/assetCache.ts';
import { createAssetOps } from './world/assets/assetOps.ts';
import type { WorldSoundsSnapshot } from './world/assets/worldSounds.ts';
import { createWorldMedia, type WorldMedia } from './world/worldMedia.ts';
import { CaptureRefused, type CaptureView } from './scene/captureTypes.ts';
import { AgentTalk, type TalkNote, type TalkState } from './world/agentTalk.ts';
import type { TextTarget } from './audio/dictation.ts';
import { createDictation } from './audio/dictationControl.ts';
import { talkStatusText, wireTalkControls } from './audio/talkControls.ts';
import { HOSTED_AGENT_ID, agentActivity, agentLabel, chatLine, chatOf, currentSessionName, sessionName, sessionStateWord, talkTargetName, type AgentRef, type SessionInfo } from './world/agentChat.ts';
import { ChatShareSender } from './world/chatShare.ts';
import { ChatWindows, FriendChatWindows, type ChatWindowView } from './world/chatWindow.ts';
import { Actors, HAND_REACH_M, shoulders, type PuppetSpec } from './world/actors.ts';
import { AgentVoice, VOICE_MAX_BYTES } from './world/agentVoice.ts';
import { VoiceShare } from './world/voiceShare.ts';
import { facing, radiusOf, Senses, sight, type Holder, type SensedThing, type SenseQuestion, type Sight } from './world/senses.ts';
import { ActorView } from './world/actorView.ts';
import { EyeContact } from './world/eyeContact.ts';
import { AgentBodies, type BodyRecord, bodyOfCaller, calledTo, callerOf, freeSpot, frontOf, surroundingsOf, talkKeyOf, talkables, type Surroundings, type Talkable } from './world/agentBodies.ts';
import { friendsAgentText, heardOf, listenerName, nextTalkPick, readTalkPick, talkChoiceOf, type TalkChoice, type TalkPick } from './world/talkAim.ts';
import { PanelStack } from './scene/panelStack.ts';
import { AgentPanel, type PanelPlace } from './agentUi/agentPanel.ts';
import { HostedSection } from './agentUi/hostedSection.ts';
import { LiveReply, PanelNews, askKey, canRestart, type AutoApproveWish } from './agentUi/hostedView.ts';
import { blobToBase64 } from './world/base64.ts';
import { CAPTION_MS, CaptionPanel } from './world/captionPanel.ts';
import { createRoomUi } from './world/roomUi.ts';
import { agentLinkText } from './world/agentLinkText.ts';
import type { Example } from './world/roomUiTypes.ts';
import { listPhysicsEngines } from './world/physics/registry.ts';
import { encodeBodyStatePackets } from './world/stateCodec.ts';
import { TalkIndicator } from './world/talkIndicator.ts';
import { WorldError, type EntitySpec, type WorldActor, type WorldActorMessage, type WorldChange, type WorldStore } from './world/types.ts';
import { createFrameSandbox } from './world/rules/frameSandbox.ts';
import { createRulesHost } from './world/rules/rulesHost.ts';
import { renderRulesPanel } from './world/rules/rulesPanel.ts';
import { createSavedGames, type SavedGameInfo } from './world/rules/savedGames.ts';
import type { PuppetOp } from './world/rules/scriptSet.ts';
import type { RulesHost, RulesSnapshot } from './world/rules/types.ts';
import { WorldInteract, combineInteractables } from './world/worldInteract.ts';
import {
  createWorldRuntime,
  type WorldRuntime,
  type WorldRuntimeSnapshot,
  type WorldRuntimeStatus,
} from './world/worldRuntime.ts';
import { announceEngines, createWorldStore, peerEngines, restoreWorld, snapshotWorld, type WorldSnapshot } from './world/worldStore.ts';
import { WorldView } from './world/worldView.ts';

export { HANDOFF_CONTRACT } from './live/hotUpdate.ts';

/**
 * Everything a newer build needs to carry on where this one left off (see live/hotUpdate.ts).
 * Platform objects and plain data only; every field of `state` is optional to the reader.
 */
export interface AppHandoff {
  state: {
    role: SignalingRole;
    localPeerId: number;
    remotePeerId: number;
    localDisplayName: string;
    remoteDisplayName: string;
    remoteMuted: boolean;
    remoteSharing?: boolean;
    micMuted: boolean;
    /** Games the lobby's voice chat steps aside for (absent from builds that predate it). */
    gameVoice?: GameVoice['state'];
    layout: LobbyLayout;
    /** Absent when handed over by a build that predates backdrops. */
    backdrop?: string;
    avatarSeq: number;
    agentWanted: boolean;
    statusText: string;
    /** Game shelf (absent when handed over by a build that predates it). */
    games?: {
      wanted: boolean;
      local: GameEntry[] | null;
      remote: GameEntry[] | null;
      /** [appId, base64 JPEG thumbnail] */
      covers: Array<[number, string]>;
      console: ConsoleCart | null;
      launched: boolean;
      /** It was started on this PC only. */
      launchedAlone?: boolean;
    };
    /** The page was opened from a lobby link and is waiting for the click that joins it. */
    autoJoinPending?: boolean;
    /** Agent world (absent when handed over by a build that predates it). */
    world?: {
      store: WorldSnapshot;
      runtime: WorldRuntimeSnapshot;
      /** The player has been told that the friend added things. */
      friendAdded: boolean;
    };
    /** The player's own AI agent, not the desktop helper (`agentWanted`). Same absence. */
    aiAgent?: {
      on: boolean;
      pairing: AgentPairing | null;
      target?: AgentRef | null;
      /** The agents' bodies, to stand where they stood (world/agentBodies.ts). Absent from a build that had none to hand over. */
      bodies?: BodyRecord[];
      /** The friend's puppets as last heard: the friend tells of one only when it changes. */
      theirs?: WorldActor[];
      /** The hosted agent's panel was open in the room. */
      panel?: PanelPlace | null;
      /** Video id of the forwarded screen that was showing, to be asked for again. Same absence. */
      /** From a build that showed one screen of the bridge at a time. */
      video?: string | null;
      videos?: string[];
    };
    /** Assets of the agent world; the bytes themselves are in IndexedDB. Same absence. */
    worldAssets?: {
      uploaded: string[];
      /** Those that could not be saved there. */
      unsaved: Array<{ meta: AssetMeta; bytes: Uint8Array }>;
      /** What the friend is waiting for. */
      serving: string[];
      sounds: WorldSoundsSnapshot;
    };
    /** Rule sets that this player's agent loaded. Same absence. */
    rules?: RulesSnapshot;
  };
  peer: PeerHandoff | null;
  signaling: SignalingTransport | null;
  signalingSink: { current: SignalingEvents };
  localMicStream: MediaStream | null;
  /** From a build that shared one window. */
  screen?: ScreenShareHandle | null;
  screens?: LocalScreen[];
  screenSink: { onEnded: (id?: string) => void };
  scene: SceneHandoff;
  /** Frees the previous build's WebGL context once the new one is rendering. */
  releaseOld: () => void;
}

const DROP_GRACE_MS = 6000;
const AGENT_URL_KEY = 'vr-lobby.agentUrl';
const AGENT_TOKEN_KEY = 'vr-lobby.agentToken';
const HELPER_OPT_IN_KEY = 'vr-lobby.helperOptIn';
const GAME_SHELF_KEY = 'vr-lobby.gameShelf';
const GAME_SHELF_CHOICES_KEY = 'vr-lobby.gameShelfChoices2';
/** Answers from when a friend only saw games both players had (see `carryOverChoices`). */
const OLD_GAME_SHELF_CHOICES_KEY = 'vr-lobby.gameShelfChoices';
const GAME_TABLE_KEY = 'vr-lobby.tool.gameTable';
/** '1': the player hears puppets' voices. Anything else, and at first: muted. */
const AGENT_VOICES_KEY = 'vr-lobby.agentVoices';
const FORWARDED_MOUSE_KEY = 'vr-lobby.forwardedMouse';
const SCREENS_KEY = 'vr-lobby.screens';
/** The panels that stood in the room (screen/pinnedPanels.ts). */
const PINNED_KEY = 'vr-lobby.pinnedPanels';
/** `list`: the talk control is for the agent chosen on the wrist, not for the puppet that is faced (world/talkAim.ts). */
const TALK_PICK_KEY = 'vr-lobby.talkPick';
const DISPLAY_NAME_KEY = 'vr-lobby.displayName';
const BACKDROP_KEY = 'vr-lobby.backdrop';
/** The player turned their AI agent on. The pairing itself is kept by world/agentLink.ts. */
const AI_AGENT_ON_KEY = 'vr-lobby.ai.on';
/** When the friend joined and left, for the Diagnostics drawer. */
const FRIEND_LOG_KEY = 'vr-lobby.friendLog';
/** The settings drawer of the wrist menu (xr/comfort.ts). */
const COMFORT_KEY = 'vr-lobby.comfort';
/** A request is about what the mouse rested on at most this long before the player went to type it. */
const AI_POINTED_WITHIN_MS = 10_000;

function $<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
}

/** The agent world of one session: everything that depends on which peer this side is. */
interface World {
  store: WorldStore;
  view: WorldView;
  runtime: WorldRuntime;
  interact: WorldInteract;
  media: WorldMedia;
}

/** A player's pose as the agent sees it: room frame, metres, +Y up, `rot` as `[x, y, z, w]`. */
interface AgentPose {
  pos: number[];
  rot: number[];
}

export function mountApp(handoff: AppHandoff | null = null): void {
  /** Listeners and timers to undo when this build hands over to a newer one. */
  const cleanups: Array<() => void> = [];
  function listen<K extends keyof WindowEventMap>(type: K, fn: (ev: WindowEventMap[K]) => void): void {
    window.addEventListener(type, fn);
    cleanups.push(() => window.removeEventListener(type, fn));
  }

  const statusText = $<HTMLSpanElement>('status-text');
  const connDot = $<HTMLSpanElement>('conn-dot');
  const secureBanner = $<HTMLDivElement>('secure-banner');
  const xrBanner = $<HTMLDivElement>('xr-banner');
  const telemetryHud = $<HTMLDivElement>('telemetry-hud');

  function setXrBanner(text: string | null, level: 'info' | 'warn' | 'error' = 'info'): void {
    if (text === null) {
      xrBanner.textContent = '';
      xrBanner.className = 'xr-banner hidden';
      return;
    }
    xrBanner.textContent = text;
    xrBanner.className = `xr-banner ${level}`;
  }

  /** A player in VR cannot see the page: the room says it to them (world/roomUi.ts, once it is there). */
  let roomNote: (text: string) => void = () => {};

  function setStatus(text: string, state?: 'idle' | 'connecting' | 'connected'): void {
    statusText.textContent = text;
    roomNote(text);
    if (state === 'connected') connDot.className = 'dot connected';
    else if (state === 'connecting') connDot.className = 'dot connecting';
    else if (state === 'idle') connDot.className = 'dot';
  }

  listen('error', (ev) => {
    setStatus(`Error: ${ev.message || 'unknown runtime error'}`, 'idle');
  });
  listen('unhandledrejection', (ev) => {
    const reason = ev.reason instanceof Error ? ev.reason.message : String(ev.reason);
    setStatus(`Error: ${reason}`, 'idle');
  });

  if (!window.isSecureContext) {
    secureBanner.textContent =
      `Insecure HTTP origin (${window.location.origin}) — Chrome disables WebXR, mic, and screen sharing. ` +
      `Use HTTPS, http://localhost:5173 (SSH port-forward), or add this origin in chrome://flags/#unsafely-treat-insecure-origin-as-secure.`;
    secureBanner.classList.remove('hidden');
  }

  const nameInput = $<HTMLInputElement>('display-name');
  const btnCreate = $<HTMLButtonElement>('btn-create');
  const btnCopyInvite = $<HTMLButtonElement>('btn-copy-invite');
  const btnResetLobby = $<HTMLButtonElement>('btn-reset-lobby');
  const btnJoin = $<HTMLButtonElement>('btn-join');
  const btnLocalTest = $<HTMLButtonElement>('btn-local-test');
  const btnMute = $<HTMLButtonElement>('btn-mute');
  const btnShare = $<HTMLButtonElement>('btn-share');
  const screenList = $<HTMLElement>('screen-list');
  const btnLayout = $<HTMLButtonElement>('btn-layout');
  const backdropSelect = $<HTMLSelectElement>('backdrop-select');
  const btnRecenter = $<HTMLButtonElement>('btn-recenter');
  const btnEnterVR = $<HTMLButtonElement>('btn-enter-vr');
  const btnTurnToggle = $<HTMLButtonElement>('btn-turn-toggle');
  const btnControlToggle = $<HTMLButtonElement>('btn-control-toggle');
  const btnGames = $<HTMLButtonElement>('btn-games');
  const btnGamesReview = $<HTMLButtonElement>('btn-games-review');
  const btnGameTable = $<HTMLButtonElement>('btn-game-table');
  const btnAgentVoices = $<HTMLButtonElement>('btn-agent-voices');
  const btnProgramAdd = $<HTMLButtonElement>('btn-program-add');
  const btnGamesApply = $<HTMLButtonElement>('btn-games-apply');
  const btnAiAgent = $<HTMLButtonElement>('btn-ai-agent');
  const aiDrawer = $<HTMLDivElement>('ai-drawer');
  const btnAiToggle = $<HTMLButtonElement>('btn-ai-toggle');
  const aiStatus = $<HTMLSpanElement>('ai-status');
  const aiPairingInput = $<HTMLInputElement>('ai-pairing');
  const aiVideo = $<HTMLElement>('ai-video');
  const aiVideoList = $<HTMLElement>('ai-video-list');
  const aiRequestInput = $<HTMLInputElement>('ai-request');
  const aiTargetSelect = $<HTMLSelectElement>('ai-target');
  const aiSessionSelect = $<HTMLSelectElement>('ai-session');
  const aiSessionRow = $('ai-session-row');
  const aiSessionNew = $<HTMLButtonElement>('ai-session-new');
  const aiSessionArchive = $<HTMLButtonElement>('ai-session-archive');
  const aiSessionArchived = $<HTMLSelectElement>('ai-session-archived');
  const aiSessionDesktop = $<HTMLButtonElement>('ai-session-desktop');
  const aiChat = $<HTMLDivElement>('ai-chat');
  const btnAiPanel = $<HTMLButtonElement>('btn-ai-panel');
  const btnAiSend = $<HTMLButtonElement>('btn-ai-send');
  const aiWorldLine = $<HTMLSpanElement>('ai-world');
  const btnAiClear = $<HTMLButtonElement>('btn-ai-clear');
  const btnAiBody = $<HTMLButtonElement>('btn-ai-body');
  const aiCaption = $<HTMLDivElement>('ai-caption');
  const btnAiTalk = $<HTMLButtonElement>('btn-ai-talk');
  const aiTalkStatus = $<HTMLSpanElement>('ai-talk-status');
  const aiShots = $<HTMLSpanElement>('ai-shots');
  const gamesDrawer = $<HTMLDivElement>('games-drawer');
  const gamesList = $<HTMLDivElement>('games-list');
  const gamesNote = $<HTMLSpanElement>('games-note');
  const turnDrawer = $<HTMLDivElement>('turn-drawer');
  const controlDrawer = $<HTMLDivElement>('control-drawer');
  const turnUrlsInput = $<HTMLInputElement>('turn-urls');
  const turnUserInput = $<HTMLInputElement>('turn-user');
  const turnPassInput = $<HTMLInputElement>('turn-pass');
  const agentUrlInput = $<HTMLInputElement>('agent-url');
  const agentTokenInput = $<HTMLInputElement>('agent-token');
  const btnHelperDownload = $<HTMLButtonElement>('btn-helper-download');
  const btnHelperStart = $<HTMLButtonElement>('btn-helper-start');
  const agentStatus = $<HTMLSpanElement>('agent-status');
  const inviteRow = $<HTMLDivElement>('invite-row');
  const inviteInput = $<HTMLInputElement>('invite-input');
  const btnConnectInvite = $<HTMLButtonElement>('btn-connect-invite');
  const rmsMeter = $<HTMLDivElement>('rms-meter');
  const driverLabel = $<HTMLSpanElement>('driver-label');
  let lastRmsPct = -1;
  let lastDriverMode = '';
  let lastTelemetryHtml = '';
  const buildLabel = $<HTMLSpanElement>('build-label');
  const canvas = $<HTMLCanvasElement>('scene-canvas');

  buildLabel.textContent = `build ${BUILD_ID}`;

  const params = new URLSearchParams(window.location.search);

  let role: SignalingRole = handoff?.state.role ?? 'host';
  let localPeerId = handoff?.state.localPeerId ?? 0;
  let remotePeerId = handoff?.state.remotePeerId ?? 1;
  let localDisplayName = handoff?.state.localDisplayName ?? 'Player';
  let remoteDisplayName = handoff?.state.remoteDisplayName ?? 'Friend';
  let remoteMuted = handoff?.state.remoteMuted ?? false;
  let remoteSharing = handoff?.state.remoteSharing ?? false;
  let micMuted = handoff?.state.micMuted ?? false;
  /** The friend's voice is paused for a game of theirs, as last reported. */
  let remotePausedForGame = false;
  /** Whether a game on this PC has taken over from the lobby's voice chat. */
  const gameVoice = new GameVoice();
  gameVoice.restore(handoff?.state.gameVoice);
  let gameVoiceTimer = 0;
  let layout: LobbyLayout = handoff?.state.layout ?? 'co-watch';

  let signaling: SignalingTransport | null = handoff?.signaling ?? null;
  /** Indirection so a long-lived signaling transport can be re-pointed at a newer build's handlers. */
  const signalingSink: { current: SignalingEvents } = handoff?.signalingSink ?? { current: {} };
  const screenSink: { onEnded: (id?: string) => void } = handoff?.screenSink ?? { onEnded: () => {} };
  let peer: WebRTCPeer | null = null;
  let localMicStream: MediaStream | null = handoff?.localMicStream ?? null;
  let localMicTrack: MediaStreamTrack | null = localMicStream?.getAudioTracks()[0] ?? null;
  // A forwarded screen belongs to the old build's link to the bridge: it is asked for again.
  const handed = handedScreens(handoff?.screens, handoff?.screen);
  const localScreens = createLocalScreens(
    handed.filter((s) => !s.forwarded),
    readStored(SCREENS_KEY),
    (value) => writeStored(SCREENS_KEY, value),
  );
  let avatarSeq = handoff?.state.avatarSeq ?? 0;
  let lastAvatarTxMs = 0;
  let lastAvatarRxMs = 0;
  let handedOver = false;
  /** True once the current `peer` has started a handshake; a returning friend then needs a fresh one. */
  let peerGreeted = handoff?.peer != null;
  const friendLogStore = { read: () => readStored(FRIEND_LOG_KEY), write: (v: string) => writeStored(FRIEND_LOG_KEY, v) };
  const friendLog = new FriendLog(friendLogStore, handoff?.peer != null);
  let dropTimer = 0;
  let helperTimer = 0;
  let cancelAutoJoin: (() => void) | null = null;
  let nameSyncTimer: number | null = null;
  /** A lobby is being opened or joined (including the microphone prompt). */
  let sessionStarting = false;
  /** The browser's window picker is open. */

  cleanups.push(() => {
    window.clearTimeout(dropTimer);
    window.clearTimeout(helperTimer);
    window.clearTimeout(gameVoiceTimer);
    if (nameSyncTimer !== null) window.clearTimeout(nameSyncTimer);
    cancelAutoJoin?.();
    cancelAutoJoin = null;
  });

  const voiceEngine = new SpatialVoiceEngine();
  voiceEngine.setSilenced(gameVoice.paused);
  const spatialTemplate = new SpatialTemplate(layout);
  const remoteJitter = new PoseJitterBuffer({ playoutDelayMs: 60, maxExtrapolateMs: 120 });
  const faceDriver: FaceDriver = avatarRegistry.createFaceDriver();
  const remoteAvatar: AvatarRenderer = avatarRegistry.createRenderer(undefined, {
    displayName: remoteDisplayName,
    accentColor: 0xa78bfa,
    isLocal: false,
  });
  const remoteHandScratch: Record<Handedness, HandPose> = {
    left: { wristPos: [0, 0, 0], wristQuat: [0, 0, 0, 1], joints: null },
    right: { wristPos: [0, 0, 0], wristQuat: [0, 0, 0, 1], joints: null },
  };
  const remoteHandsArg: { left: HandPose | null; right: HandPose | null } = { left: null, right: null };
  const tmpMouthPos = new Vector3();
  let latestRemoteFace = createNeutralFaceFrame(0);

  function refreshResetLobbyButton(): void {
    btnResetLobby.classList.toggle('hidden', readStoredLobby() === null);
  }

  // --- Experimental desktop control (pointer on a shared screen -> OS input via the local agent) ---

  if (!handoff) {
    agentUrlInput.value = readStored(AGENT_URL_KEY) || DEFAULT_AGENT_URL;
    agentTokenInput.value = readStored(AGENT_TOKEN_KEY);
    // Rejoining (or reloading) keeps the nickname typed last time instead of the default.
    const storedName = readStored(DISPLAY_NAME_KEY).trim();
    if (storedName) {
      nameInput.value = storedName.slice(0, 32);
      localDisplayName = nameInput.value;
    }
  }
  refreshResetLobbyButton();

  const syncDisplayName = (): void => {
    if (nameSyncTimer !== null) {
      window.clearTimeout(nameSyncTimer);
      nameSyncTimer = null;
    }
    const trimmed = nameInput.value.trim();
    writeStored(DISPLAY_NAME_KEY, trimmed);
    const nextName = trimmed || (role === 'host' ? 'Host' : 'Guest');
    if (nextName === localDisplayName) return;
    localDisplayName = nextName;
    gameDesk.setNames(localDisplayName, remoteDisplayName);
    peer?.sendControl({
      type: 'peer_info',
      peer_id: localPeerId,
      display_name: localDisplayName,
      platform: 'web',
      seat_index: localPeerId,
    });
  };
  nameInput.addEventListener('input', () => {
    writeStored(DISPLAY_NAME_KEY, nameInput.value.trim());
    if (nameSyncTimer !== null) window.clearTimeout(nameSyncTimer);
    nameSyncTimer = window.setTimeout(syncDisplayName, 300);
  });
  nameInput.addEventListener('change', syncDisplayName);

  // --- Game shelf state (the 3D desk itself is created once the scene exists) ---

  /** The player asked for their games on the desk; remembered between visits. */
  let gamesWanted = handoff?.state.games?.wanted ?? readStored(GAME_SHELF_KEY) === '1';
  /** Installed VR games that are not hidden in Steam, from the helper. */
  let steamGames: GameEntry[] = [];
  /** Programs the player added on this PC, from the helper. */
  let programs: GameEntry[] = [];
  /**
   * What this PC could put on the shelf: `programs` and `steamGames`.
   * Stays on this PC; only the games the player has approved (`localGames`) are sent on.
   */
  let shelfCandidates: GameEntry[] | null = null;
  let shelfHiddenCount = 0;
  /** Why the helper's last answer could not be used, if it could not. */
  let shelfProblem: string | null = null;
  /** The player's yes/no per game, remembered in this browser. */
  const savedChoices = readStored(GAME_SHELF_CHOICES_KEY);
  const shelfChoices = savedChoices
    ? parseChoices(savedChoices)
    : carryOverChoices(parseChoices(readStored(OLD_GAME_SHELF_CHOICES_KEY)));
  /** The approved games: the only ones the friend's side ever receives. null = not loaded. */
  let localGames: GameEntry[] | null = savedChoices ? (handoff?.state.games?.local ?? null) : null;
  let remoteGames: GameEntry[] | null = handoff?.state.games?.remote ?? null;
  /** Cover thumbnails (base64 JPEG) by AppID: ours from the helper, the friend's from the friend. */
  const coverB64 = new Map<number, string>(handoff?.state.games?.covers ?? []);
  const coverRequested = new Set<number>();
  /** Covers still to be sent to the friend, a few per second. */
  const coverOutbox: number[] = [];
  let lastCoverTxMs = 0;
  const consoleFlow = new ConsoleFlow();
  let launchProblem: string | null = null;
  let agentWasReady = false;

  function getHelperPlan(): { connect: boolean; launchIfStopped: boolean } {
    return helperSharePlan({
      optedIn: readStored(HELPER_OPT_IN_KEY) === '1',
      hasToken: Boolean(agentTokenInput.value.trim()),
    });
  }

  const agent = new DesktopAgentClient(
    (state, detail) => {
      if (state === 'ready' && !agentTokenInput.value.trim()) {
        writeStored(HELPER_OPT_IN_KEY, '1');
      }
      agentStatus.textContent =
        state === 'off'
          ? 'Helper: starts when you share a screen, open the game shelf or turn on your AI agent'
          : state === 'ready'
            ? agent.shelfOutdated && gamesWanted
              ? 'Helper: connected, but too old for the game shelf — Download helper and run it once more'
              : `Helper: connected${detail ? ` (${detail})` : ''}`
            : state === 'connecting'
              ? 'Helper: looking for it on this PC…'
              : `Helper: ${detail || 'not found'} — click Start helper (first time: Download helper and run it once)`;
      const ready = state === 'ready';
      const wasReady = agentWasReady;
      agentWasReady = ready;
      if (ready && !wasReady) onAgentConnected();
      // Without the helper nobody would notice the game closing: do not stay silent for good.
      if (!ready && gameVoice.active && gameVoiceTimer === 0) {
        gameVoiceTimer = window.setTimeout(() => updateGameVoice([]), GAME_VOICE_GRACE_MS);
      }
      screenControls.refreshControl();
      setGamesLabel();
    },
    (msg) => {
      if (msg.t === 'library') {
        if (!gamesWanted) return;
        programs = sanitizeGames(msg.programs).filter((g) => isProgramId(g.appId));
        const steamOk = msg.steam && !msg.hiddenUnknown;
        steamGames = steamOk ? sanitizeGames(msg.games).filter((g) => !isProgramId(g.appId)) : [];
        shelfHiddenCount = msg.hiddenCount;
        shelfProblem = steamOk ? null : msg.steam ? 'Could not check your hidden games' : 'Steam was not found on this PC';
        if (!steamOk && programs.length === 0) {
          shelfCandidates = null;
          localGames = null;
          setStatus(
            msg.steam
              ? 'Game shelf: could not check which games are hidden in Steam, so none of your games are shared'
              : 'Game shelf: Steam was not found on this PC',
          );
          renderGamesDrawer();
          sendLibrary();
          refreshShelf();
          return;
        }
        shelfCandidates = sanitizeGames([...programs, ...steamGames]);
        applyShelfChoices(true);
      } else if (msg.t === 'programs') {
        if (!gamesWanted) return;
        programs = sanitizeGames(msg.programs).filter((g) => isProgramId(g.appId));
        const added = programs.find((g) => g.appId === msg.added);
        if (added) {
          // Picking it was the player's yes.
          shelfChoices.set(added.appId, true);
          writeStored(GAME_SHELF_CHOICES_KEY, serializeChoices(shelfChoices));
        }
        shelfCandidates = sanitizeGames([...programs, ...steamGames]);
        applyShelfChoices(true);
        if (msg.message) setStatus(`Programs: ${msg.message}`);
        else if (added) setStatus(`Added ${added.name} to your game shelf`);
      } else if (msg.t === 'art') {
        if (msg.dataUrl) void addLocalCover(msg.id, msg.dataUrl);
      } else if (msg.t === 'launched' && !msg.ok) {
        launchProblem = 'This could not be started on this PC.';
      } else if (msg.t === 'voice') {
        updateGameVoice(msg.games);
      }
    },
    (result) => {
      // On success the helper is restarting: its next hello settles the update.
      if (!result.ok && helperBusy) endHelperUpdate(`Update failed: ${result.message || 'unknown reason'}`);
    },
  );

  /** The helper is being looked for or updated; keeps the connection open meanwhile. */
  let helperWanted = false;
  /** An update is under way, so another press does nothing. */
  let helperBusy = false;
  /** The running helper has been told to replace itself. */
  let helperUpdateSent = false;
  /** No helper answered the last press: the next one downloads the setup. */
  let helperMissing = false;
  let helperNote = '';

  function setHelperNote(note: string): void {
    helperNote = note;
    if (note) setStatus(`Helper: ${note}`);
  }

  function endHelperUpdate(note: string, keepConnection = false): void {
    window.clearTimeout(helperTimer);
    helperBusy = false;
    helperUpdateSent = false;
    helperWanted = keepConnection;
    setHelperNote(note);
    syncAgentConnection();
  }

  function armHelperTimeout(ms: number, onTimeout: () => void): void {
    window.clearTimeout(helperTimer);
    helperTimer = window.setTimeout(onTimeout, ms);
  }

  /**
   * Brings this PC's helper up to date; works from the page and from the wrist menu. A helper that
   * can replace itself does so. An older one needs its setup run once more, so that is downloaded.
   */
  async function updateHelper(): Promise<void> {
    if (helperBusy) return;
    if (helperMissing) {
      helperMissing = false;
      await downloadHelperForUpdate();
      return;
    }
    helperBusy = true;
    helperWanted = true;
    setHelperNote('looking for it on this PC…');
    armHelperTimeout(15_000, () => {
      helperMissing = true;
      endHelperUpdate('not found. Press to download its setup');
    });
    await startHelperIfMissing();
    if (!helperBusy) return;
    syncAgentConnection();
    // Already connected: no new connection event will carry on from here.
    if (agent.state === 'ready') await continueHelperUpdate();
  }

  /** The helper has answered (again) while an update is wanted. */
  async function continueHelperUpdate(): Promise<void> {
    if (!helperWanted) return;
    helperMissing = false;
    if (!agent.outdated) {
      endHelperUpdate('up to date');
    } else if (!helperBusy) {
      // The setup was downloaded but the old helper is still the one answering.
    } else if (helperUpdateSent) {
      endHelperUpdate('the update did not take effect. Press to try again');
    } else if (agent.requestUpdate()) {
      helperUpdateSent = true;
      setHelperNote('updating…');
      armHelperTimeout(60_000, () => endHelperUpdate('it did not come back after the update'));
    } else {
      await downloadHelperForUpdate();
    }
  }

  async function downloadHelperForUpdate(): Promise<void> {
    const ok = await downloadHelper();
    // Stay connected so the page notices by itself when the setup has been run.
    endHelperUpdate(ok ? 'setup downloaded. Run it once on your PC' : 'download failed. Press to try again', ok);
  }

  /** The wrist menu's helper button. */
  function helperMenuText(): { helperLabel: string; helperStatus: string } {
    const helperLabel = helperBusy ? 'Updating helper' : helperMissing ? 'Get helper' : 'Update helper';
    if (helperNote) return { helperLabel, helperStatus: helperNote.charAt(0).toUpperCase() + helperNote.slice(1) };
    if (agent.outdated) return { helperLabel, helperStatus: 'A newer version is available' };
    return { helperLabel, helperStatus: agent.state === 'ready' ? 'Up to date' : 'Checks for a newer version' };
  }

  function onAgentConnected(): void {
    // First: when an update has just ended, this is what the helper is kept for.
    void continueHelperUpdate();
    if (!gamesWanted) return;
    if (agent.shelfOutdated) {
      setStatus('Game shelf needs the newer helper — press Game Shelf: update helper, or Update helper on your wrist');
      return;
    }
    coverRequested.clear();
    agent.requestLibrary();
  }

  async function addLocalCover(appId: number, dataUrl: string): Promise<void> {
    const b64 = await makeCoverThumbnail(dataUrl, GAME_ART_MAX_B64_LENGTH);
    if (!b64 || handedOver) return;
    coverB64.set(appId, b64);
    gameDesk.setArt(appId, `data:image/jpeg;base64,${b64}`);
    coverOutbox.push(appId);
  }

  /**
   * Works out which games are offered from the helper's list and the player's saved choices,
   * then updates the friend and the desk. Games the player has not answered for are held back.
   */
  function applyShelfChoices(openReviewIfNeeded: boolean): void {
    if (!shelfCandidates) return;
    const { approved, undecided } = splitByChoice(shelfCandidates, shelfChoices);
    localGames = approved;
    const plural = (n: number): string => `${n} game${n === 1 ? '' : 's'}`;
    if (undecided.length > 0) {
      if (openReviewIfNeeded) gamesDrawer.classList.remove('hidden');
      setStatus(
        `Game shelf: ${plural(undecided.length)} waiting for your OK — your friend will see every game you leave ticked, so untick any you want kept off, then press "Use these games".`,
      );
    } else {
      setStatus(
        `Game shelf: offering ${plural(approved.length)}` +
          (shelfHiddenCount > 0 ? ` (${shelfHiddenCount} hidden in Steam left out)` : '') +
          (shelfProblem ? `. ${shelfProblem}, so no Steam games are included` : '') +
          '.',
      );
    }
    renderGamesDrawer();
    sendLibrary();
    refreshShelf();
  }

  /** The tick list of this PC's VR games and added programs. Built with text nodes only: names come from files. */
  function renderGamesDrawer(): void {
    btnGamesReview.classList.toggle('hidden', !gamesWanted);
    if (!gamesWanted) gamesDrawer.classList.add('hidden');
    // Ticks the player has changed but not applied yet survive a rebuild of an open list.
    const pending = new Map<number, boolean>();
    if (!gamesDrawer.classList.contains('hidden')) {
      for (const box of gamesList.querySelectorAll<HTMLInputElement>('input[type=checkbox]')) {
        pending.set(Number(box.dataset.appId), box.checked);
      }
    }
    btnProgramAdd.textContent =
      agent.state === 'ready' && !agent.programsReady ? 'Update helper to add programs' : 'Add a program…';
    gamesList.replaceChildren();
    const games = shelfCandidates ?? [];
    btnGamesApply.disabled = games.length === 0;
    gamesNote.textContent = !shelfCandidates
      ? 'No game list yet.'
      : games.length === 0
        ? (shelfProblem ?? 'No installed VR games were found on this PC') +
          (shelfHiddenCount > 0 ? ` (${shelfHiddenCount} hidden in Steam left out).` : '.')
        : 'Your friend sees every game you tick, including ones they do not have. ' +
          'Games hidden in Steam are never listed' +
          (shelfHiddenCount > 0 ? ` (${shelfHiddenCount} left out).` : '.') +
          ' Games marked private in Steam cannot be told apart here, so untick those yourself.';
    for (const game of games) {
      const choice = shelfChoices.get(game.appId);
      const label = document.createElement('label');
      if (choice === undefined) label.className = 'new';
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = pending.get(game.appId) ?? choice ?? true;
      box.dataset.appId = String(game.appId);
      label.append(box, document.createTextNode(game.name));
      label.title = game.name;
      if (isProgramId(game.appId)) {
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.textContent = 'Remove';
        remove.title = `Forget ${game.name}. The program itself stays on your PC.`;
        remove.onclick = (e) => {
          e.preventDefault();
          if (!agent.removeProgram(game.appId)) setStatus('Programs: the helper is not running, so nothing was removed');
        };
        label.append(remove);
      }
      gamesList.append(label);
    }
  }

  btnProgramAdd.onclick = () => {
    if (agent.addProgram()) {
      setStatus('Programs: choose one in the window that opened on this PC');
    } else if (agent.state === 'ready') {
      void updateHelper();
    } else {
      setStatus('Programs: the helper is not running — Desktop Control → Start helper, then try again');
    }
  };

  btnGamesReview.onclick = () => {
    renderGamesDrawer();
    gamesDrawer.classList.toggle('hidden');
  };

  btnGamesApply.onclick = () => {
    for (const box of gamesList.querySelectorAll<HTMLInputElement>('input[type=checkbox]')) {
      const appId = Number(box.dataset.appId);
      if (Number.isInteger(appId) && appId > 0) shelfChoices.set(appId, box.checked);
    }
    writeStored(GAME_SHELF_CHOICES_KEY, serializeChoices(shelfChoices));
    gamesDrawer.classList.add('hidden');
    applyShelfChoices(false);
  };

  function sendLibrary(): void {
    peer?.sendControl({
      type: 'game_library',
      peer_id: localPeerId,
      games: (localGames ?? []).map((g) => ({ app_id: g.appId, name: g.name })),
    });
  }

  /** Rebuilds the racks from the two libraries and asks the helper for any covers still missing. */
  function refreshShelf(): void {
    gameDesk.setLibraries(localGames, remoteGames, localPeerId, remotePeerId);
    gameDesk.setNames(localDisplayName, remoteDisplayName);
    for (const game of gameDesk.displayedLocalGames()) {
      if (isProgramId(game.appId) || coverB64.has(game.appId) || coverRequested.has(game.appId)) continue;
      if (agent.requestArt(game.appId)) coverRequested.add(game.appId);
    }
    // A cartridge that left with its owner's library is no longer in the console.
    if (!gameDesk.consoleCart) consoleFlow.eject();
    setGamesLabel();
  }

  /** The shelf is on but this PC's helper is too old for it: the Game Shelf button offers the update. */
  function shelfNeedsHelperUpdate(): boolean {
    return gamesWanted && !localGames && agent.shelfOutdated;
  }

  function setGamesLabel(): void {
    btnGames.classList.toggle('active', gamesWanted);
    btnGames.textContent = !gamesWanted
      ? 'Game Shelf'
      : localGames
        ? `Game Shelf: ${localGames.length} game${localGames.length === 1 ? '' : 's'}`
        : shelfNeedsHelperUpdate()
          ? 'Game Shelf: update helper'
          : agent.state === 'ready'
            ? 'Game Shelf: loading…'
            : 'Game Shelf: waiting for helper';
  }

  /** The wrist menu's "Load my games" button: its label and a line saying where things stand. */
  function gamesMenuText(): { gamesLabel: string; gamesStatus: string } {
    if (!gamesWanted) return { gamesLabel: 'Load my games', gamesStatus: 'Puts your VR games on the table' };
    const status = (): string => {
      if (agent.shelfOutdated) return 'Helper is too old: press Update helper';
      if (agent.state !== 'ready' && !localGames) {
        return agent.state === 'connecting' ? 'Looking for the helper…' : 'Helper not running: start it on the page';
      }
      if (shelfProblem && !localGames?.length) return shelfProblem;
      if (!localGames) return 'Reading your Steam games…';
      // Nothing is offered without the player's tick, and the tick list is on the page.
      const waiting = shelfCandidates ? splitByChoice(shelfCandidates, shelfChoices).undecided.length : 0;
      if (waiting > 0) return `${waiting} waiting for your OK on the page`;
      if (localGames.length === 0) return 'No games to offer';
      const both = localGames.filter((g) => remoteGames?.some((r) => r.appId === g.appId)).length;
      return `${localGames.length} on the table` + (remoteGames ? `, ${both} you both have` : '');
    };
    return { gamesLabel: localGames ? 'Reload my games' : 'Load my games', gamesStatus: status() };
  }

  const sameCart = (a: ConsoleCart | null, b: ConsoleCart): boolean =>
    a !== null && a.owner === b.owner && a.appId === b.appId;

  /** Keeps the console's launch logic in step with a cartridge that just moved. */
  function onCartridgeMoved(cart: ConsoleCart, state: 'shelf' | 'held' | 'console', launch: boolean, byLocal: boolean): void {
    if (state === 'console') {
      launchProblem = null;
      consoleFlow.insert(cart, launch, byLocal);
    } else if (sameCart(consoleFlow.cart, cart)) {
      consoleFlow.eject();
    }
  }

  const screenControls = createLocalScreenControls({
    screens: localScreens,
    // Made below; nothing here is reached before it is.
    get scene() {
      return lobbyScene;
    },
    agent,
    peer: () => peer,
    bridge: {
      video: () => aiLink.video,
      start: (id) => aiLink.startVideo(id),
      stop: (id) => aiLink.stopVideo(id),
      pointer: (id, event) => aiLink.videoPointer(id, event),
      keyboard: (id, input) => aiLink.videoKeyboard(id, input),
      agentOn: () => aiOn,
      storedMouse: readStored(FORWARDED_MOUSE_KEY),
      storeMouse: (value) => writeStored(FORWARDED_MOUSE_KEY, value),
    },
    helperConnects: () => getHelperPlan().connect,
    syncHelper: () => syncAgentConnection(),
    status: (text) => setStatus(text),
    sink: screenSink,
    // A forwarded screen of the build before this one is asked for again.
    resume: handed.flatMap((s) => (s.sourceId === undefined ? [] : [s.sourceId])),
    page: { share: btnShare, list: screenList, bridgeRow: aiVideo, bridgeList: aiVideoList, gone: () => handedOver },
  });
  const { forwarded } = screenControls;

  let pointerHit: ScreenHit | null = null;
  let pointerDirty = false;
  let lastPointerTxMs = 0;

  function flushPointer(nowMs: number, force = false): void {
    if (!pointerDirty || (!force && nowMs - lastPointerTxMs < 33)) return;
    pointerDirty = false;
    lastPointerTxMs = nowMs;
    const hit = pointerHit;
    peer?.sendControl({
      type: 'pointer',
      peer_id: localPeerId,
      visible: hit !== null,
      u: hit?.u ?? 0,
      v: hit?.v ?? 0,
      screen_owner_peer_id: hit?.screen === 'local' ? localPeerId : remotePeerId,
      // A friend's one screen from an older build has no id of its own.
      ...(hit?.id ? { screen_id: hit.id } : {}),
    });
    // Never warp the physical mouse while merely hovering in flatscreen 2D Chrome.
    if (hit && (lobbyScene.inVR || lobbyScene.isFlatDraggingScreen)) {
      screenControls.input(hit, { action: 'move' });
    }
  }

  // A live update replaces the page markup, so this build always renders into the canvas it found.
  const lobbyScene = new LobbyScene(canvas, {
    onFrame: (dtSec, nowMs) => tick(dtSec, nowMs),
    onFrameDone: (timeMs, cpuMs, refreshHz) => monitor.frame(timeMs, cpuMs, refreshHz),
    onXRVisibilityChange: (vis) => {
      setStatus(`WebXR visibility: ${vis} (session & WebRTC kept alive)`);
      // Buttons are not reported while SteamVR's own menu is in front, so a release would be missed.
      if (vis !== 'visible') cancelTalk('VR was interrupted');
    },
    onXRSessionChange: (active) => {
      btnEnterVR.textContent = active ? 'Exit VR' : 'Enter VR';
      btnEnterVR.classList.toggle('active', active);
      if (active) setXrBanner(null);
      else {
        lastRmsPct = -1;
        lastDriverMode = '';
        lastTelemetryHtml = '';
      }
      cancelTalk(active ? 'VR started' : 'VR ended');
      // Behind the headset nobody looks at the page; what the panel does there has to be seen in the room.
      if (active) aiAskToShow = askKey(aiLink.hostedAgent);
      syncAiPanel();
    },
    onXRReset: () => {
      setStatus('Height and seat recalibrated');
    },
    onXRStatus: (msg, level) => {
      setStatus(msg);
      setXrBanner(msg, level);
    },
    onScreenPointer: (hit) => {
      if (hit?.screen === 'local' && pinned.has(hit.id)) pinned.point(hit.id, hit.u, hit.v);
      else pinned.point(null);
      const visibilityChanged = (hit === null) !== (pointerHit === null);
      pointerHit = hit;
      pointerDirty = true;
      if (hit?.screen === 'local') screenControls.focus(hit.id);
      if (visibilityChanged) flushPointer(performance.now(), true);
    },
    onScreenButton: (hit, button, down) => {
      // A panel of the wrist menu: pressed here, not on a computer.
      if (hit.screen === 'local' && pinned.has(hit.id)) {
        if (button === 'left') pinned.button(hit.id, hit.u, hit.v, down);
        return;
      }
      if (down && hit.screen === 'local') {
        screenControls.focus(hit.id);
        dictation.screenTouched();
      }
      screenControls.input(hit, { action: down ? 'down' : 'up', button });
    },
    onScreenScroll: (hit, dy) => {
      if (hit.screen === 'local' && pinned.has(hit.id)) return pinned.scroll(hit.id, dy);
      if (hit.screen === 'local') dictation.screenTouched();
      screenControls.input(hit, { action: 'scroll', dy });
    },
    onScreenPlaced: (id, placement, done) => screenControls.placed(id, placement, done),
    onScreenControl: (id, control) => { screenControls.control(id, control); if (control === 'share' && pinned.has(id)) pinned.repaint(id); },
    onWristMenu: (target) => pressWristMenu(target),
    onTalkButton: (side, down, aimed) => {
      if (down) talkAim = aimed;
      if (!down) agentTalk.release(`vr-${side}`);
      // Players who do not use an agent press this button too, and need not hear about it.
      else if (aiOn) void agentTalk.press(`vr-${side}`);
    },
  });

  function pressWristMenu(target: MenuTarget): void {
      if (target.startsWith('pull:')) pullPanel(target.slice('pull:'.length), lobbyScene.wristMenuPoint());
      else if (target === 'game_table') toggleGameTable();
      else if (target === 'agent_voices') setVoices(!voicesOn);
      else if (target === 'load_games') void loadGames();
      else if (target === 'update_helper') void updateHelper();
      else if (target === 'talk_to_agent') agentTalk.toggle('menu');
      else if (target === 'agent_picture') requestPicture.press();
      else if (target === 'dictation_undo') dictation.undo();
      else if (target === 'dictation_clear') dictation.clear();
      else if (target === 'agent_target') cycleAiTarget();
      else if (target === 'agent_chat') toggleChatPanel();
      else if (target === 'agent_panel') toggleAiPanel();
      else if (target === 'mouse_control') forwarded.toggleMouse();
      else if (target === 'comfort_recenter') btnRecenter.click();
      else if (target === 'comfort_reset' || target.startsWith('setting:')) comfort.choose(target);
      else if (target.startsWith('try:')) roomUi.example(target.slice('try:'.length) as Example);
      else if (target === 'diag_report' || target === 'diag_audio' || target === 'diag_reset') monitor.press(target);
      else if (target.startsWith('screen_source:')) forwarded.toggleSource(target.slice('screen_source:'.length));
      else if (target.startsWith('provider:')) aiHosted.onSelectProvider(target.slice('provider:'.length));
      else if (target.startsWith('model:')) aiHosted.onSetConfig('model', target.slice('model:'.length));
      else if (target.startsWith('effort:')) aiHosted.onSetConfig('effort', target.slice('effort:'.length));
      else if (target.startsWith('saved_game:')) toggleSavedGame(Number(target.slice('saved_game:'.length)));
      else changeBackdrop(target.slice('background:'.length));
  }

  // --- Panels pulled into the room, which show what the wrist menu shows ---
  let menuState: MenuState | null = null;
  const MENU_TITLES: Record<MenuView, string> = { menu: 'Wrist menu', games: 'Custom games', backgrounds: 'Background', agent: 'Agent', screen: 'Screens', diagnostics: 'Diagnostics', settings: 'Settings', try: 'Try things' };

  const pinned = createPinnedPanels({
    screens: localScreens,
    changed: () => screenControls.render(),
    source: (view) => (view === 'hosted' ? hostedPanelSource() : view in MENU_TITLES ? menuPanelSource(view as MenuView) : null),
    needsKeepalive: (id) => peer?.connectionState === 'connected' && localScreens.prefs(id).shared,
    read: () => readStored(PINNED_KEY),
    store: (value) => writeStored(PINNED_KEY, value),
  });

  function menuPanelSource(view: MenuView): PanelSource {
    const menu = new WristMenu(
      lobbyScene.backdropId,
      lobbyScene.thumbnails,
      (target) => (target.startsWith('drawer:') ? standBeside(target.slice('drawer:'.length)) : pressWristMenu(target)),
      false,
    );
    return {
      title: MENU_TITLES[view],
      canvas: menu.picture,
      area: viewRect(view),
      render: () => {
        if (menuState) menu.setState(menuState);
        menu.setSelected(lobbyScene.backdropId);
        return menu.renderView(view);
      },
      point: (at) => menu.pointAtView(view, at),
      down: () => menu.press(),
      up: () => {},
      dispose: () => menu.dispose(),
    };
  }

  function hostedPanelSource(): PanelSource | null {
    const canvas = aiPanel.flatCanvas;
    if (!canvas) return null;
    aiPanel.mirrored = true;
    let painted = -1;
    let aimed = false;
    return {
      title: 'Agent panel',
      canvas,
      render: () => {
        aiPanel.update();
        const changed = painted !== aiPanel.paints;
        painted = aiPanel.paints;
        return changed;
      },
      point: (at) => {
        // Only its own pointer is taken off: the page may have one on the same panel.
        if (at) aiPanel.aimUv({ x: at.u, y: 1 - at.v });
        else if (aimed) aiPanel.clearAim();
        aimed = at !== null;
      },
      down: () => void aiPanel.press(),
      up: () => aiPanel.release(),
      scroll: (dy) => aiPanel.scroll(dy * 100),
      dispose: () => (aiPanel.mirrored = false),
    };
  }

  /** Stands `view` at `at`, facing the player, for the press that pulled it to carry. */
  function pullPanel(view: string, at: Vector3 | null): boolean {
    if (!at) return false;
    const pos = at.toArray();
    // Upright, as a screen that is moved stays; its bar has the buttons that tilt it.
    const { yaw } = facingHead(pos, lobbyScene.getListenerPose().pos.toArray());
    const id = pinned.pin(view, { pos, yaw, pitch: 0, size: panelWidth(view) });
    if (id) lobbyScene.pullScreen(id);
    else setStatus('No room for another panel: close a screen first');
    return id !== null;
  }

  function standBeside(view: string): void { // To the right of the menu in the room, or gone.
    if (pinned.has(panelScreenId(view))) return screenControls.control(panelScreenId(view), 'close');
    const menu = lobbyScene.screens.placementOf('local', panelScreenId('menu'));
    if (!menu) return;
    const size = panelWidth(view);
    const away = (menu.size + size) / 2 + 0.04;
    const pos: [number, number, number] = [menu.pos[0] + Math.cos(menu.yaw) * away, menu.pos[1], menu.pos[2] - Math.sin(menu.yaw) * away];
    pinned.pin(view, { ...menu, pos, size });
  }

  const comfort = comfortStore(readStored(COMFORT_KEY), (settings) => {
    lobbyScene.setComfort(settings);
    voiceEngine.setVolume(Number(settings.voice) / 100);
    writeStored(COMFORT_KEY, JSON.stringify(settings));
  });

  for (const def of BACKDROPS) backdropSelect.append(new Option(def.name, def.id));

  /** Shows a background and remembers it here; false when this build does not know it. */
  function showBackdrop(id: string): boolean {
    if (!lobbyScene.setBackdrop(id)) return false;
    backdropSelect.value = id;
    writeStored(BACKDROP_KEY, id);
    return true;
  }

  /** This player picked a background: it changes for the friend too. */
  function changeBackdrop(id: string): void {
    if (showBackdrop(id)) peer?.sendControl({ type: 'backdrop_change', backdrop: id });
  }

  backdropSelect.onchange = () => {
    changeBackdrop(backdropSelect.value);
    // Give the keyboard back to walking; WASD would otherwise jump through the list.
    backdropSelect.blur();
  };
  if (!showBackdrop(handoff?.state.backdrop ?? readStored(BACKDROP_KEY))) showBackdrop(DEFAULT_BACKDROP_ID);

  lobbyScene.scene.add(remoteAvatar.object);

  const gameDesk = new GameDesk({
    onCartridge: (cart, state, hand) => {
      onCartridgeMoved(cart, state, true, true);
      peer?.sendControl({
        type: 'cartridge',
        peer_id: localPeerId,
        owner_peer_id: cart.owner,
        app_id: cart.appId,
        state,
        ...(hand ? { hand } : {}),
        ...(state === 'console' ? { launch: true } : {}),
      });
    },
  });
  lobbyScene.scene.add(gameDesk.group);

  // Anything in the room can be moved by its handle, and stays there for both players (place/).
  const room = createRoomPlacements({
    storage: { getItem: readStored, setItem: writeStored },
    scene: lobbyScene,
    desk: gameDesk,
    deskShown: () => gameTableOn,
    board: () => changes.board,
    summaryBoard: () => changes.summaryBoard,
    localPeerId: () => localPeerId,
    world: () => world,
    onGrab: (id) => actors.taken(id),
    send: (msg) => peer?.sendControl(msg),
  });

  // --- Agent world: the objects the players' AI agents build in the room (docs/AGENT-WORLD.md) ---

  let engineStatus: WorldRuntimeStatus = { state: 'loading', engine: '' };
  /** Told once per session: status messages are for news, and an agent may add things all evening. */
  let friendAdded = handoff?.state.world?.friendAdded ?? false;
  /** Set when the previous build's world could not be taken over although the friend has one. */
  let worldLost = false;
  /** Engines that are registered but would not load here (a failed download, say). */
  const failedEngines = new Set<string>();
  const availableEngines = (): string[] => listPhysicsEngines().filter((engine) => !failedEngines.has(engine));

  // Assets: models, textures and sounds that entities refer to by hash (world/assets/).
  const aiAssetsLine = $<HTMLSpanElement>('ai-assets');
  const assetCache = createAssetCache({ storage: () => indexedDbStorage() });
  assetCache.adopt(handoff?.state.worldAssets?.unsaved ?? []);
  for (const hash of handoff?.state.worldAssets?.uploaded ?? []) assetCache.uploaded.add(hash);

  function renderAiAssets(): void {
    if (handedOver || !(world as World | undefined)) return;
    const { count, bytes, pending } = world.media.assets.summary();
    aiAssetsLine.classList.toggle('hidden', count === 0);
    const size = bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    aiAssetsLine.textContent =
      `${count} asset${count === 1 ? '' : 's'}, ${size}${pending ? ` (${pending} not here yet)` : ''}`;
  }

  // Its callbacks already run while it is being made, so it cannot be declared by its first value.
  let world!: World;
  world = resumeWorld();

  function createWorld(): World {
    const peerId = localPeerId;
    const store = createWorldStore({
      localPeerId: peerId,
      engines: availableEngines,
      send: (msg) => peer?.sendWorld(msg),
      joinEvents: () => media.sounds.joinEvents(),
    });
    const media: WorldMedia = createWorldMedia({
      store,
      positionOf: (id) => view.objectFor(id)?.position ?? null,
      cache: assetCache,
      peer: () => peer,
      graphics: lobbyScene.graphics,
      audio: () => voiceEngine.audioContext,
      changed: renderAiAssets,
    });
    const view: WorldView = new WorldView({ store, profile: lobbyScene.graphics, assets: media.visuals });
    lobbyScene.scene.add(view.group);
    const runtime = createWorldRuntime({
      store,
      localPeerId: peerId,
      view,
      encodeStates: (packet) => encodeBodyStatePackets(packet.peer_id, packet.seq, packet.bodies),
      sendState: (bytes) => peer?.sendWorldState(bytes),
      // A friend without a world is sent nothing.
      canSend: () => peerEngines(store) !== null,
      peerEngines: () => peerEngines(store),
      status: (status) => {
        engineStatus = status;
        renderAiWorld();
        // The friend's side simulates what this one cannot, and hands it back if the engine loads later.
        const failed = status.state === 'unavailable';
        if (status.state !== 'loading' && failedEngines.has(status.engine) !== failed) {
          if (failed) failedEngines.add(status.engine);
          else failedEngines.delete(status.engine);
          announceEngines(store);
        }
        if (status.state === 'unavailable') {
          console.warn(`[world] Physics engine "${status.engine}" is not available here:`, status.message);
        }
      },
    });
    const interact = new WorldInteract({ store, runtime, view, onGrab: (id) => actors.taken(id) });
    store.subscribe(onWorldChange);
    room.watch(store, peerId);
    return { store, view, runtime, interact, media };
  }

  function disposeWorld(old: World): void {
    old.runtime.dispose();
    old.view.dispose();
    old.media.dispose();
  }

  /** The world of the build before this one, or an empty one. */
  function resumeWorld(): World {
    const saved = handoff?.state.world;
    const next = createWorld();
    if (saved) {
      try {
        restoreWorld(next.store, saved.store);
        next.runtime.restore(saved.runtime);
        return next;
      } catch (err) {
        console.error('[vr-lobby] Could not take over the world; starting with an empty one:', err);
        disposeWorld(next);
      }
    }
    // The hello went out on the old channel, and nobody says it twice: only a new connection syncs.
    worldLost = Boolean(handoff?.peer?.worldDc);
    return saved ? createWorld() : next;
  }

  /**
   * This player turned out to be the guest (or the host again), which decides the network ids and
   * owners of what they make: carries what is in the room over to a world made for that side.
   */
  function rebuildWorld(): void {
    const old = world;
    room.arranger.releaseAll();
    old.interact.releaseAll();
    const entities = [...old.store.entities()];
    const { physics } = old.store;
    const motion = old.runtime.snapshot();
    const sounds = old.media.sounds.snapshot();
    const rules = rulesHost.snapshot();
    rulesHost.dispose();
    closeAiLink();
    disposeWorld(old);
    world = createWorld();
    try {
      world.store.setPhysics(physics);
    } catch (err) {
      console.warn('[world] Kept the default physics:', err);
    }
    for (const { nid: _nid, creator: _creator, owner: _owner, ...spec } of entities) {
      try {
        world.store.spawn(structuredClone(spec) as EntitySpec);
      } catch (err) {
        console.warn(`[world] Could not carry over "${spec.id}":`, err);
      }
    }
    world.runtime.restore(motion);
    world.media.sounds.restore(sounds);
    setInteractable();
    rulesHost = createRules(rules);
    aiLink = createAiLink();
    syncAiLink();
    renderAiWorld();
  }

  function onWorldChange(change: WorldChange): void {
    if (change.kind === 'owner' || change.kind === 'update' || change.kind === 'event') return;
    renderAiWorld();
    // What the friend's side sends on joining may include things this player made earlier.
    if (change.kind === 'spawn' && change.remote && change.entity.creator !== localPeerId && !friendAdded) {
      friendAdded = true;
      setStatus(`${remoteDisplayName} added objects to the room`);
    }
  }

  /** The table while it is there, and whatever the agents made: both can be pointed at and grabbed. */
  function setInteractable(): void {
    lobbyScene.interactable = gameTableOn ? combineInteractables(room.arranger, gameDesk, world.interact) : combineInteractables(room.arranger, world.interact);
  }

  function isHoldingWorldObject(): boolean {
    return (['left', 'right', 'flat'] as const).some((source) => world.interact.isHolding(source));
  }

  // --- The player's own AI agent, through the lobby bridge. Not the desktop helper (`agent`). ---

  const handedPairing = handoff?.state.aiAgent?.pairing;
  // Ignore a handed-over pairing whose URL path is not the current v2 page socket.
  let aiPairing: AgentPairing | null = handedPairing && isCurrentPairing(handedPairing) ? handedPairing : loadAgentPairing(aiStorage());
  let aiOn = handoff?.state.aiAgent?.on ?? readStored(AI_AGENT_ON_KEY) === '1';
  /** Another tab took the bridge over; it says so only by closing the connection. */
  let aiReplaced = false;
  /** The link is being closed from here, for good or to make another. */
  let aiClosing = false;
  let aiRequestFocusMs = -Infinity;
  let captionTimer = 0;
  const captionPanel = new CaptionPanel(lobbyScene.graphics);
  lobbyScene.scene.add(captionPanel.group);
  // Windows, ready-made objects and notices in the room; what an agent's window asks goes to that agent.
  const roomUi = createRoomUi(lobbyScene, () => world.store, (text, to) => aiLink.sendRequest(text, to ? { to } : {}));
  roomNote = roomUi.note;
  /** The one agent the player talks to; null for whichever agent asks first. The name is for when it has left. */
  let aiTarget: AgentRef | null = handoff?.state.aiAgent?.target ?? null;
  const chatPanel = new ChatWindows(lobbyScene.graphics, {
    // Pressing a window makes its conversation the one that is talked to; it goes on with what it is doing.
    onSelect: (key) => {
      if (key && key !== aiLink.sessions?.front) aiLink.frontConvo(key);
    },
    // The Claude desktop app goes on with it; the bridge says what came of that, and when it is back.
    onDesktop: (key) => void aiLink.desktopConvo(key),
    onEmbody: (key) => callBody(key),
    onAllClosed: () => undefined,
  });
  lobbyScene.scene.add(chatPanel.group);

  // --- Puppets, and the agents whose body one is (world/actors.ts, docs/EMBODIED-AGENTS.md) ---

  // Like everything of the world: only to a friend who has said hello.
  const sendActor = (message: WorldActorMessage): void => {
    if (peerEngines(world.store) !== null) peer?.sendWorld(message);
  };
  const actors = new Actors({
    send: sendActor,
    onChange: () => {
      renderAiChat();
      renderAiWorld();
    },
    // Hands take things as a player's do (world/worldInteract.ts): the same claim, the same events, with the puppet named.
    world: {
      thing: (id) => {
        const entity = world.store.get(id);
        if (!entity) return null;
        const inPlayersHand = world.interact.holdsEntity(id);
        // What can be caught: what physics moves, in nobody's hand on either side.
        const free = entity.body?.type === 'dynamic' && !inPlayersHand && !world.runtime.isHeld(id) && !world.runtime.isPeerHeld(id);
        return { pos: entity.pos, rot: entity.rot, grabbable: entity.grabbable === true, inPlayersHand, free };
      },
      tagged: (tag) => [...world.store.entities()].filter((e) => e.tags?.includes(tag)).map((e) => e.id),
      grab: (id) => world.runtime.grab(id),
      moveHeld: (id, pos, rot) => world.runtime.moveHeld(id, pos, rot),
      release: (id, linvel, angvel) => world.runtime.release(id, linvel, angvel),
      isHeld: (id) => world.runtime.isHeld(id),
      emit: (name, id, puppet, v, caught) =>
        world.store.emit({ name, id, peer_id: localPeerId, data: { puppet, ...(v ? { vx: v[0], vy: v[1], vz: v[2] } : {}), ...(caught ? { caught: true } : {}) } }, true),
      gravity: () => Math.max(0, -world.store.physics.gravity[1]),
    },
  });
  /** What puppets perceive (world/senses.ts). */
  const senses = new Senses();
  function* sensedThings(): Generator<SensedThing> {
    const inPuppetsHand = new Map<string, string>();
    for (const { id } of actors.list()) for (const entity of Object.values(actors.holding(id))) inPuppetsHand.set(entity, id);
    for (const e of world.store.entities()) {
      const puppet = inPuppetsHand.get(e.id);
      const held_by: Holder | undefined =
        puppet !== undefined ? { puppet } : world.interact.holdsEntity(e.id) ? { player: 'mine' } : world.runtime.isPeerHeld(e.id) ? { player: 'friend' } : undefined;
      yield { id: e.id, pos: e.pos, ...(e.tags ? { tags: e.tags } : {}), grabbable: e.grabbable === true, dynamic: e.body?.type === 'dynamic', ...(held_by ? { held_by } : {}) };
    }
  }

  /** What a puppet of this side perceives: things, players and puppets, each with how far and how far to the side. */
  async function sensePuppet(id: string, question: SenseQuestion): Promise<Record<string, unknown>> {
    if (!actors.has(id)) throw new WorldError('not_found', `there is no puppet "${id}" of this player's`);
    const radius = radiusOf(question);
    await senses.ready();
    const actor = actors.get(id);
    if (!actor) throw new WorldError('not_found', `the puppet "${id}" was removed`);
    const holding = actors.holding(id);
    const face = facing(actor.rot);
    const players = describePlayers() as { local: { name: string; head: AgentPose }; remote: { name: string; head: AgentPose } | null };
    const from = (pos: readonly number[]): Sight => sight(actor.pos, face, pos);
    return {
      id,
      ...agentPose(actor.pos, actor.rot),
      facing: agentPose(face, []).pos,
      ...(Object.keys(holding).length > 0 ? { holding } : {}),
      ...senses.things(
        { pos: actor.pos, rot: actor.rot, shoulders: shoulders(actor.pos), reach: HAND_REACH_M, holding: Object.values(holding), things: sensedThings(), gravity: Math.max(0, -world.store.physics.gravity[1]) },
        question,
      ),
      players: [
        { player: 'mine', name: players.local.name, pos: players.local.head.pos, ...from(players.local.head.pos) },
        ...(players.remote ? [{ player: 'friend', name: players.remote.name, pos: players.remote.head.pos, ...from(players.remote.head.pos) }] : []),
      ],
      puppets: actors
        .shown()
        .filter(({ actor: other, own }) => !(own && other.id === id))
        .map(({ actor: other, own }) => ({ id: other.id, name: other.name, owner: own ? 'mine' : 'friend', pos: agentPose(other.pos, []).pos, ...(other.agent ? { agent: true } : {}), ...from(other.pos) }))
        .filter((other) => other.dist <= radius)
        .sort((a, b) => a.dist - b.dist),
    };
  }

  /**
   * Every agent the player can talk to has a puppet that is its body, made and taken away here as sessions come and
   * go (world/agentBodies.ts): an agent's id, or the key of a conversation of the hosted agent, to the puppet's id.
   * A puppet knows nothing of this.
   */
  // After a live update the puppets are put back as they were (the friend's too), at the first frame.
  const agentBodies = new AgentBodies({ actors, around: bodySurroundings, seat: () => localPeerId, update: handoff ? { handed: handoff.state.aiAgent, send: sendActor, receive: (m: unknown) => actors.handleMessage(m) } : undefined });
  const talkableNow = (): Talkable[] => talkables(aiLink.agentList, aiLink.sessions, aiLink.hostedAgent?.status);

  /** The room as a new body finds it: it stands beside its player, on the side away from the friend's seat. */
  function bodySurroundings(): Surroundings {
    const players = describePlayers() as { local: { head: AgentPose }; remote: { head: AgentPose } | null };
    const inRoom = (seat: number, pos: [number, number, number]): number[] => spatialTemplate.toWorldPose(seat, pos, [0, 0, 0, 1]).position;
    return surroundingsOf(localPeerId, inRoom, [players.local.head.pos, ...(players.remote ? [players.remote.head.pos] : [])], actors.shown().map(({ actor }) => actor.pos));
  }

  /** How the talk button finds whom it is for: by the puppet that is faced, or from the wrist's list (world/talkAim.ts). */
  let talkPick: TalkPick = readTalkPick(readStored(TALK_PICK_KEY));
  /** Whom the talk that is held, or was held last, is for, and how that was found: what the indicator says. */
  let talkHeard: { name: string; how: TalkChoice['kind'] } | null = null;
  /** The body that hears the talk that is held now, lit for as long. */
  let talkHeardBody: string | null = null;

  /** The agent that gets what is said next without a new choice: the `Talkable` key, or null for whichever asks first. */
  const talkKey = (): string | null => talkKeyOf(aiTarget?.id, frontKey(), talkableNow());

  /** Makes this one the agent that is talked to, as choosing it from the list or pressing its window does. */
  function talkTo(key: string): Talkable | null {
    const chosen = talkableNow().find((t) => t.key === key);
    if (chosen && (chosen.to ? aiTarget?.id !== chosen.to.id : aiTarget !== null)) setAiTarget(chosen.to ?? null);
    if (chosen?.convo !== undefined) selectConvo(chosen.convo);
    return chosen ?? null;
  }

  /** Whom a press of the talk control would be for now. Facing counts in VR; on the page there is a list. */
  function talkChoice(): TalkChoice {
    const { pos, forward } = lobbyScene.getListenerPose();
    return talkChoiceOf(talkPick, lobbyScene.inVR ? { head: pos.toArray(), forward: forward.toArray() } : null, actors.shown(), actorView.aimedId, (puppet) => agentBodies.keyOf(puppet));
  }

  /** Pressing a body says "this one", as pressing its window does, and brings the window back beside it. */
  const actorView = new ActorView((puppet) => {
    const key = agentBodies.keyOf(puppet);
    if (key === undefined || !talkTo(key)) return false;
    if (!chatPanel.visible) toggleChatPanel();
    chatPanel.setAway(chatViews().some((v) => v.key === key) ? key : '', false);
    return true;
  });
  lobbyScene.scene.add(actorView.group);
  /** What the build that takes over in a live update gets: the agents' bodies and the friend's puppets. The player's other puppets are lost. */
  let puppetsHanded: { bodies: BodyRecord[]; theirs: WorldActor[] } | undefined;
  cleanups.push(() => {
    puppetsHanded = { bodies: agentBodies.snapshot(), theirs: actors.shown().flatMap(({ actor, own }) => (own ? [] : [actor])) };
    // The friend is told that the other puppets are gone. The bodies stay as they are for them: the next build has them again.
    for (const { id } of actors.list()) if (agentBodies.keyOf(id) === undefined) actors.remove(id);
    actors.dispose();
    actorView.dispose();
  });

  /** The conversation the player talks to: the one whose window says so. */
  function frontKey(): string {
    return frontOf(aiLink.sessions);
  }

  const selectConvo = (key: string): void => { if (key && key !== aiLink.sessions?.front) aiLink.frontConvo(key); };

  /**
   * Calls the body of a window's agent to where the window stands, or a step in front of the player, and puts the
   * window away: the body stands in for it, and brings it back when it is pressed. `windowKey`: '' for the one
   * window of all agents, which means the agent that is talked to.
   */
  function callBody(windowKey: string): void {
    const puppet = agentBodies.bodyOf(windowKey || talkKey() || '');
    if (puppet === undefined) return setStatus('That agent has no puppet in the room yet');
    const at = chatPanel.poseOf(windowKey);
    // No window: a good step ahead, at the height of the player's eyes.
    const { place, face } = calledTo(lobbyScene.getListenerPose(), at?.pos);
    // At 1.5 m/s, and turned to where the player was once it is there, unless it was sent elsewhere meanwhile or is gone.
    void actors.moveTo(puppet, place, 1.5).then((moved) => moved.arrived && actors.has(puppet) && actors.lookAt(puppet, face), () => undefined);
    if (at) chatPanel.setAway(windowKey, true);
  }

  /** The body of the agent an op comes from, if it has one: `convo` and `by` say who that is (world/agentBodies.ts). */
  const bodyOf = (args: Record<string, unknown>): string | undefined => bodyOfCaller(callerOf(args), agentBodies, frontKey(), talkableNow(), aiTarget?.id);

  /** What agents say, aloud: the bridge makes the sound, and it comes from the agent's body (world/agentVoice.ts). */
  const agentVoice = new AgentVoice({
    context: () => voiceEngine.audioContext,
    headOf: (speaker) => {
      // The friend's puppets speak under `their:<id>`, this side's agents under their conversation's key or their id.
      const theirs = speaker.startsWith(THEIR_VOICE);
      const actor = theirs
        ? actors.shown().find(({ actor: a, own }) => !own && a.id === speaker.slice(THEIR_VOICE.length))?.actor
        : actors.get(bodyOf({ convo: speaker, by: speaker }) ?? '');
      // A voice is never heard inside the listener's head. One without a body (it has just joined, or the room is
      // full of puppets) comes from where its body would stand, beside its player; the friend's from the friend.
      const [x, y, z] = actor?.pos ?? (theirs ? (remoteHeadPose?.position ?? spatialTemplate.toWorldPose(remotePeerId === 0 ? 0 : 1, [0, 0, 0], [0, 0, 0, 1]).position) : freeSpot(bodySurroundings()));
      return { x, y, z };
    },
    gaze: () => lobbyScene.getListenerPose(),
    hrtf: lobbyScene.graphics.id !== 'steam-frame',
  });
  const THEIR_VOICE = 'their:';

  /** Whether this player hears puppets' voices: their own agents' and the friend's. Muted until they turn it on. */
  let voicesOn = readStored(AGENT_VOICES_KEY) === '1';
  /** What a puppet of one player says, for the other to hear (world/voiceShare.ts). */
  const voiceShare = new VoiceShare({
    send: (message) => {
      if (peerEngines(world.store) !== null) peer?.sendWorld(message);
    },
    hears: () => voicesOn,
    play: (actor, bytes) => {
      void voiceEngine.ensureContext().catch(() => undefined);
      // A sound the browser cannot play is the friend's bridge's to put right.
      void agentVoice.speak(`${THEIR_VOICE}${actor}`, bytes).catch(() => undefined);
    },
  });
  function setVoices(on: boolean): void {
    voicesOn = on;
    writeStored(AGENT_VOICES_KEY, on ? '1' : '0');
    btnAgentVoices.textContent = on ? 'Agent Voices: On' : 'Agent Voices: Muted';
    btnAgentVoices.classList.toggle('active', on);
    if (!on) agentVoice.stop();
    voiceShare.hearsChanged();
  }
  btnAgentVoices.onclick = () => setVoices(!voicesOn);
  setVoices(voicesOn);

  /** The bridge sends the sound of what an agent just said. */
  async function speakOp(args: Record<string, unknown>): Promise<unknown> {
    const b64 = typeof args.audio_b64 === 'string' ? args.audio_b64 : '';
    // Four characters hold three bytes.
    if (!b64 || b64.length > Math.ceil(VOICE_MAX_BYTES / 3) * 4 + 4) throw new WorldError('invalid', `audio_b64 has to be 1 to ${VOICE_MAX_BYTES} bytes of sound`);
    let bytes: Uint8Array;
    try {
      bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    } catch {
      throw new WorldError('invalid', 'audio_b64 is not base64');
    }
    const caller = callerOf(args);
    // Whose voice it is: the conversation of the hosted agent, or else the agent, whose body it comes from.
    const convo = caller.convo ?? caller.by ?? '';
    // What a body says, the friend may hear too, from that body: only if they listen, and only a body.
    const body = bodyOf(args);
    const shared = body !== undefined && actors.has(body) && voiceShare.share(body, bytes);
    if (!voicesOn) return { muted: true, shared };
    // The player may not have touched the page yet: the sound waits in a context that is not running.
    void voiceEngine.ensureContext().catch(() => undefined);
    return { ...(await agentVoice.speak(convo, bytes)), shared };
  }

  /** The puppet an op is about: the one it names, or else its agent's own body. */
  function puppetOf(args: Record<string, unknown>, named: unknown = args.id): string {
    if (typeof named === 'string') return named;
    const body = bodyOf(args);
    if (body === undefined) {
      throw new WorldError('unavailable', 'you have no body in the room, and named no puppet: give the id of one (puppet_list) or make one with puppet_spawn. The room gives every agent a body by itself; yours is missing because there are too many puppets, or because you only just joined');
    }
    return body;
  }

  /** The body of the agent the player speaks to looks at them while they hold the button (world/eyeContact.ts). */
  const eyeContact = new EyeContact(actors);

  /** Every agent that can be talked to has its body, named after it; one whose session has ended loses it. Once a frame. */
  function syncBodies(): void {
    if (!aiOn || aiLink.state === 'off' || aiLink.state === 'unauthorized') return agentBodies.clear();
    // While the bridge is away for a moment nothing is known of the sessions: the bodies wait.
    agentBodies.sync(aiLink.state === 'connected' ? talkableNow() : null, performance.now());
    // The one that would be addressed if the talk control were pressed now is lit, so that the player knows before.
    const choice = lobbyScene.inVR && agentTalk.state === 'idle' ? talkChoice() : null;
    actorView.setHeard(talkHeardBody ?? (choice?.kind === 'faced' ? (agentBodies.bodyOf(choice.key) ?? null) : null), talkHeardBody !== null);
  }

  function describePuppet(actor: WorldActor): Record<string, unknown> {
    const holding = actors.holding(actor.id);
    return {
      id: actor.id,
      name: actor.name,
      ...agentPose(actor.pos, actor.rot),
      state: actor.state,
      ...(actor.agent ? { agent: true } : {}),
      ...(Object.keys(holding).length > 0 ? { holding } : {}),
      ...(actors.catchOf(actor.id) ? { catches: actors.catchOf(actor.id) } : {}),
    };
  }

  /** Where a puppet is to look: a point, an entity, or a player's head. */
  function lookTarget(args: Record<string, unknown>): unknown {
    if (typeof args.entity === 'string') {
      const entity = world.store.get(args.entity);
      if (!entity) throw new WorldError('not_found', `there is no entity "${args.entity}"`);
      return entity.pos;
    }
    if (args.player === 'mine' || args.player === 'friend') {
      const players = describePlayers() as { local: { head: AgentPose }; remote: { head: AgentPose } | null };
      const head = args.player === 'mine' ? players.local.head : players.remote?.head;
      if (!head) throw new WorldError('unavailable', 'the friend is not in the room');
      return head.pos;
    }
    return args.at;
  }

  function removePuppet(id: unknown): { removed: string } {
    const actor = typeof id === 'string' ? actors.get(id) : null;
    if (!actor) throw new WorldError('not_found', `there is no puppet ${JSON.stringify(id)} of this player's`);
    if (actor.agent) throw new WorldError('invalid', `"${actor.id}" is an agent's body: only the player takes that away`);
    actors.remove(actor.id);
    return { removed: actor.id };
  }

  const puppetSpec = (args: Record<string, unknown>): PuppetSpec => ({
    ...(args.id === undefined ? {} : { id: args.id as string }),
    ...(typeof args.name === 'string' ? { name: args.name } : {}),
    pos: args.pos,
    ...(args.look_at === undefined ? {} : { look_at: args.look_at }),
  });

  /** What an agent does with puppets, by the name of the op (world/agentLink.ts `PageOps`). */
  const puppetOps: Record<string, (args: Record<string, unknown>) => Promise<unknown>> = {
    puppet_list: async (args) => ({ puppets: actors.list().map(describePuppet), yours: bodyOf(args) ?? null }),
    puppet_spawn: async (args) => ({ puppet: describePuppet(actors.spawn(puppetSpec(args))) }),
    puppet_move: async (args) => {
      const id = puppetOf(args);
      const moved = await actors.moveTo(id, args.pos, args.speed ?? undefined);
      return { id, ...moved, pos: agentPose(moved.pos, []).pos };
    },
    puppet_look: async (args) => ({ puppet: describePuppet(actors.lookAt(puppetOf(args), lookTarget(args))) }),
    puppet_remove: async (args) => removePuppet(args.id),
    puppet_grab: async (args) => ({ id: puppetOf(args), ...(await actors.grab(puppetOf(args), args.entity, args.hand)) }),
    puppet_release: async (args) => ({ id: puppetOf(args), ...(await actors.release(puppetOf(args), args.hand, args.at)) }),
    puppet_throw: async (args) => {
      const id = puppetOf(args);
      const thrown = actors.throwAt(id, lookTarget(args), args.hand, args.speed ?? undefined);
      return { id, ...thrown, velocity: agentPose(thrown.velocity, []).pos };
    },
    puppet_reach: async (args) => ({ puppet: describePuppet(actors.reach(puppetOf(args), args.at, args.hand)) }),
    puppet_sense: async (args) => sensePuppet(puppetOf(args), args),
    puppet_catch: async (args) => {
      const id = puppetOf(args);
      return { id, catches: actors.setCatch(id, args.stop === true ? null : args) };
    },
  };

  /** When each conversation was last woken by a rule set, to keep that to a few times a minute. */
  const wakes = new Map<string, number[]>();
  const WAKES_A_MINUTE = 6;

  /** A rule set asks the agent whose body `puppet` is to take a turn (`world.wake`). */
  function wakeAgent(rules: string, puppet: string, text: string): { woken: string } {
    const key = agentBodies.keyOf(puppet);
    const woken = key === undefined ? undefined : talkableNow().find((t) => t.key === key);
    if (key === undefined || !woken) throw new WorldError('invalid', `the puppet "${puppet}" is not the body of one of this player's agents`);
    const now = performance.now();
    const recent = (wakes.get(key) ?? []).filter((at) => now - at < 60_000);
    if (recent.length >= WAKES_A_MINUTE) {
      throw new WorldError('limit', `an agent is woken at most ${WAKES_A_MINUTE} times a minute: wait ${Math.ceil((60_000 - (now - recent[0])) / 1000)} s`);
    }
    // An open conversation of the hosted agent by its key; any other agent by its id.
    const sent = aiLink.sendWake(text, { rules, ...(woken.convo !== undefined ? { convo: woken.convo } : woken.to ? { to: woken.to.id } : {}) });
    if (!sent) throw new WorldError('unavailable', 'the agents cannot be reached now');
    wakes.set(key, [...recent, now]);
    return { woken: puppet };
  }

  /** The same for a rule script (world/rules/scriptSet.ts), which names the puppet every time and does not wait for a move. */
  function puppetAct(op: PuppetOp, args: Record<string, unknown>): unknown {
    const id = String(args.id);
    switch (op) {
      case 'puppet_spawn':
        return describePuppet(actors.spawn(puppetSpec(args)));
      case 'puppet_move':
        void actors.moveTo(id, args.pos, args.speed ?? undefined);
        return true;
      case 'puppet_look':
        return describePuppet(actors.lookAt(id, args.at));
      case 'puppet_pose':
        return describePuppet(actors.setPose(id, args.pos, args.rot ?? undefined));
      case 'puppet_remove':
        return removePuppet(args.id).removed;
      case 'puppet_grab':
        return actors.grab(id, args.entity, args.hand);
      case 'puppet_release':
        return actors.release(id, args.hand, args.at);
      case 'puppet_throw':
        return actors.throwAt(id, args.at, args.hand, args.speed ?? undefined);
      case 'puppet_reach':
        return describePuppet(actors.reach(id, args.at, args.hand));
      case 'puppet_catch':
        return actors.setCatch(id, args.order === null ? null : (args.order as Record<string, unknown>));
      case 'puppet_sense':
        return sensePuppet(id, (args.question ?? {}) as SenseQuestion);
    }
  }
  /** The conversation windows the other player chose to show, where they put them; and the telling of ours. */
  const friendChats = new FriendChatWindows(lobbyScene.graphics);
  lobbyScene.scene.add(friendChats.group);
  const chatShare = new ChatShareSender();

  // --- The agent the bridge itself hosts, and the panel it wrote for this player (protocol/agent-ui.md) ---

  /** The question that is open now, to tell a new one from more news about the same. */
  let aiAsked: string | null = null;
  /** The same for the host's own question before auto-approve goes on. */
  let aiConfirm: string | null = null;
  /** The player pressed the switch: that question comes up where they are looking already. */
  let aiSwitchPressed = false;
  /** Its status as last shown among the agents. */
  let aiHostedStatus: string | null = null;
  /** What the player answered already: the question is on the panel and on the page. */
  let aiAnswered: string | null = null;
  /** The panel was open before a live update: it comes back where it was as soon as the bridge sends it. */
  let aiPanelBefore: PanelPlace | null = handoff?.state.aiAgent?.panel ?? null;
  /** The player asked for the hosted agent to be started again; until the bridge says how it is. */
  let aiRestarting = false;
  /** A question to bring in front of the player as soon as they are in VR. */
  let aiAskToShow: string | null = null;
  const aiReply = new LiveReply();
  const aiPanelNews = new PanelNews();
  const aiHosted = {
    onStop: () => void aiLink.cancelAgent(),
    onRestart: restartAiAgent,
    onPermission: answerAiPermission,
    onChangeAction: (action: 'keep' | 'undo') => void aiLink.resolveChange(action),
    onAutoApprove: (wish: AutoApproveWish) => {
      aiSwitchPressed = aiLink.setAutoApprove(wish) && wish.on && wish.id === undefined;
    },
    onOpenSession: (id: string | null) => void aiLink.openSession(id),
    onArchiveSession: (id: string, archived: boolean) => void aiLink.archiveSession(id, archived),
    onSelectProvider: (id: string) => {
      aiReply.clear();
      aiHostedSection.renderReply(aiReply);
      void aiLink.selectProvider(id);
    },
    onSetConfig: (kind: 'model' | 'effort', value: string) => {
      void aiLink.setAgentConfig(kind, value);
    },
  };
  const aiHostedSection = new HostedSection($('ai-hosted'), aiHosted);
  const aiPanel = new AgentPanel({
    ...aiHosted,
    onCancel: aiHosted.onStop,
    onInput: (input) => void aiLink.sendUiInput(input),
    onClose: closeAiPanel,
  });
  aiPanel.model.setClosable(false);
  lobbyScene.scene.add(aiPanel.group);
  // The agent's panel and the conversations' windows share the one pointer the scene gives to a panel.
  const changes = new DeferredChangeBoard(handoff !== null, lobbyScene.scene, {
    announce: { settings: () => ({ on: comfort.settings.announce === 'on', volume: Number(comfort.settings.announceVolume) / 100 }), audio: () => (gameVoice.paused ? null : voiceEngine.audioContext), caption: (text) => showCaption(text) },
  }, () => room.apply());
  const aiPullHandle = new PullHandle(aiPanel.mesh, () => aiPanel.visible, () => {
    if (pullPanel('hosted', aiPanel.mesh.position.clone())) closeAiPanel();
  });
  lobbyScene.scene.add(aiPullHandle.mesh);
  lobbyScene.agentPanel = new PanelStack(() => [aiPanel, aiPullHandle, chatPanel, friendChats, actorView, ...changes.panels(), roomUi.panel]);
  if (aiPanel.flatCanvas) $('ai-panel').replaceChildren(aiPanel.flatCanvas);
  cleanups.push(aiPanel.bindFlatPointer());

  function answerAiPermission(id: string, optionId: string | undefined): void {
    if (id === aiAnswered || !aiLink.answerPermission(id, optionId)) return;
    aiAnswered = id;
    aiHostedSection.answered(id);
  }

  /** Once until the bridge has news of the agent, from whichever of the two buttons. */
  function restartAiAgent(): void {
    const agent = aiLink.hostedAgent;
    if (aiRestarting || !agent || !canRestart(agent) || !aiLink.restartAgent()) return;
    aiRestarting = true;
    aiPanel.model.restartSent();
    renderAiHosted();
  }

  /** In front of the player, also when it was open somewhere else. */
  function openAiPanel(place?: PanelPlace): void {
    aiPanelBefore = null;
    const { pos, forward } = place
      ? { pos: new Vector3(...place.head), forward: new Vector3(...place.forward) }
      : lobbyScene.getListenerPose();
    aiPanel.model.setClosable(true);
    aiPanel.open(pos, forward);
    syncAiPanel();
  }

  function closeAiPanel(): void {
    aiPanel.close();
    aiPanel.model.setClosable(false);
    syncAiPanel();
  }

  function toggleAiPanel(): void {
    if (aiPanel.visible) closeAiPanel();
    else if (aiLink.hostedAgent) openAiPanel();
  }

  function setAiDrawer(open: boolean): void {
    const opening = open && aiDrawer.classList.contains('hidden');
    if (opening) aiHostedSection.shown();
    aiDrawer.classList.toggle('hidden', !open);
    // Lines that came while it was hidden could not scroll it, and it follows only from the end.
    if (opening) aiChat.scrollTop = aiChat.scrollHeight;
    syncAiPanel();
  }

  function aiPanelSeen(): boolean {
    return aiPanel.visible || aiPanel.flatShown;
  }

  /** The panel is painted for the page only while the page shows it. */
  function syncAiPanel(): void {
    if (handedOver) return;
    const shown = aiLink.hostedAgent !== null && !lobbyScene.inVR && !aiDrawer.classList.contains('hidden');
    if (shown !== aiPanel.flatShown) aiPanel.flatShown = shown;
    if (aiPanelSeen()) aiPanelNews.opened();
    btnAiPanel.textContent = aiPanel.visible ? 'Hide panel in the room' : 'Show panel in the room';
  }

  function onAiHostedAgent(): void {
    const agent = aiLink.hostedAgent;
    aiRestarting = false;
    aiPanel.model.setAgent(agent);
    if (handedOver) return;
    const ask = agent?.permission?.id ?? null;
    if (ask !== aiAnswered) aiAnswered = null;
    if (!agent) {
      aiReply.clear();
      aiHostedSection.renderReply(aiReply);
      if (aiPanel.visible) closeAiPanel();
    }
    const confirm = agent?.confirm?.id ?? null;
    const isNew = (ask !== null && ask !== aiAsked) || (confirm !== null && confirm !== aiConfirm && !aiSwitchPressed);
    if (confirm !== null) aiSwitchPressed = false;
    aiAsked = ask;
    aiConfirm = confirm;
    if (ask === null && confirm === null) aiAskToShow = null;
    renderAiHosted();
    // Whether it runs is also said where the agents are listed, and that list need not change with it.
    if (agent && agent.status !== aiHostedStatus) renderAiAgent();
    if (agent?.status !== aiHostedStatus) renderAiSessions();
    aiHostedStatus = agent?.status ?? null;
    // The one thing that opens by itself: a question that waits for the answer.
    if (isNew) {
      aiAskToShow = askKey(agent);
      if (!lobbyScene.inVR) setAiDrawer(true);
    }
    syncAiPanel();
  }

  function renderAiHosted(): void {
    if (!handedOver) aiHostedSection.render(aiLink.hostedAgent, aiLink.agentChange, aiRestarting, aiLink.providers);
  }

  btnAiPanel.onclick = toggleAiPanel;

  // --- Rule sets: what the player's agent loaded to run in this page (world/rules/) ---

  let rulesHost = createRules(handoff?.state.rules);

  function createRules(saved?: RulesSnapshot): RulesHost {
    const { store, runtime, media } = world;
    const host = createRulesHost({
      store,
      drive: (id, pos, rot) => runtime.drive(id, pos, rot),
      players: describePlayers,
      puppet: puppetAct,
      wake: wakeAgent,
      say: showCaption,
      createSandbox: createFrameSandbox,
      requireAssets: (change) => media.assets.requireKnown(change),
      peerReady: () => peerEngines(store) !== null,
      send: (msg) => peer?.sendWorld(msg),
      onChange: () => renderAiRules(host),
    });
    if (saved) host.restore(saved);
    renderAiRules(host);
    return host;
  }

  function renderAiRules(host: RulesHost): void {
    if (!handedOver) renderRulesPanel($<HTMLDivElement>('ai-rules'), host);
  }

  // Saved games: rule sets the agent asked this browser to keep (world/rules/savedGames.ts). The
  // wrist menu has a button for each, which starts or stops it without the agent.
  const savedGames = createSavedGames({
    storage: {
      getItem: (key) => window.localStorage.getItem(key),
      setItem: (key, value) => window.localStorage.setItem(key, value),
    },
    rules: () => rulesHost,
    // The world is replaced by a live update, so it is looked up at each call.
    store: { entities: () => world.store.entities(), remove: (id) => world.store.remove(id) },
    assets: {
      put: (bytes, mime) => world.media.assets.put(bytes, mime),
      read: (hash) => world.media.assets.read(hash),
      meta: (hash) => world.media.assets.meta(hash),
    },
    say: showCaption,
    onChange: () => {
      savedGamesShown = null;
    },
  });
  /** What the wrist menu shows of them in its drawer; null when it has to be worked out again. */
  let savedGamesShown: SavedGameInfo[] | null = null;
  let savedGamesShownAtMs = 0;

  /** Asked every frame, so the list is read at most a few times a second. */
  function savedGamesMenu(): SavedGameInfo[] {
    const now = performance.now();
    if (!savedGamesShown || now - savedGamesShownAtMs > 300) {
      savedGamesShown = savedGames.list();
      savedGamesShownAtMs = now;
    }
    return savedGamesShown;
  }

  function toggleSavedGame(slot: number): void {
    const game = savedGamesMenu()[slot];
    if (game) void savedGames.toggle(game.name);
  }

  // --- End of rule sets ---

  let aiLink = createAiLink();

  function aiStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> {
    return {
      getItem: (key) => window.localStorage.getItem(key),
      setItem: (key, value) => window.localStorage.setItem(key, value),
      removeItem: (key) => window.localStorage.removeItem(key),
    };
  }

  function createAiLink(): AgentLink {
    return createAgentLink({
      store: world.store,
      getPlayers: describePlayers,
      listEngines: listPhysicsEngines,
      asyncOps: { ...createAssetOps(world.store, world.media.assets), ...puppetOps, speak: speakOp, ...roomUi.ops },
      requireAssets: (change) => world.media.assets.requireKnown(change),
      onSay: showCaption,
      takeScreenshot,
      onVideo: (video) => screenControls.onBridgeVideo(video),
      rules: {
        load: (args) => savedGames.load(args),
        unload: (name) => rulesHost.unload(name),
        list: () => rulesHost.list(),
        friendSets: () => rulesHost.friendSets(),
        forget: (name) => savedGames.forget(name),
        saved: () => savedGames.list(),
      },
      onAgents: renderAiAgent,
      onProviders: (providers) => {
        aiPanel.model.setProviders(providers);
        renderAiHosted();
      },
      onHostedAgent: onAiHostedAgent,
      onAgentReply: (reply) => {
        aiPanel.model.agentReply(reply);
        if (aiReply.add(reply) && !handedOver) aiHostedSection.renderReply(aiReply);
      },
      onSessions: (all) => {
        aiPanel.model.setSessions(all?.can ? { items: all.sessions.map((s) => ({ id: s.id, title: s.title, mark: sessionStateWord(s.state) })), current: all.current, archived: all.archived.map((s) => ({ id: s.id, title: s.title })), canArchive: all.canArchive } : null);
        renderAiSessions();
        renderAiChat();
      },
      onAgentChange: (change) => {
        aiPanel.model.setChange(change);
        renderAiHosted();
      },
      onUi: (frame) => {
        aiPanel.model.applyUi(frame);
        // A bridge that went away takes its panel with it, which is not news.
        if ('panel' in frame && aiLink.state === 'connected') aiPanelNews.arrived(frame.panel, aiPanelSeen());
        if ('panel' in frame && aiPanelBefore && aiLink.hostedAgent) openAiPanel(aiPanelBefore);
      },
      takeUiScreenshot,
      onChat: renderAiChat,
      onStatus: (state) => {
        // What was said while the bridge was away goes out now.
        if (state === 'connected') agentTalk.retry();
        // Still named here: the link forgets it after this.
        else if (state === 'connecting' || state === 'unreachable') screenControls.setResume([...screenControls.resume, ...aiLink.video.wanted]);
        else screenControls.setResume([]);
        if (state === 'unauthorized') agentTalk.abandon({ kind: 'problem', text: 'The bridge refused the pairing, so what you said was not sent.' });
        if (aiClosing) return;
        if (state === 'off' && aiOn) {
          // Stays on for the next visit: that is what the player chose, here or in the other tab.
          aiOn = false;
          aiReplaced = true;
          agentTalk.abandon({ kind: 'problem', text: 'Another tab has your agent now, so what you said here was not sent.' });
        }
        renderAiAgent();
      },
    });
  }

  function closeAiLink(): void {
    aiClosing = true;
    aiLink.dispose();
    aiClosing = false;
  }

  /** Connects or disconnects to match what the player wants. */
  function syncAiLink(): void {
    if (aiOn && aiPairing) {
      // An agent may name assets from an earlier visit; know them before it asks.
      void assetCache.ready;
      roomUi.preload();
      aiLink.connect(aiPairing.url, aiPairing.token);
    }
    else aiLink.disconnect();
    renderAiAgent();
  }

  function setAiOn(on: boolean): void {
    aiOn = on;
    aiReplaced = false;
    // What it said before may have asked for just this.
    if (statusText.textContent?.startsWith('Paired with your lobby bridge')) setStatus(on ? 'Paired with your lobby bridge' : 'Your agent is off');
    writeStored(AI_AGENT_ON_KEY, on ? '1' : '0');
    if (!on) agentTalk.abandon({ kind: 'problem', text: 'Your agent is off, so what you said was not sent.' });
    syncAiLink();
  }

  function setAiPairing(pairing: AgentPairing): void {
    aiPairing = pairing;
    saveAgentPairing(aiStorage(), pairing);
    if (aiOn) syncAiLink();
    else renderAiAgent();
  }

  function aiStatusText(state: AgentLinkState): string {
    if (aiReplaced) return 'Off here: another lobby tab is using your agent. Turn it on to use it in this one.';
    if (!aiPairing) return 'Not paired. Start the lobby bridge on this PC and open the pairing link it gives, or paste it here.';
    return agentLinkText(state, aiLink, window.location.origin);
  }

  function renderAiAgent(): void {
    if (handedOver) return;
    btnAiAgent.classList.toggle('active', aiOn);
    btnAiToggle.textContent = aiOn ? 'Turn agent off' : 'Turn agent on';
    btnAiToggle.classList.toggle('primary', !aiOn);
    aiStatus.textContent = aiStatusText(aiLink.state);
    renderAiAgents();
    renderAiChat();
  }

  // --- Which agent the player talks to, and the conversation so far (world/agentChat.ts) ---

  /** In words, for the wrist menu and the panel in VR. */
  function aiTargetText(): string {
    return talkTargetName(aiLink.agentList, aiTarget);
  }

  /** Who the player talks to and, for the hosted agent, in which of its conversations. */
  function aiTalkingTo(): string {
    const session = !aiTarget || aiTarget.id === HOSTED_AGENT_ID ? currentSessionName(aiLink.sessions) : null;
    return `Conversation · talking to ${aiTargetText()}${aiLink.hostedAgent && session ? ` · ${session}` : ''}`;
  }

  const SESSION_NEW = ':new';

  /** The hosted agent's conversations to choose from. Their titles are the agent's words: put in as text. */
  function renderAiSessions(): void {
    if (handedOver) return;
    const all = aiLink.sessions;
    const agent = aiLink.hostedAgent;
    const shown = agent !== null && all !== null && all.can;
    aiSessionRow.classList.toggle('hidden', !shown);
    if (!shown) return;
    const when = (ms: number): string => (ms > 0 ? ` · ${new Date(ms).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}` : '');
    const doing = (s: SessionInfo): string => (s.state && s.id !== all.current ? ` · ${sessionStateWord(s.state)}` : '');
    const options = all.sessions.map((s) => new Option(`${sessionName(s)}${doing(s)}${when(s.changedMs)}`, s.id));
    // Open and still empty: it is in the agent's list only once something was said in it.
    options.unshift(new Option(all.current === null ? 'New conversation (nothing in it yet)' : 'Start a new conversation', SESSION_NEW));
    aiSessionSelect.replaceChildren(...options);
    aiSessionSelect.value = all.current ?? SESSION_NEW;
    // Each open conversation has an agent of its own: the one that is left goes on with what it is doing.
    aiSessionSelect.disabled = false;
    aiSessionNew.disabled = all.current === null;
    aiSessionArchive.disabled = all.current === null || !all.canArchive;
    aiSessionArchive.title = all.canArchive
      ? 'Puts the conversation you are in away: it is kept, but no longer listed. You can bring it back.'
      : 'The lobby bridge on this PC is from before archiving. Restart it to archive conversations.';
    // Only a conversation the Claude desktop app can go on with has the button.
    const inFront = all.open.find((o) => o.key === all.front);
    aiSessionDesktop.classList.toggle('hidden', !inFront?.canDesktop);
    aiSessionDesktop.disabled = inFront?.state !== 'ready';
    aiSessionDesktop.textContent = inFront?.state === 'desktop' ? 'On desktop' : 'To desktop';
    aiSessionArchived.classList.toggle('hidden', all.archived.length === 0);
    aiSessionArchived.replaceChildren(new Option(`Archived (${all.archived.length})…`, ''), ...all.archived.map((s) => new Option(`Restore: ${sessionName(s)}${when(s.changedMs)}`, s.id)));
    aiSessionArchived.value = '';
  }

  aiSessionNew.onclick = () => void aiLink.openSession(null);
  // The one that is open: the bridge starts a new one in its place.
  aiSessionArchive.onclick = () => {
    const open = aiLink.sessions?.current;
    if (open) aiLink.archiveSession(open, true);
  };
  aiSessionDesktop.onclick = () => {
    const front = aiLink.sessions?.front;
    if (front) aiLink.desktopConvo(front);
  };
  aiSessionArchived.onchange = () => {
    const chosen = aiSessionArchived.value;
    if (chosen) aiLink.archiveSession(chosen, false);
    aiSessionArchived.value = '';
  };

  aiSessionSelect.onchange = () => {
    const chosen = aiSessionSelect.value;
    const current = aiLink.sessions?.current ?? SESSION_NEW;
    if (chosen === current) return;
    if (!aiLink.openSession(chosen === SESSION_NEW ? null : chosen)) renderAiSessions();
  };

  function setAiTarget(next: AgentRef | null): void {
    aiTarget = next;
    renderAiAgents();
  }

  /** The list to choose from. A chosen agent that has left gives way to "any agent", and the player is told. */
  function renderAiAgents(): void {
    if (handedOver) return;
    const agents = aiLink.agentList;
    if (aiTarget && aiLink.state === 'connected') {
      const still = agents.find((a) => a.id === aiTarget!.id);
      if (still) {
        aiTarget = { id: still.id, name: still.name };
      } else {
        const text = `${aiTarget.name} has left. You are talking to ${talkTargetName(agents, null)} again`;
        aiTarget = null;
        setStatus(text);
        showCaption(`${text}.`);
      }
    }
    // The hosted agent takes whatever is not for another one, so the first choice is that agent, by name.
    const hostedName = agents.find((a) => a.id === HOSTED_AGENT_ID)?.name;
    const options = [new Option(hostedName ? `${hostedName} (unless you choose another)` : agents.length > 1 ? 'Any agent (whichever asks first)' : 'Any agent', '')];
    for (const a of agents) options.push(new Option(`${agentLabel(a)} · ${agentActivity(a, aiLink.hostedAgent?.status)}`, a.id));
    // Chosen before the bridge went away: kept, so that it holds when the bridge is back.
    if (aiTarget && !agents.some((a) => a.id === aiTarget!.id)) options.push(new Option(aiTarget.name, aiTarget.id));
    aiTargetSelect.replaceChildren(...options);
    aiTargetSelect.value = aiTarget?.id ?? '';
    aiTargetSelect.disabled = agents.length === 0 && !aiTarget;
    chatPanel.set(chatViews());
  }

  /**
   * The wrist menu's button. The talk control is for the puppet the player faces; a press here goes over to the list
   * of before (any agent, then each one in turn), and after the last one back to facing.
   */
  function cycleAiTarget(): void {
    const agents = aiLink.agentList;
    const { pick, target } = nextTalkPick(talkPick, agents, aiTarget?.id ?? null);
    writeStored(TALK_PICK_KEY, (talkPick = pick));
    // Back to facing: who was talked to last stays the one that hears when no puppet is faced.
    if (pick === 'puppet') return renderAiAgents();
    const next = agents.find((a) => a.id === target);
    setAiTarget(next ? { id: next.id, name: next.name } : null);
  }

  /** A window for each conversation that is open; one for everything where there is no such thing. */
  function chatViews(): ChatWindowView[] {
    const all = aiLink.sessions;
    const chat = aiLink.chat;
    if (!all?.can || all.front === null || all.open.length === 0) return [{ key: '', title: aiTalkingTo(), mark: '', selected: true, chat }];
    return all.open.map((o) => {
      const doing = o.state === 'ready' ? '' : sessionStateWord(o.state);
      const selected = o.key === all.front;
      const name = o.title || 'New conversation';
      return { key: o.key, title: selected && doing ? `${name} · ${doing}` : name, mark: doing, selected, chat: chatOf(chat, o.key, all.front), canDesktop: o.canDesktop, desktop: o.state === 'desktop' };
    });
  }

  function toggleChatPanel(): void {
    if (chatPanel.visible) return chatPanel.hide();
    const { pos, forward } = lobbyScene.getListenerPose();
    chatPanel.set(chatViews());
    // Beside the agent's panel when that stands straight ahead.
    chatPanel.show(pos, forward, aiPanel.visible);
  }

  /** The conversation as a list on the page. Everything in it is put in as text, never as HTML. */
  function renderAiChat(): void {
    if (handedOver) return;
    const chat = aiLink.chat;
    chatPanel.set(chatViews());
    btnAiBody.disabled = aiLink.state !== 'connected' || agentBodies.size === 0;
    // Follows the newest line unless the player has scrolled up to read.
    const atEnd = aiChat.scrollHeight - aiChat.scrollTop - aiChat.clientHeight < 24;
    // On the page there is one list: of the conversation that is talked to, where there are several.
    const rows = chatOf(chat, aiLink.sessions?.front ?? null, aiLink.sessions?.front ?? null).map((message) => {
      const line = chatLine(message);
      const row = document.createElement('div');
      row.className = `ai-chat-line ${message.from === 'agent' ? 'from-agent' : 'from-player'}${line.failed ? ' failed' : ''}`;
      const who = document.createElement('span');
      who.className = 'who';
      who.textContent = line.who;
      const text = document.createElement('span');
      text.className = 'text';
      text.textContent = line.text;
      const meta = document.createElement('span');
      meta.className = 'meta';
      const time = new Date(message.at_ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      meta.textContent = line.status ? `${time} · ${line.status}` : time;
      row.append(who, text, meta);
      return row;
    });
    if (rows.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'ai-chat-empty';
      empty.textContent = 'Nothing said yet. What you ask your agents and what they answer is kept here.';
      rows.push(empty);
    }
    aiChat.replaceChildren(...rows);
    if (atEnd) aiChat.scrollTop = aiChat.scrollHeight;
  }

  aiTargetSelect.onchange = () => {
    const chosen = aiLink.agentList.find((a) => a.id === aiTargetSelect.value);
    setAiTarget(chosen ? { id: chosen.id, name: chosen.name } : null);
  };

  function renderAiWorld(): void {
    if (handedOver) return;
    const count = (world as World | undefined)?.store.size ?? 0;
    const { engine, state } = engineStatus;
    const note =
      state === 'ready' ? '' : state === 'loading' ? ' (loading…)' : ' (not available on this PC, so nothing is simulated here)';
    aiWorldLine.textContent =
      `${count} object${count === 1 ? '' : 's'} in the room · physics: ${engine || 'simple'}${note}`;
    btnAiClear.disabled = count === 0;
  }

  /** To the millimetre: these numbers are read by a language model. */
  function agentPose(pos: readonly number[], rot: readonly number[]): AgentPose {
    const round = (v: number): number => Math.round(v * 1000) / 1000;
    return { pos: pos.map(round), rot: rot.map(round) };
  }

  /** From relative to a seat, as tracked and sent, to the room frame that entities are in. */
  function seatToRoom(seat: number, pos: [number, number, number], rot: [number, number, number, number]): AgentPose {
    const pose = spatialTemplate.toWorldPose(seat, pos, rot);
    return agentPose(pose.position, pose.quaternion);
  }

  function localHeadInRoom(): AgentPose {
    const head = lobbyScene.getSeatLocalHead();
    return seatToRoom(localPeerId, head.position, head.quaternion);
  }

  /**
   * Both players for the agent's `world_get`:
   * `{ local: Player, remote: Player | null }`, where `Player` is
   * `{ peer_id, name, head: Pose, hands: { left: Pose | null, right: Pose | null } }` and `Pose` is
   * `{ pos: [x, y, z], rot: [x, y, z, w] }` in the room frame. A hand (the wrist) is null while it is
   * not tracked, as always outside VR; `remote` is null until the friend's pose has arrived.
   */
  function describePlayers(): unknown {
    const hands = lobbyScene.getSeatLocalHands();
    const localHand = (hand: HandPose | null): AgentPose | null =>
      hand && seatToRoom(localPeerId, hand.wristPos, hand.wristQuat);
    const remoteHand = (hand: HandPose | null): AgentPose | null => hand && agentPose(hand.wristPos, hand.wristQuat);
    const remoteHere = remoteHeadPose !== null && peer?.connectionState === 'connected';
    return {
      local: {
        peer_id: localPeerId,
        name: localDisplayName,
        head: localHeadInRoom(),
        hands: { left: localHand(hands.left), right: localHand(hands.right) },
      },
      remote: remoteHere
        ? {
            peer_id: remotePeerId,
            name: remoteDisplayName,
            head: agentPose(remoteHeadPose!.position, remoteHeadPose!.quaternion),
            hands: { left: remoteHand(remoteHandsArg.left), right: remoteHand(remoteHandsArg.right) },
          }
        : null,
      // The puppets of both players: where their eyes are and where they look. `agent`: it is an agent's body.
      puppets: actors.shown().map(({ actor, own }) => ({
        id: actor.id,
        name: actor.name,
        peer_id: own ? localPeerId : remotePeerId,
        head: agentPose(actor.pos, actor.rot),
        state: actor.state,
        ...(actor.agent ? { agent: true } : {}),
        ...(own && Object.keys(actors.holding(actor.id)).length > 0 ? { holding: actors.holding(actor.id) } : {}),
      })),
    };
  }

  function hideCaption(): void {
    window.clearTimeout(captionTimer);
    captionTimer = 0;
    aiCaption.classList.add('hidden');
  }

  /**
   * Shows what an agent says on the page and, in VR, where the page cannot be seen, in the room. The answer of a turn
   * of the hosted agent is in its conversation, whole: of that there is only a notice, and none while the player has
   * that conversation before their eyes.
   */
  function showCaption(said: string, agent?: AgentRef, about?: { convo: string; reply: boolean }): void {
    // An agent with a body says it from there. In VR that is enough; on the page it is written down as well.
    const body = agent ? bodyOf({ convo: about?.convo, by: agent.id }) : undefined;
    if (body !== undefined && actorView.say(body, said, performance.now()) && lobbyScene.inVR) return;
    let text = agent ? `${agent.name}: ${said}` : said;
    if (about?.reply) {
      const all = aiLink.sessions;
      const { pos, forward } = lobbyScene.getListenerPose();
      const windowed = chatPanel.visible && all?.front != null;
      if (lobbyScene.inVR ? chatPanel.looksAt(windowed ? about.convo : '', pos, forward) : about.convo === all?.front && !aiDrawer.classList.contains('hidden')) return;
      const title = all?.open.find((o) => o.key === about.convo)?.title;
      text = `${agent?.name ?? 'Your agent'} replied${title ? ` in “${title}”` : all && all.open.length > 1 ? ' in a new conversation' : ''}`;
      window.clearTimeout(captionTimer);
      aiCaption.textContent = text;
      aiCaption.classList.remove('hidden');
      captionTimer = window.setTimeout(hideCaption, CAPTION_MS);
      if (lobbyScene.inVR) captionPanel.show(text, pos, forward, performance.now(), aiPanel.obstacle);
      return;
    }
    window.clearTimeout(captionTimer);
    aiCaption.textContent = text;
    aiCaption.classList.remove('hidden');
    captionTimer = window.setTimeout(hideCaption, CAPTION_MS);
    // With the conversation open in the room, what an agent says is already there to read.
    if (!lobbyScene.inVR || (agent && chatPanel.visible)) return;
    const { pos, forward } = lobbyScene.getListenerPose();
    // Nor is an answer that the hosted agent's panel shows in full, right in front of the player.
    if (agent?.id === HOSTED_AGENT_ID && aiPanel.showsReply(said, pos, forward)) return captionPanel.hide();
    captionPanel.show(text, pos, forward, performance.now(), aiPanel.obstacle);
  }
  cleanups.push(() => window.clearTimeout(captionTimer));
  const requestPicture = createRequestPicture({
    on: () => aiOn,
    link: () => aiLink,
    say: (text) => showCaption((aiTalkStatus.textContent = text)),
    room: () => ({ lobbyScene, world, actors, actorView }),
    // The panels the player reads stay in: they may be what is meant.
    hidden: () => [captionPanel.group, friendChats.group, talkIndicator.group],
  });
  cleanups.push(() => requestPicture.drop());

  /** What the player means by "this": held or pointed at now, or rested on before they went to type. */
  function pointedAt(asideSinceMs = aiRequestFocusMs): string | null {
    const { interact } = world;
    return (
      interact.focus('right') ??
      interact.focus('left') ??
      interact.focus('flat') ??
      interact.recentlyPointedAt(asideSinceMs - AI_POINTED_WITHIN_MS)
    );
  }

  function sendAiRequest(): void {
    const text = aiRequestInput.value.trim();
    if (!text) return;
    const id = pointedAt();
    const head = localHeadInRoom();
    const sent = requestPicture.send((picture) => aiLink.sendRequest(text, {
      picture,
      ...(aiTarget ? { to: aiTarget.id } : {}),
      ...(id ? { pointing_at: id } : {}),
      head: { pos: head.pos as [number, number, number], rot: head.rot as [number, number, number, number] },
    }));
    if (!sent) {
      setStatus(
        aiLink.state === 'off' || aiLink.state === 'unauthorized'
          ? 'Not sent: your AI agent is off. Turn it on first'
          : 'Not sent: too many requests are waiting for the bridge',
      );
      return;
    }
    aiRequestInput.value = '';
    const about = id ? ` (about "${id}")` : '';
    setStatus(
      aiLink.state !== 'connected'
        ? `Your request${about} goes out once the bridge answers`
        : aiLink.agents === 0
          ? `Your request${about} is waiting at the bridge for an agent to join`
          : `Sent to ${aiTarget ? aiTarget.name : 'your agent'}${about}`,
    );
  }

  // --- Talking to the agent (world/agentTalk.ts), and the pictures it takes of the room ---

  // --- Dictation: push-to-talk into a text field instead of to the agent (audio/dictationControl.ts) ---

  /** A recording goes to the agent, unless it is to be typed somewhere. `convo`: the hosted agent's conversation it was said to, for the page alone. */
  type TalkContext = RequestContext & { typeInto?: TextTarget; convo?: string };
  /** Where the recording that is held, or was last, is typed; null for the agent. */
  let typingInto: TextTarget | null = null;
  /** The screen the hand of the talk button pointed at when it was pressed. */
  let talkAim: ScreenHit['screen'] | null = null;

  const dictation = createDictation({
    focused: () => (lobbyScene.inVR ? null : document.activeElement),
    share: () => {
      const screen = screenControls.focused();
      return screen ? { key: screen, keyboard: screen.forwarded ? forwarded.keyboardOf(screen.sourceId ?? '') : agent } : null;
    },
    say: (text) => showCaption((aiTalkStatus.textContent = text)),
    screenHint: (text) => (text === null ? screenControls.refreshControl() : lobbyScene.screens.get('local', screenControls.focused()?.id ?? '')?.setControlHint(text, true)),
    undoButton: $<HTMLButtonElement>('btn-ai-undo'),
    clearButton: $<HTMLButtonElement>('btn-ai-clear-field'),
  });

  const agentTalk: AgentTalk<TalkContext> = new AgentTalk<TalkContext>({
    unavailable: () => {
      if (!aiOn) return 'Your AI agent is off. Turn it on under "AI Agent" on the page to talk to it.';
      if (aiLink.state !== 'connected') return 'Your agent cannot hear you: the lobby bridge is not connected.';
      if (!aiLink.canListen) return 'Your agent cannot hear you: speech is not set up in the lobby bridge ([stt] in its configuration).';
      // The friend's agent is faced: it is theirs to talk to, and nobody else is meant, so nothing is recorded.
      return friendsAgentText(talkChoice(), actors.shown(), remoteDisplayName);
    },
    openMic: openTalkMic,
    record: async (track, onSamples) => recordClip(track, await voiceEngine.ensureContext(), { onSamples }),
    listen: (onText) => monitor.timed(aiLink.listen(onText)),
    context: (source) => {
      typingInto = dictation.target((source.startsWith('vr-') ? talkAim : (pointerHit?.screen ?? null)) === 'local');
      if (typingInto) return ((talkHeard = talkHeardBody = null), { typeInto: typingInto });
      // Whom it is for is settled now, at the press, and does not change while the control is held or after:
      // the puppet that is pointed at or faced, or else the agent that was talked to before.
      const choice = talkChoice();
      const chosen = choice.kind === 'pointed' || choice.kind === 'faced' ? talkTo(choice.key) : null;
      const key = chosen?.key ?? talkKey();
      const heard = chosen ?? talkableNow().find((t) => t.key === key);
      talkHeard = heardOf(choice, chosen, heard?.name ?? aiTargetText());
      talkHeardBody = key === null ? null : (agentBodies.bodyOf(key) ?? null);
      const id = pointedAt(performance.now());
      const head = localHeadInRoom();
      return {
        ...(aiTarget ? { to: aiTarget.id } : {}),
        ...(heard?.convo !== undefined ? { convo: heard.convo } : {}),
        ...(id ? { pointing_at: id } : {}),
        head: { pos: head.pos as [number, number, number], rot: head.rot as [number, number, number, number] },
      };
    },
    send: (text, { convo, ...context }) => {
      // The words name their own target; a later press may have replaced the one shown.
      if (context.typeInto) return dictation.type((typingInto = context.typeInto), text);
      // The hosted agent's conversation it was said to, though another may have been talked to since.
      if (convo !== undefined) selectConvo(convo);
      return requestPicture.send((picture) => aiLink.sendRequest(text, { ...context, source: 'voice', picture }));
    },
    keep: (context) => !context.typeInto,
    onChange: renderTalk,
  });
  const talkIndicator = new TalkIndicator();
  lobbyScene.scene.add(talkIndicator.group);
  let talkShown: TalkState = 'idle';

  /** The microphone the lobby uses; asks for it when there is no lobby yet. */
  async function openTalkMic(): Promise<MediaStreamTrack> {
    const mic = (): MediaStreamTrack | null => localMicTrack;
    if (!mic()) await ensureLocalMic();
    const track = mic();
    if (!track) throw new Error('No microphone. Allow it for this page in your browser, then try again.');
    if (track.readyState === 'ended') throw new Error('Your microphone was disconnected. Connect it and reload the page.');
    return track;
  }

  function cancelTalk(why: string): void {
    agentTalk.cancel({ kind: 'problem', text: `Stopped listening because ${why}. Nothing was sent.` });
  }

  function talkText(state: TalkState): string {
    return talkStatusText(state, { agent: listenerName(talkHeard?.name ?? aiTargetText(), talkHeard?.how ?? 'list', lobbyScene.inVR && talkPick === 'puppet'), heldByMenu: agentTalk.heldBy === 'menu', typingInto: typingInto?.label ?? null });
  }

  function renderTalk(state: TalkState, note?: TalkNote): void {
    if (handedOver) return;
    const chime = state === 'listening' ? talkShown !== 'listening' : talkShown === 'listening';
    if (chime) {
      playEarcon(voiceEngine.audioContext, state === 'listening' ? 'start' : 'stop');
      // The friend hears it too, a little softer. A friend without a world, or with an older page, does not.
      peer?.sendWorld({ type: 'world_talk', on: state === 'listening' });
    }
    talkShown = state;
    talkIndicator.note(state, note);
    // Its body is lit while the control is held.
    if (!agentTalk.holding) talkHeardBody = null;
    btnAiTalk.classList.toggle('listening', agentTalk.holding);
    btnAiTalk.textContent = agentTalk.holding ? 'Listening…' : 'Hold to talk';
    // The status strip of the screen says where the words will land.
    dictation.show(typingInto, state);
    const text = note?.kind === 'heard' ? `${typingInto ? `Typed into ${typingInto.label}` : 'You said'}: ${note.text}` : note?.kind === 'partial' ? `Hearing: ${note.text}` : note?.text;
    aiTalkStatus.textContent = text ?? talkText(state);
    // In VR the strip in view has already shown what was heard: no panel of it in the room.
    if (text && note?.kind !== 'hint' && note?.kind !== 'partial' && !(lobbyScene.inVR && note?.kind === 'heard')) showCaption(text);
  }

  /** The wrist menu's agent button and Agent config drawer. */
  function talkMenuText(): Pick<MenuState, 'talkLabel' | 'talkStatus' | 'pictureLabel' | 'pictureStatus' | 'dictation' | 'agentTarget' | 'chatLabel' | 'panelLabel' | 'panelUnread' | 'agentConfig'> {
    const hosted = aiLink.hostedAgent !== null;
    const providers = aiLink.providers;
    const agent = aiLink.hostedAgent;
    const hasConfig = providers.providers.length > 0 || Boolean(agent?.model) || Boolean(agent?.effort);
    const agentConfig: AgentMenuConfig | undefined = hasConfig
      ? {
          providers: providers.providers.map((p) => ({ id: p.id, name: p.name, active: p.id === providers.active })),
          ...(agent?.model ? {
            model: {
              current: agent.model.current,
              currentLabel: agent.model.options.find((o) => o.value === agent.model!.current)?.name ?? agent.model.current,
              options: agent.model.options,
            },
          } : {}),
          ...(agent?.effort ? {
            effort: {
              current: agent.effort.current,
              currentLabel: agent.effort.options.find((o) => o.value === agent.effort!.current)?.name ?? agent.effort.current,
              options: agent.effort.options,
            },
          } : {}),
          busy: agent?.status !== 'idle',
        }
      : undefined;
    const picture = requestPicture.menu();
    const rest = {
      pictureLabel: picture.label,
      pictureStatus: picture.status,
      // Facing a puppet chooses; the list is one press away.
      agentTarget: talkPick === 'puppet' ? 'To: who you face' : `List: ${aiTargetText()}`,
      dictation: dictation.menu(),
      // With a third button in its row there is only room for the short form.
      chatLabel: chatPanel.visible ? (hosted ? 'Hide chat' : 'Hide conversation') : 'Conversation',
      panelLabel: hosted ? (aiPanel.visible ? 'Hide panel' : 'Panel') : null,
      panelUnread: aiPanelNews.unread,
      ...(agentConfig ? { agentConfig } : {}),
    };
    if (!aiOn) return { ...rest, talkLabel: 'Talk to agent', talkStatus: 'Off: turn your agent on on the page' };
    if (agentTalk.holding) return { ...rest, talkLabel: 'Stop and send', talkStatus: 'Listening… press again to send' };
    if (agentTalk.state === 'waiting') return { ...rest, talkLabel: 'Talk to agent', talkStatus: talkText('waiting') };
    return { ...rest, talkLabel: 'Talk to agent', talkStatus: 'Press, speak, then press again' };
  }

  wireTalkControls({
    button: btnAiTalk,
    talk: agentTalk,
    listen,
    keyWorks: () => aiOn && !lobbyScene.inVR,
    onKeyLost: () => cancelTalk('the page lost the keyboard'),
  });
  const onTalkHidden = (): void => {
    // In VR the page behind it may well be hidden.
    if (document.hidden && !lobbyScene.inVR) cancelTalk('the page was hidden');
  };
  document.addEventListener('visibilitychange', onTalkHidden);
  cleanups.push(() => document.removeEventListener('visibilitychange', onTalkHidden));
  aiTalkStatus.textContent = talkText('idle');

  const shotTally = createShotTally(aiShots, () => handedOver);

  /** A picture of the panel for the agent that wrote it: only what the player sees on it. */
  function takeUiScreenshot(width: number): UiScreenshot | null {
    const shot = aiPanel.screenshot(width);
    if (shot) {
      shotTally.panel();
    }
    return shot;
  }

  /** A picture of the room for the agent. What is on the shared screens is never in it. */
  async function takeScreenshot(view: CaptureView, width: number, who: Record<string, unknown> = {}): Promise<Screenshot> {
    const from = view === 'puppet' ? puppetOf(who, who.puppet) : null;
    const self = from === null ? null : actors.get(from);
    if (from !== null && !self) throw new WorldError('not_found', `there is no puppet "${from}" of this player's to see from`);
    // Its eyes light up, for both players to see that something looks out of them.
    if (from !== null) actors.looked(from, performance.now());
    const own = from === null ? [] : actorView.objectsOf(from);
    const shot = await lobbyScene.captureRoom({
      view,
      width,
      ...(self ? { eye: { pos: self.pos, rot: self.rot } } : {}),
      // Put there for the player to read, and in front of everything else; and the head the picture is taken from.
      hide: [captionPanel.group, chatPanel.group, friendChats.group, aiPanel.group, talkIndicator.group, roomUi.hidden, ...own],
      faceLabels: (eye) => {
        world.view.update(0, eye);
        actorView.update(actors.shown(), eye, performance.now());
      },
      // What the player points at is lit up for the player, not for the agent.
      plain: () => world.view.withoutHighlights(),
    }).catch((err: unknown) => {
      throw err instanceof CaptureRefused ? new WorldError('unavailable', err.message) : err;
    });
    const data_b64 = await blobToBase64(shot.jpeg);
    shotTally.room(view, shot.drawMs, shot.encodeMs);
    return { mime: 'image/jpeg', data_b64, width: shot.width, height: shot.height, view };
  }

  btnAiAgent.onclick = () => {
    setAiDrawer(aiDrawer.classList.contains('hidden'));
  };
  btnAiToggle.onclick = () => {
    if (aiOn) {
      setAiOn(false);
    } else if (aiPairing || getHelperPlan().connect) {
      setAiOn(true);
    } else {
      setStatus('Pair your agent first: paste the link the lobby bridge prints');
      aiPairingInput.focus();
    }
  };
  aiPairingInput.onchange = () => {
    const text = aiPairingInput.value.trim();
    if (!text) return;
    const pairing = parseAgentPairing(text);
    if (!pairing) {
      setStatus('That is not a pairing link or token. Copy it from the lobby bridge’s window');
      return;
    }
    // Not left in the field: it is a password, and a live update carries field contents over.
    aiPairingInput.value = '';
    setAiPairing(pairing);
    setStatus(aiOn ? 'Paired with your lobby bridge' : 'Paired with your lobby bridge. Now turn the agent on');
  };
  aiRequestInput.onfocus = () => {
    aiRequestFocusMs = performance.now();
  };
  aiRequestInput.onkeydown = (ev) => {
    if (ev.key === 'Enter' && !ev.isComposing) sendAiRequest();
  };
  btnAiSend.onclick = sendAiRequest;
  btnAiBody.onclick = () => callBody(frontKey());
  btnAiClear.onclick = () => {
    // Puppets that are nobody's body go with the objects; an agent's body is taken away by its own button.
    const count = world.store.size + actors.list().filter((a) => !a.agent).length;
    const what = count === 1 ? 'the one object' : `all ${count} objects`;
    if (count > 0 && window.confirm(`Remove ${what} from the room, for both players?`)) {
      world.store.clear();
      actors.clear();
      setStatus('Cleared the room');
    }
  };

  /**
   * Takes the pairing out of the address (`#agent=…`, from the link the bridge prints), so that it
   * is not shared or bookmarked with it. An invite in the same fragment stays for the join below.
   */
  function takeAiPairingFromAddress(previousUrl?: string): void {
    const { pathname, search, hash } = window.location;
    let rest = stripAgentFragment(hash);
    if (rest === hash) return;
    const pairing = parseAgentFragment(hash);
    // Opened over a page that had a lobby link in its address: put that back.
    if (!rest && previousUrl) rest = stripAgentFragment(new URL(previousUrl).hash);
    window.history.replaceState(null, '', pathname + search + rest);
    if (!pairing) {
      setStatus('The pairing link is not valid. Copy it again from the lobby bridge’s window');
      return;
    }
    setAiPairing(pairing);
    setAiDrawer(true);
    if (!aiOn) setStatus('Paired with your lobby bridge. Turn the agent on under "AI Agent"');
  }
  // The link opened in a tab that already shows the lobby changes only the fragment.
  listen('hashchange', (ev) => takeAiPairingFromAddress(ev.oldURL));

  // --- Room tools: the game table, switched from the wrist menu in VR or the page ---

  /** The game table is in the room (for both players). Remembered in this browser. */
  let gameTableOn = readStored(GAME_TABLE_KEY) !== '0';

  /** The local player flipped the switch (wrist menu, or the button on the page). */
  function toggleGameTable(): void {
    setGameTable(!gameTableOn);
    peer?.sendControl({ type: 'room_tool', peer_id: localPeerId, tool: 'game_table', on: gameTableOn });
    setStatus(
      gameTableOn
        ? 'Game table on'
        : 'Game table off — switch it back on from your wrist menu, or the Game Table button on the page',
    );
  }
  btnGameTable.onclick = toggleGameTable;

  /** Empties the console without launching: its cartridge goes back to its rack. */
  function clearConsole(): void {
    const inConsole = gameDesk.consoleCart;
    if (inConsole) gameDesk.applyRemote(inConsole.owner, inConsole.appId, 'shelf', undefined);
    consoleFlow.eject();
  }

  function setGameTable(on: boolean): void {
    gameTableOn = on;
    writeStored(GAME_TABLE_KEY, on ? '1' : '0');
    btnGameTable.textContent = on ? 'Game Table: On' : 'Game Table: Off';
    btnGameTable.classList.toggle('active', on);
    gameDesk.group.visible = on;
    if (on) room.apply();
    if (!on) {
      // Nothing is carried, pointed at or counting down on a table that is not there.
      gameDesk.releaseAll();
      for (const source of ['left', 'right', 'flat'] as const) gameDesk.clearAim(source);
      clearConsole();
      room.arranger.releaseAll();
    }
    setInteractable();
  }
  setGameTable(gameTableOn);
  const tmpHandPos = new Vector3();
  const tmpHandQuat = new Quaternion();

  lobbyScene.setLocalSeat(localPeerId);
  spatialTemplate.setLayout(layout);
  lobbyScene.applyLayout(layout);

  // Seed default remote avatar at its seat so the flatscreen view immediately shows the 2-person lobby.
  remoteAvatar.update(
    {
      pose: spatialTemplate.toWorldPose(remotePeerId === 0 ? 0 : 1, [0, 0, 0], [0, 0, 0, 1]),
      face: latestRemoteFace,
      displayName: remoteDisplayName,
      muted: false,
      isLocal: false,
      accentColor: 0xa78bfa,
    },
    0.016,
  );

  const shareGovernor = new ShareGovernor(lobbyScene.graphics.shareTier);
  const monitor: DiagnosticsMonitor = new DiagnosticsMonitor({
    scene: () => lobbyScene,
    peer: () => peer,
    audio: () => voiceEngine.audioContext,
    ensureAudio: () => voiceEngine.ensureContext(),
    read: () => ({
      build: BUILD_ID,
      mic: gameVoice.paused ? 'paused' : micMuted ? 'muted' : localMicTrack ? 'sending' : 'none',
      bridge: aiOn ? aiLink.state : null,
      friendEvents: friendLog.events,
    }),
  });

  /** Refreshes the wrist menu's state snapshot; called once at startup and each frame while open. */
  function syncWristMenuState(): void {
    menuState = {
      settings: comfort.settings,
      gameTable: gameTableOn,
      voices: voicesOn,
      ...gamesMenuText(),
      ...helperMenuText(),
      ...talkMenuText(),
      savedGames: savedGamesMenu(),
      screen: forwarded.menu(),
      diagnostics: monitor.view,
    };
    lobbyScene.setWristMenuState(menuState);
  }
  syncWristMenuState();

  /** Tells the friend how much video this machine can take. */
  function sendScreenLimits(): void {
    const { maxPixels, maxFps } = shareGovernor.limits;
    peer?.sendControl({ type: 'screen_limits', peer_id: localPeerId, max_pixels: maxPixels, max_fps: maxFps });
  }

  /** Where the friend's head was last drawn (room frame); null until their pose has arrived. */
  let remoteHeadPose: ReturnType<SpatialTemplate['toWorldPose']> | null = null;

  function tick(dtSec: number, nowMs: number): void {
    if (shareGovernor.frame(nowMs, remoteSharing && lobbyScene.screens.remotePlaying, lobbyScene.inVR)) {
      const { maxPixels, maxFps } = shareGovernor.limits;
      console.info(`[vr-lobby] Frame rate dropped during the share; asking for at most ${maxPixels} px at ${maxFps} fps`);
      sendScreenLimits();
    }
    const localFace = faceDriver.update(dtSec * 1000, nowMs);
    if (!lobbyScene.inVR) {
      const rmsPct = Math.round(localFace.rms * 100);
      if (rmsPct !== lastRmsPct) {
        lastRmsPct = rmsPct;
        rmsMeter.style.width = `${rmsPct}%`;
      }
      if (faceDriver.mode !== lastDriverMode) {
        lastDriverMode = faceDriver.mode;
        driverLabel.textContent = `driver: ${faceDriver.mode}`;
      }
    }

    const remoteSeatIdx = role === 'host' ? 1 : 0;

    flushPointer(nowMs);

    // Send compact binary avatar packet @ 30 Hz (33.3 ms interval). The head and hands are sent
    // relative to our seat, in exactly the frame the local view is rendered from.
    if (peer && nowMs - lastAvatarTxMs >= 33) {
      lastAvatarTxMs = nowMs;
      const head = lobbyScene.getSeatLocalHead();
      const hands = lobbyScene.getSeatLocalHands();
      const wireHands: WireHands = {};
      if (hands.left) wireHands.left = handPoseToWire(hands.left);
      if (hands.right) wireHands.right = handPoseToWire(hands.right);
      const hasHands = wireHands.left !== undefined || wireHands.right !== undefined;
      const flags =
        (localFace.hasFace ? AVATAR_FLAG_HAS_FACE : 0) |
        (localFace.hasEyeGaze ? AVATAR_FLAG_HAS_EYE_GAZE : 0) |
        (localFace.speaking && voiceOn() ? AVATAR_FLAG_SPEAKING : 0) |
        (hasHands ? AVATAR_FLAG_HAS_HANDS : 0);
      peer.sendAvatarPacket({
        peerId: localPeerId,
        flags,
        seq: avatarSeq++ & 0xffff,
        mediaTsMs: Math.floor(nowMs) >>> 0,
        deltaPosMm: [
          Math.round(head.position[0] * 1000),
          Math.round(head.position[1] * 1000),
          Math.round(head.position[2] * 1000),
        ],
        deltaRotQuat: head.quaternion,
        eyeGaze: [encodeEyeGazeDeg(localFace.eyeGazeDeg[0]), encodeEyeGazeDeg(localFace.eyeGazeDeg[1])],
        blinkFlags: packBlinkFlags(localFace.leftBlink, localFace.rightBlink, localFace.openness),
        ...(localFace.hasFace ? { arkit52: localFace.arkit52 } : {}),
        ...(hasHands ? { hands: wireHands } : {}),
      });
    }

    // Sample remote avatar pose + face + hands from jitter buffer.
    const sampled = remoteJitter.sample(performance.now());
    if (sampled) latestRemoteFace = sampled.face;
    // Hands freeze briefly on packet loss like the head does, and disappear once the peer is silent.
    const handsActive = sampled !== null && performance.now() - lastAvatarRxMs < 1000;
    for (const side of ['left', 'right'] as const) {
      const hand = handsActive ? sampled.hands[side] : null;
      if (!hand) {
        remoteHandsArg[side] = null;
        gameDesk.setRemoteHand(side, null, null);
        continue;
      }
      const world = spatialTemplate.toWorldPose(remoteSeatIdx, hand.wristPos, hand.wristQuat);
      const dst = remoteHandScratch[side];
      dst.wristPos[0] = world.position[0];
      dst.wristPos[1] = world.position[1];
      dst.wristPos[2] = world.position[2];
      dst.wristQuat[0] = world.quaternion[0];
      dst.wristQuat[1] = world.quaternion[1];
      dst.wristQuat[2] = world.quaternion[2];
      dst.wristQuat[3] = world.quaternion[3];
      dst.joints = hand.joints;
      remoteHandsArg[side] = dst;
      gameDesk.setRemoteHand(side, tmpHandPos.fromArray(world.position), tmpHandQuat.fromArray(world.quaternion));
    }
    const remotePose = spatialTemplate.toWorldPose(
      remoteSeatIdx,
      sampled?.posMeters ?? [0, 0, 0],
      sampled?.rotQuat ?? [0, 0, 0, 1],
    );
    remoteHeadPose = sampled ? remotePose : null;
    remoteAvatar.update(
      {
        pose: remotePose,
        face: latestRemoteFace,
        displayName: remoteDisplayName,
        muted: remoteMuted,
        isLocal: false,
        accentColor: 0xa78bfa,
        hands: remoteHandsArg,
      },
      dtSec,
    );

    // Sync HRTF voice listener + remote mouth source position every frame.
    const listener = lobbyScene.getListenerPose();
    voiceEngine.updateListener(listener.pos, listener.forward, listener.up);
    remoteAvatar.getMouthWorldPosition(tmpMouthPos);
    voiceEngine.setPeerPosition(`peer-${remotePeerId}`, tmpMouthPos);

    const tooClose =
      Math.hypot(remotePose.position[0] - listener.pos.x, remotePose.position[2] - listener.pos.z) < PERSONAL_SPACE_M;
    remoteAvatar.object.visible = !(comfort.settings.space === 'on' && tooClose);

    // A panel pulled into the room shows the same, whether or not the menu is open.
    if (lobbyScene.wristMenuSide !== null || pinned.any) syncWristMenuState();

    // Game shelf: covers trickle out to the friend; the console counts down and launches.
    if (coverOutbox.length > 0 && peer?.connectionState === 'connected' && nowMs - lastCoverTxMs >= 60) {
      lastCoverTxMs = nowMs;
      const appId = coverOutbox.shift()!;
      const b64 = coverB64.get(appId);
      if (b64) peer.sendControl({ type: 'game_art', app_id: appId, jpeg_b64: b64 });
    }
    // A cartridge the friend pushed in just as the table was switched off must not launch.
    if (!gameTableOn && (consoleFlow.cart || gameDesk.consoleCart)) clearConsole();
    const consoleCart = consoleFlow.cart;
    const launchId = consoleFlow.step(
      nowMs,
      consoleCart ? ownership(consoleCart.appId, localGames, remoteGames) : 'none',
    );
    if (launchId !== null) {
      if (agent.launchGame(launchId)) {
        setStatus(
          `Launching ${consoleCart?.name ?? 'game'} ${consoleFlow.launchedAlone ? 'on your PC' : 'for both of you'}…`,
        );
      } else {
        launchProblem =
          'Not started on this PC: the helper is not running (Desktop Control → Start helper), so start it yourself.';
      }
    }
    if (gameDesk.group.visible) {
      gameDesk.setHeads(listener.pos, remoteAvatar.object.position);
      gameDesk.setTv(
        describeTv({
          nowMs,
          flow: consoleFlow,
          local: localGames,
          remote: remoteGames,
          friendName: remoteDisplayName,
          friendConnected: peer?.connectionState === 'connected',
          canLaunchHere: agent.shelfReady,
          launchProblem,
          focus: gameDesk.focus,
        }),
      );
      gameDesk.update(dtSec);
    }

    // The clock that arriving body states are stamped with, which a headset's frame time may not be.
    const worldMs = performance.now();
    room.arranger.update(worldMs);
    world.interact.update(dtSec, worldMs);
    // Puppets' hands move what they hold, as the player's just did: before the step.
    syncBodies();
    eyeContact.update(agentTalk.holding && !typingInto ? talkHeardBody : null, localHeadInRoom().pos as [number, number, number]);
    actors.update(dtSec, worldMs);
    world.runtime.step(dtSec, worldMs);
    senses.track(sensedThings(), dtSec, worldMs);
    rulesHost.update(worldMs);
    world.view.update(dtSec, listener.pos);
    world.media.sounds.update();
    agentVoice.update();
    voiceShare.update();
    // The first frames of a session move the player to their seat.
    if (aiAskToShow !== null && lobbyScene.inVR && lobbyScene.xrFramesRendered > 5) {
      aiAskToShow = null;
      openAiPanel();
    }
    aiPanel.update(worldMs);
    aiPullHandle.update();
    pinned.update(worldMs);
    changes.board?.update(!lobbyScene.inVR || lobbyScene.xrFramesRendered > 5, worldMs);
    chatPanel.update();
    friendChats.update();
    actorView.update(actors.shown(), listener.pos, worldMs);
    // Only the windows whose button says "shared", and only while they show here.
    if (peer && remotePeerId !== localPeerId) {
      chatShare.tick(performance.now(), chatPanel.sharedNow(), localPeerId, localDisplayName, (m) => peer?.sendControl(m));
      // Scrolling the other player's window scrolls it for them as well.
      for (const { key, up } of friendChats.takeScrolls(performance.now())) peer.sendControl({ type: 'chat_scroll', peer_id: localPeerId, owner: remotePeerId, key, up });
    }
    captionPanel.update(worldMs, aiPanel.obstacle);
    roomUi.update(dtSec);
    if (talkShown !== 'idle' || talkIndicator.group.visible) {
      const { pos, forward } = lobbyScene.getListenerPose();
      talkIndicator.update(lobbyScene.inVR ? talkText(talkShown) : null, talkShown, agentTalk.level, dtSec, pos, forward);
    }
  }

  /** The friend is gone: their rack empties and anything they were carrying goes back. */
  function forgetRemoteShelf(): void {
    remoteGames = null;
    coverOutbox.length = 0;
    gameDesk.dropRemoteHolds();
    refreshShelf();
  }

  function buildIceServers(): RTCIceServer[] {
    const servers: RTCIceServer[] = [...DEFAULT_ICE_SERVERS];
    const rawUrls = turnUrlsInput.value.trim();
    if (rawUrls) {
      const urls = rawUrls
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const entry: RTCIceServer = { urls };
      if (turnUserInput.value.trim()) entry.username = turnUserInput.value.trim();
      if (turnPassInput.value) entry.credential = turnPassInput.value;
      servers.push(entry);
    }
    return servers;
  }

  /** Our voice is being sent: not muted by the player, nor paused for a game. Talking to the agent leaves it on. */
  function voiceOn(): boolean {
    return !micMuted && !gameVoice.paused;
  }

  function sendVoiceState(): void {
    // Only games the player has approved for the shelf are ever named to the friend.
    const game = localGames?.find((g) => g.appId === gameVoice.pausedFor);
    peer?.sendControl({
      type: 'voice_state',
      peer_id: localPeerId,
      muted: !voiceOn(),
      ...(gameVoice.paused ? { handoff_reason: GAME_VOICE_REASON } : {}),
      ...(game ? { game_name: game.name } : {}),
    });
  }

  /** Brings the microphone, the friend's voice, the button and the friend's page up to date. */
  function applyVoice(): void {
    if (localMicTrack) localMicTrack.enabled = voiceOn();
    voiceEngine.setSilenced(gameVoice.paused);
    setMuteLabel();
    sendVoiceState();
  }

  /** The helper's list of running games with voice chat; the lobby's own pauses meanwhile. */
  function updateGameVoice(games: unknown): void {
    window.clearTimeout(gameVoiceTimer);
    gameVoiceTimer = 0;
    const before = gameVoice.pausedFor;
    gameVoice.setRunning(games);
    const now = gameVoice.pausedFor;
    if (now !== before) {
      applyVoice();
      const name = shelfCandidates?.find((g) => g.appId === now)?.name ?? 'your game';
      setStatus(
        now !== null
          ? `Lobby voice paused while you use the voice chat in ${name}`
          : `Lobby voice chat is back on${micMuted ? ' (your mic is muted)' : ''}`,
      );
    }
    // The helper may have been kept only to notice the game closing.
    syncAgentConnection();
  }

  /** Two at once (joining while the talk button asks for it) share one permission prompt. */
  let micRequest: Promise<void> | null = null;
  function ensureLocalMic(): Promise<void> {
    micRequest ??= requestLocalMic().finally(() => (micRequest = null));
    return micRequest;
  }

  async function requestLocalMic(): Promise<void> {
    if (!navigator.mediaDevices?.getUserMedia) {
      const hint = window.isSecureContext
        ? 'Mic API unavailable — continuing receive-only'
        : 'Mic requires HTTPS or http://localhost:5173 — continuing receive-only';
      setStatus(hint);
      return;
    }
    const ctx = await voiceEngine.ensureContext();
    if (localMicStream && localMicTrack) return;
    try {
      localMicStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          sampleRate: 48000,
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });
      localMicTrack = localMicStream.getAudioTracks()[0] ?? null;
      if (localMicTrack) {
        localMicTrack.enabled = voiceOn();
        peer?.attachLocalVoiceTrack(localMicTrack);
        await faceDriver.attachAudioStream(localMicStream, ctx);
      }
    } catch (err) {
      console.warn('[vr-lobby] Mic unavailable; continuing receive-only:', err);
      setStatus('Mic unavailable — running receive-only');
    }
  }

  function teardownSession(): void {
    window.clearTimeout(dropTimer);
    dropTimer = 0;
    peerGreeted = false;
    friendChats.clear();
    actors.peerClosed();
    voiceShare.peerClosed();
    chatShare.reset();
    friendLog.closed();
    peer?.close();
    peer = null;
    signaling?.close();
    signaling = null;
    signalingSink.current = {};
    remoteJitter.reset();
    voiceEngine.removePeer(`peer-${remotePeerId}`);
    remoteSharing = false;
    lobbyScene.screens.set('remote', []);
    friendAdded = false;
    forgetRemoteShelf();
    screenControls.refreshControl();
    btnCopyInvite.disabled = true;
  }

  function setLayoutLabel(): void {
    btnLayout.textContent = layout === 'co-watch' ? 'Layout: Co-Watch' : 'Layout: Conversational';
  }

  function handleControlMessage(msg: ControlMessage): void {
    switch (msg.type) {
      case 'peer_info':
        remotePeerId = msg.peer_id;
        remoteDisplayName = msg.display_name;
        // The peer's control channel just opened: bring it up to date with our current state.
        chatShare.reset();
        room.sendAll();
        sendScreenLimits();
        // Each side remembers its own last background; the host's wins when they meet.
        if (role === 'host') peer?.sendControl({ type: 'backdrop_change', backdrop: lobbyScene.backdropId });
        sendVoiceState();
        // Game shelf: our games, their covers, and what is already in the console (not a launch).
        if (localGames) sendLibrary();
        // The host's tools setting is the room's when a friend joins.
        if (role === 'host') {
          peer?.sendControl({ type: 'room_tool', peer_id: localPeerId, tool: 'game_table', on: gameTableOn });
        }
        coverOutbox.length = 0;
        for (const game of gameDesk.displayedLocalGames()) if (coverB64.has(game.appId)) coverOutbox.push(game.appId);
        if (consoleFlow.cart) {
          peer?.sendControl({
            type: 'cartridge',
            peer_id: localPeerId,
            owner_peer_id: consoleFlow.cart.owner,
            app_id: consoleFlow.cart.appId,
            state: 'console',
            // Still waiting on a library to decide: the friend should wait with us, then launch too.
            launch: consoleFlow.armed,
          });
        }
        refreshShelf();
        break;
      case 'layout_change':
        layout = msg.layout;
        spatialTemplate.setLayout(layout);
        lobbyScene.applyLayout(layout);
        screenControls.share(); // screens in their default places moved with the seats
        setLayoutLabel();
        break;
      case 'placement':
        room.receive(msg.items);
        break;
      case 'backdrop_change':
        showBackdrop(msg.backdrop);
        break;
      case 'chat_window':
        if (msg.peer_id !== localPeerId) friendChats.apply(msg, remoteDisplayName);
        break;
      case 'chat_scroll':
        if (msg.owner === localPeerId && msg.peer_id !== localPeerId) chatPanel.applyScroll(msg.key, msg.up);
        break;
      case 'voice_state':
        remoteMuted = msg.muted;
        if (msg.handoff_reason) {
          setStatus(`Friend voice paused (${msg.handoff_reason}${msg.game_name ? `: ${msg.game_name}` : ''})`);
        } else if (remotePausedForGame) {
          setStatus(`${remoteDisplayName} is back on lobby voice chat`);
        }
        remotePausedForGame = msg.handoff_reason !== undefined;
        break;
      case 'pointer':
        lobbyScene.updateRemotePointer(msg.visible, msg.u, msg.v, msg.screen_owner_peer_id, localPeerId, msg.screen_id);
        break;
      case 'game_library':
        // An empty list means the friend switched their shelf off (or has nothing installed).
        remoteGames = msg.games.length > 0 ? sanitizeGames(msg.games) : null;
        refreshShelf();
        if (consoleFlow.cart) {
          // Our console cartridge may have been sent before the friend had it on their desk.
          peer?.sendControl({
            type: 'cartridge',
            peer_id: localPeerId,
            owner_peer_id: consoleFlow.cart.owner,
            app_id: consoleFlow.cart.appId,
            state: 'console',
            launch: consoleFlow.armed,
          });
        }
        break;
      case 'game_art':
        if (!coverB64.has(msg.app_id)) {
          coverB64.set(msg.app_id, msg.jpeg_b64);
          gameDesk.setArt(msg.app_id, `data:image/jpeg;base64,${msg.jpeg_b64}`);
        }
        break;
      case 'room_tool':
        if (msg.on !== gameTableOn) {
          setGameTable(msg.on);
          setStatus(
            msg.on
              ? `${remoteDisplayName} switched the game table on`
              : `${remoteDisplayName} switched the game table off — your wrist menu switches it back on`,
          );
        }
        break;
      case 'cartridge': {
        if (!gameTableOn) break;
        const cart = gameDesk.applyRemote(msg.owner_peer_id, msg.app_id, msg.state, msg.hand);
        if (cart) onCartridgeMoved(cart, msg.state, msg.launch === true, false);
        break;
      }
    }
  }

  function createPeer(transport: SignalingTransport, adopt?: PeerHandoff): WebRTCPeer {
    return new WebRTCPeer({
      role,
      peerId: localPeerId,
      displayName: localDisplayName,
      signaling: transport,
      iceServers: buildIceServers(),
      ...(adopt !== undefined ? { adopt } : {}),
      callbacks: {
        onStatus: (s) => setStatus(s),
        onConnectionState: (st) => {
          window.clearTimeout(dropTimer);
          dropTimer = 0;
          if (st === 'connected') { friendLog.connected(remoteDisplayName); pinned.repaint(); setStatus('Connected (direct P2P WebRTC)', 'connected'); }
          else if (st === 'connecting') setStatus('Connecting WebRTC…', 'connecting');
          else if (st === 'failed') { friendLog.left(); setStatus('WebRTC failed', 'idle'); recoverSession(); }
          else if (st === 'disconnected') {
            friendLog.dropped();
            setStatus('WebRTC disconnected', 'idle');
            // A brief blip heals itself; a friend who reloaded or left does not.
            dropTimer = window.setTimeout(recoverSession, DROP_GRACE_MS);
          }
        },
        onRemoteHello: (h) => {
          remotePeerId = h.peer_id;
          remoteDisplayName = h.display_name;
        },
        onRemoteBye: () => friendLog.left(),
        onRemoteVoiceTrack: (track) => {
          void voiceEngine.attachRemoteTrack(`peer-${remotePeerId}`, track);
        },
        onRemoteScreens: (list) => {
          remoteSharing = list.length > 0;
          lobbyScene.screens.set(
            'remote',
            list.map((s) => ({ id: s.id, stream: s.stream, label: `${remoteDisplayName}'s ${s.label}`, placement: s.placement })),
          );
          for (const s of list) {
            lobbyScene.screens.get('remote', s.id)?.setControlHint(`View only — ${remoteDisplayName}'s screen (you can point, not click)`);
          }
        },
        onControlMessage: handleControlMessage,
        onAvatarPacket: (pkt, recvMs) => {
          lastAvatarRxMs = recvMs;
          remoteJitter.pushPacket(pkt, recvMs);
        },
        onWorldOpen: () => world.store.peerOpened(),
        onWorldClose: () => {
          world.store.peerClosed();
          actors.peerClosed();
          voiceShare.peerClosed();
        },
        onWorldMessage: (msg) => {
          const talk = msg as { type?: unknown; on?: unknown } | null;
          if (actors.handleMessage(msg) || voiceShare.handleMessage(msg)) return;
          if (talk?.type === 'world_talk') {
            // The friend began or stopped speaking to their agent: their chime, from where their voice
            // comes from. Before their voice is here it has no place, and plays a little softer.
            const out = voiceEngine.peerOutput(`peer-${remotePeerId}`);
            if (typeof talk.on === 'boolean') playEarcon(voiceEngine.audioContext, talk.on ? 'start' : 'stop', out, out ? 1 : 0.6);
          } else if (!world.media.assets.handleMessage(msg) && !rulesHost.handleMessage(msg)) {
            world.store.handleMessage(msg);
            // A friend who is new, or back, hears of every body again.
            if (talk?.type === 'world_hello') {
              actors.peerJoined();
              voiceShare.peerJoined();
            }
          }
        },
        onAssetsOpen: () => world.media.assets.channelOpened(),
        onAssetsClose: () => world.media.assets.channelClosed(),
        onAssetsDrained: () => world.media.assets.channelDrained(),
        onAssetChunk: (bytes) => world.media.assets.handleChunk(bytes),
        onWorldState: (packet) => world.runtime.applyRemoteStates(packet, performance.now()),
      },
    });
  }

  /** Replaces the WebRTC peer with a fresh one on the same signaling transport. */
  function resetPeer(): void {
    if (!signaling) return;
    friendChats.clear();
    actors.peerClosed();
    voiceShare.peerClosed();
    chatShare.reset();
    window.clearTimeout(dropTimer);
    dropTimer = 0;
    // Only a friend who came back or gave no sign of life gets the peer replaced.
    friendLog.left();
    peer?.close();
    remoteJitter.reset();
    voiceEngine.removePeer(`peer-${remotePeerId}`);
    remoteSharing = false;
    lobbyScene.screens.set('remote', []);
    forgetRemoteShelf();
    peer = createPeer(signaling);
    peerGreeted = false;
    if (localMicTrack) peer.attachLocalVoiceTrack(localMicTrack);
    screenControls.share();
    screenControls.refreshControl();
  }

  /**
   * Gets back to "waiting in the lobby" after the friend drops, so both players can return with
   * the same link: the host keeps the lobby open, the guest dials it again until it answers.
   */
  function recoverSession(): void {
    window.clearTimeout(dropTimer);
    dropTimer = 0;
    const transport = signaling;
    if (handedOver || peer?.connectionState === 'connected') return;
    friendLog.left();
    if (!transport || transport.kind !== 'tailcat') return;
    if (role === 'host') {
      resetPeer();
      setStatus('Friend left — lobby still open, waiting for them to come back', 'connecting');
      return;
    }
    const invite = parseInvite(transport.inviteUrl);
    if (invite) void startSession(new TailcatSignaling({ role: 'guest', inviteAddr: invite }));
  }

  /** Opens the lobby if this browser owns the link, otherwise joins it. */
  function joinLobby(invite: string): void {
    const lobbyRole = roleForInvite(invite, readStoredLobby());
    void startSession(
      new TailcatSignaling(lobbyRole === 'host' ? { role: 'host' } : { role: 'guest', inviteAddr: invite }),
    );
  }

  /** Puts the lobby link in the address bar so this page itself can be bookmarked. */
  function showInviteInAddressBar(inviteUrl: string): void {
    const hashAt = inviteUrl.indexOf('#');
    if (hashAt < 0) return;
    const url = new URL(window.location.href);
    url.hash = inviteUrl.slice(hashAt);
    window.history.replaceState(null, '', url.toString());
  }

  function bindSignalingSink(): void {
    signalingSink.current = {
      onStatus: (s) => {
        setStatus(s, 'connecting');
        btnCopyInvite.disabled = !signaling?.inviteUrl;
      },
      onPeerConnected: () => {
        // The friend came back on a new signaling stream: the old WebRTC connection is dead.
        if (peerGreeted && signaling?.kind === 'tailcat') resetPeer();
        peerGreeted = true;
        void peer?.onSignalingConnected();
      },
      onMessage: (msg) => {
        void peer?.handleSignalingMessage(msg);
      },
      onPeerDisconnected: (reason) => {
        if (peer?.connectionState === 'connected') {
          console.info('[vr-lobby] Signaling stream closed; direct WebRTC P2P + control DC remain active');
          return;
        }
        if (peer?.connectionState === 'connecting') {
          console.info('[vr-lobby] Signaling stream closed while WebRTC connecting; waiting grace period');
          if (!dropTimer) {
            dropTimer = window.setTimeout(recoverSession, DROP_GRACE_MS);
          }
          return;
        }
        setStatus(reason ? `Disconnected: ${reason}` : 'Peer disconnected', 'idle');
        recoverSession();
      },
      onError: (err) => {
        setStatus(`Signaling error: ${err.message}`, 'idle');
      },
    };
  }

  async function startSession(transport: SignalingTransport): Promise<void> {
    sessionStarting = true;
    try {
      await runStartSession(transport);
    } finally {
      // A newer attempt that replaced this one is still going.
      if (signaling === transport || signaling === null) sessionStarting = false;
    }
  }

  async function runStartSession(transport: SignalingTransport): Promise<void> {
    cancelAutoJoin?.();
    cancelAutoJoin = null;
    teardownSession();
    localDisplayName = nameInput.value.trim() || (transport.role === 'host' ? 'Host' : 'Guest');
    role = transport.role;
    localPeerId = role === 'host' ? 0 : 1;
    remotePeerId = role === 'host' ? 1 : 0;
    if (world.store.localPeerId !== localPeerId) rebuildWorld();
    lobbyScene.setLocalSeat(localPeerId);
    signaling = transport;
    refreshShelf();
    // Joining is a click or key press, which is what the browser needs to start the helper.
    if (gamesWanted) void startHelperIfMissing();

    await ensureLocalMic();

    peer = createPeer(transport);
    if (localMicTrack) peer.attachLocalVoiceTrack(localMicTrack);
    screenControls.share();

    setStatus('Starting signaling…', 'connecting');
    bindSignalingSink();
    // A guest dials until the friend shows up, which can take hours; that carries on across an update.
    if (transport.role === 'guest') sessionStarting = false;
    try {
      // The transport outlives this build across live updates, so it only ever calls the sink.
      await transport.start({
        onStatus: (s) => signalingSink.current.onStatus?.(s),
        onPeerConnected: () => signalingSink.current.onPeerConnected?.(),
        onMessage: (msg) => signalingSink.current.onMessage?.(msg),
        onPeerDisconnected: (reason) => signalingSink.current.onPeerDisconnected?.(reason),
        onError: (err) => signalingSink.current.onError?.(err),
      });
      if (signaling !== transport) return;
      refreshResetLobbyButton();
      if (transport.inviteUrl) {
        btnCopyInvite.disabled = false;
        if (transport.kind === 'tailcat') showInviteInAddressBar(transport.inviteUrl);
      }
    } catch (err) {
      if (signaling !== transport) return;
      setStatus(`Failed to start signaling: ${err instanceof Error ? err.message : String(err)}`, 'idle');
    }
  }

  // --- UI bindings ---

  btnCreate.onclick = () => {
    void startSession(new TailcatSignaling({ role: 'host' }));
  };

  btnCopyInvite.onclick = async () => {
    if (!signaling?.inviteUrl) return;
    try {
      await navigator.clipboard.writeText(signaling.inviteUrl);
      setStatus('Invite URL copied to clipboard!');
    } catch {
      inviteInput.value = signaling.inviteUrl;
      inviteRow.classList.remove('hidden');
    }
  };

  btnResetLobby.onclick = () => {
    if (
      !window.confirm(
        'Forget this browser’s saved lobby key? Your current permanent lobby link will stop working for this browser.',
      )
    ) {
      return;
    }
    const stored = readStoredLobby();
    clearStoredLobby();
    if (stored && readInviteFromHash() === stored.addr) {
      const url = new URL(window.location.href);
      url.hash = '';
      window.history.replaceState(null, '', url.toString());
    }
    if (role === 'host' && signaling?.kind === 'tailcat') {
      teardownSession();
    }
    refreshResetLobbyButton();
    setStatus('Saved lobby link cleared — press Create Lobby to make a new one', 'idle');
  };

  btnJoin.onclick = () => {
    const hashInvite = readInviteFromHash();
    if (hashInvite) {
      joinLobby(hashInvite);
      return;
    }
    inviteRow.classList.toggle('hidden');
  };

  btnConnectInvite.onclick = () => {
    const addr = parseInvite(inviteInput.value);
    if (!addr) {
      setStatus('Invite must be a tc... address or URL containing #invite=tc...');
      return;
    }
    inviteRow.classList.add('hidden');
    joinLobby(addr);
  };

  btnLocalTest.onclick = () => {
    const room = params.get('room') || Math.random().toString(36).slice(2, 8);
    const hostUrl = new URL(window.location.href);
    hostUrl.hash = '';
    hostUrl.searchParams.set('transport', 'local');
    hostUrl.searchParams.set('room', room);
    hostUrl.searchParams.set('role', 'host');
    window.history.replaceState(null, '', hostUrl.toString());

    const localHost = new LocalSignaling('host', room);
    void startSession(localHost);
    window.open(localHost.inviteUrl, '_blank', 'noopener');
  };

  function setMuteLabel(): void {
    btnMute.textContent = gameVoice.paused ? 'Resume Voice' : micMuted ? 'Unmute Mic' : 'Mute Mic';
    btnMute.title = gameVoice.paused
      ? 'Lobby voice is paused because a game is using your microphone. It comes back when you close the game; press to bring it back now.'
      : '';
    btnMute.classList.toggle('danger', micMuted || gameVoice.paused);
  }

  btnMute.onclick = () => {
    if (gameVoice.paused) gameVoice.keepLobbyVoice();
    else micMuted = !micMuted;
    applyVoice();
  };

  btnShare.onclick = () =>
    void screenControls.addWindow(() => {
      const plan = getHelperPlan();
      // Probe in parallel without awaiting so getDisplayMedia() runs synchronously inside the
      // click handler (preserving user activation, 0 ms delay, and no competing modal dialog).
      const helperProbe = plan.launchIfStopped ? probeHelper(agentUrlInput.value, agentTokenInput.value) : null;
      return async () => {
        if (helperProbe && !(await helperProbe)) launchHelper();
      };
    });

  btnLayout.onclick = () => {
    layout = layout === 'co-watch' ? 'conversational' : 'co-watch';
    spatialTemplate.setLayout(layout);
    lobbyScene.applyLayout(layout);
    screenControls.share();
    setLayoutLabel();
    peer?.sendControl({ type: 'layout_change', layout });
  };

  btnRecenter.onclick = () => {
    lobbyScene.recenter();
    setStatus('Height and seat recalibrated');
  };

  btnEnterVR.onclick = async () => {
    if (!navigator.xr) {
      const msg = window.isSecureContext
        ? 'WebXR is not available in this browser.'
        : 'WebXR requires HTTPS or http://localhost:5173 (or Chrome unsafely-treat-insecure-origin-as-secure flag).';
      setStatus(`Enter VR failed: ${msg}`);
      setXrBanner(`Enter VR failed: ${msg}`, 'error');
      return;
    }

    if (!lobbyScene.inVR) {
      btnEnterVR.disabled = true;
      btnEnterVR.textContent = 'Starting VR…';
    }

    // CRITICAL: Call enterVR() synchronously BEFORE any await so Chrome preserves user activation for requestSession().
    const enterPromise = lobbyScene.enterVR();
    void voiceEngine.ensureContext().catch((err) => {
      console.warn('[vr-lobby] AudioContext resume deferred:', err);
    });

    try {
      await enterPromise;
    } catch (err) {
      const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      console.error('[vr-lobby][xr] Enter VR failed:', err);
      setStatus(`Enter VR failed: ${detail}`);
      setXrBanner(`Enter VR failed: ${detail}`, 'error');
    } finally {
      btnEnterVR.disabled = false;
      btnEnterVR.textContent = lobbyScene.inVR ? 'Exit VR' : 'Enter VR';
    }
  };

  btnTurnToggle.onclick = () => {
    turnDrawer.classList.toggle('hidden');
  };

  btnControlToggle.onclick = () => {
    controlDrawer.classList.toggle('hidden');
  };

  /**
   * The helper is only needed, and only connected, while sharing (opted in / manual token), using
   * the game shelf, updating it, or waiting for a game with voice chat to be closed.
   */
  function helperNeeded(): boolean {
    return (
      (localScreens.all.some((s) => !s.forwarded && !s.panel) && getHelperPlan().connect) ||
      gamesWanted ||
      helperWanted ||
      gameVoice.active
    );
  }

  function syncAgentConnection(): void {
    if (helperNeeded()) {
      if (!agent.enabled) agent.connect(agentUrlInput.value, agentTokenInput.value);
    } else if (agent.enabled) {
      // Nothing is in use any more: the helper is no longer needed, so let it exit now.
      agent.disconnect(true);
    }
    screenControls.syncTarget();
  }

  /** Starts the installed helper unless one already answers. Needs a recent click or key press. */
  async function startHelperIfMissing(): Promise<void> {
    if (agent.state === 'ready') return;
    if (!(await probeHelper(agentUrlInput.value, agentTokenInput.value))) launchHelper();
  }

  btnGames.onclick = async () => {
    if (shelfNeedsHelperUpdate()) {
      // The button reads "update helper" now, so it must do that rather than switch the shelf off.
      controlDrawer.classList.remove('hidden');
      await updateHelper();
      return;
    }
    if (gamesWanted) {
      gamesWanted = false;
      writeStored(GAME_SHELF_KEY, '0');
      localGames = null;
      shelfCandidates = null;
      renderGamesDrawer();
      coverRequested.clear();
      sendLibrary();
      refreshShelf();
      syncAgentConnection();
      setStatus('Game shelf off — your cartridges were removed from the desk');
      return;
    }
    await loadGames();
  };

  /** Reads this PC's games (again) and puts them on the table, which is switched on if needed. */
  async function loadGames(): Promise<void> {
    if (!gameTableOn) toggleGameTable();
    gamesWanted = true;
    shelfProblem = null;
    writeStored(GAME_SHELF_KEY, '1');
    writeStored(HELPER_OPT_IN_KEY, '1');
    screenControls.refreshControl();
    setGamesLabel();
    renderGamesDrawer();
    setStatus('Game shelf: reading your installed VR games…');
    await startHelperIfMissing();
    syncAgentConnection();
    // Already connected (a screen is being shared): no new connection event will ask for us.
    if (agent.state === 'ready') onAgentConnected();
  }

  for (const [input, key] of [
    [agentUrlInput, AGENT_URL_KEY],
    [agentTokenInput, AGENT_TOKEN_KEY],
  ] as const) {
    input.onchange = () => {
      writeStored(key, input.value.trim());
      agent.disconnect();
      syncAgentConnection();
    };
  }

  /**
   * Downloads the newest helper setup. Running it installs the helper, or replaces an older one.
   * A copy older than this page expects (a cache just after a release) is refused, not offered.
   */
  async function downloadHelper(): Promise<boolean> {
    try {
      const res = await fetch(`./${HELPER_INSTALLER_FILE}?t=${Date.now()}`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const template = await res.text();
      const version = installerVersion(template);
      if (version < AGENT_LATEST_VERSION) {
        throw new Error(`version ${AGENT_LATEST_VERSION} is still being published, try again in a few minutes`);
      }
      const fileName = installerDownloadName(version);
      const file = personaliseInstaller(template, window.location.origin, window.location.href);
      const url = URL.createObjectURL(new Blob([file], { type: 'application/octet-stream' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
      writeStored(HELPER_OPT_IN_KEY, '1');
      screenControls.refreshControl();
      agentStatus.textContent = agent.shelfOutdated
        ? `Helper: update downloaded — run ${fileName} to replace the old helper; this page reconnects by itself`
        : `Helper: downloaded — run ${fileName} once, then share a window`;
      return true;
    } catch (err) {
      agentStatus.textContent = `Helper: download failed (${err instanceof Error ? err.message : String(err)})`;
      return false;
    }
  }

  btnHelperDownload.onclick = () => void downloadHelper();

  btnHelperStart.onclick = async () => {
    writeStored(HELPER_OPT_IN_KEY, '1');
    screenControls.refreshControl();
    if (helperNeeded()) syncAgentConnection();
    if (agent.state === 'ready') return; // the status already says it is connected
    const probe = () => probeHelper(agentUrlInput.value, agentTokenInput.value);
    // While a screen or the game shelf is in use, the agent client reports the status itself.
    const report = (text: string): void => {
      if (!agent.enabled && !handedOver) agentStatus.textContent = `Helper: ${text}`;
    };
    btnHelperStart.disabled = true;
    try {
      report('starting… (if your browser asks, choose Open)');
      let running = await probe();
      if (!running) {
        launchHelper();
        running = await waitForHelper(probe, undefined, () => handedOver || agent.state === 'ready');
      }
      report(
        running
          ? 'running — share a window to use it (it stops by itself after about 2 minutes unused)'
          : 'did not start — click Download helper and run the file once, then try again',
      );
    } finally {
      btnHelperStart.disabled = false;
    }
  };

  // Detect WebXR availability without failing flatscreen mode (and refresh when background tabs focus).
  async function refreshVRSupport(): Promise<void> {
    const supported = await lobbyScene.isVRSupported();
    if (lobbyScene.inVR || btnEnterVR.disabled) return;
    if (supported) {
      btnEnterVR.textContent = 'Enter VR';
      btnEnterVR.title = '';
    } else {
      btnEnterVR.textContent = 'Enter VR (no XR)';
      btnEnterVR.title = 'No immersive-vr runtime detected — flatscreen preview mode is active.';
    }
  }
  void refreshVRSupport();
  const onDocVisible = () => {
    if (!document.hidden) void refreshVRSupport();
  };
  document.addEventListener('visibilitychange', onDocVisible);
  cleanups.push(() => document.removeEventListener('visibilitychange', onDocVisible));

  // --- Live update: swap in a newer build without dropping the connection or the VR session ---

  let updating = false;

  /** Stops this build and returns its live resources, leaving them all running. */
  function detachForHandoff(): AppHandoff {
    handedOver = true;
    // Gives the friend the player's voice back before the microphone and the connection move on.
    agentTalk.dispose();
    const autoJoinPending = cancelAutoJoin !== null;
    cleanups.forEach((fn) => fn());
    cleanups.length = 0;
    // Before the connection goes: letting go is something the friend's side has to hear.
    room.arranger.releaseAll();
    world.interact.releaseAll();
    const worldHandoff = { store: snapshotWorld(world.store), runtime: world.runtime.snapshot(), friendAdded };
    const rules = rulesHost.snapshot();
    rulesHost.dispose();
    // Closing the link closes the panel and ends the forwarded screen, so both are noted first.
    const aiShown = { panel: aiPanel.place, videos: [...new Set([...aiLink.video.wanted, ...screenControls.resume])] };
    // The bridge has room for one page, so this one leaves before the next build connects.
    closeAiLink();
    const worldAssets = {
      uploaded: [...assetCache.uploaded],
      unsaved: assetCache.unsaved(),
      serving: world.media.assets.serving(),
      sounds: world.media.sounds.snapshot(),
    };
    const peerHandoff = peer?.detach() ?? null;
    peer = null;
    signalingSink.current = {};
    screenSink.onEnded = () => {};
    const agentWanted = agent.enabled;
    window.clearTimeout(helperTimer);
    agent.disconnect();
    gameDesk.releaseAll();
    disposeWorld(world);
    assetCache.close();
    captionPanel.dispose();
    roomUi.dispose();
    chatPanel.dispose();
    friendChats.dispose();
    pinned.dispose();
    aiPullHandle.dispose();
    aiPanel.dispose();
    changes.dispose();
    room.arranger.dispose();
    talkIndicator.dispose();
    const scene = lobbyScene.detachForHandoff();
    gameDesk.dispose();
    faceDriver.dispose();
    remoteAvatar.dispose();
    voiceEngine.dispose();
    return {
      state: {
        role,
        localPeerId,
        remotePeerId,
        localDisplayName,
        remoteDisplayName,
        remoteMuted,
        remoteSharing,
        micMuted,
        gameVoice: gameVoice.state,
        layout,
        backdrop: lobbyScene.backdropId,
        avatarSeq,
        agentWanted,
        statusText: statusText.textContent ?? '',
        games: {
          wanted: gamesWanted,
          local: localGames,
          remote: remoteGames,
          covers: [...coverB64],
          console: consoleFlow.cart,
          launched: consoleFlow.launched,
          launchedAlone: consoleFlow.launchedAlone,
        },
        autoJoinPending,
        world: worldHandoff,
        aiAgent: { on: aiOn, pairing: aiPairing, target: aiTarget, ...aiShown, ...puppetsHanded },
        worldAssets,
        rules,
      },
      peer: peerHandoff,
      signaling,
      signalingSink,
      localMicStream,
      screens: [...localScreens.all],
      screenSink,
      scene,
      releaseOld: () => lobbyScene.renderer.forceContextLoss(),
    };
  }

  /** Something is under way that a swap would cut off or lose. */
  function busyForUpdate(): boolean {
    return (
      lobbyScene.isInteracting ||
      gameDesk.focus?.held === true ||
      isHoldingWorldObject() ||
      agentTalk.state !== 'idle' ||
      consoleFlow.armed ||
      sessionStarting ||
      screenControls.picking ||
      helperBusy ||
      btnHelperStart.disabled ||
      btnEnterVR.disabled ||
      // The connection is being made or repaired, and the repair timer belongs to this build.
      dropTimer !== 0 ||
      peer?.connectionState === 'connecting' ||
      // Ticks in the game list are not saved until they are applied.
      (!lobbyScene.inVR && !gamesDrawer.classList.contains('hidden'))
    );
  }

  let lastInputMs = -Infinity;
  const noteInput = (): void => {
    lastInputMs = performance.now();
  };
  for (const type of ['pointerdown', 'pointerup', 'keydown', 'wheel', 'input'] as const) {
    window.addEventListener(type, noteInput, { capture: true, passive: true });
    cleanups.push(() => window.removeEventListener(type, noteInput, { capture: true }));
  }

  /**
   * Loads the published build in the background, waits for a moment when the player is not in the
   * middle of anything, then swaps it in. Resolves false if this build is still the one running.
   */
  async function applyUpdate(): Promise<boolean> {
    if (updating || handedOver) return false;
    updating = true;
    try {
      const assets = await fetchEntryAssets();
      // The same module means index.html has not caught up with version.json yet.
      if (!assets || assets.moduleUrl === import.meta.url) return false;
      // Fetch and validate the incoming module BEFORE tearing down the running build or XR session.
      let nextMod: { mountApp?: (h: AppHandoff | null) => void; HANDOFF_CONTRACT?: number };
      setHotLoading(true);
      try {
        nextMod = (await import(/* @vite-ignore */ assets.moduleUrl)) as typeof nextMod;
      } finally {
        setHotLoading(false);
      }
      const quiet = await waitForQuiet({
        busy: busyForUpdate,
        quietMs: () => !lobbyScene.inVR && document.activeElement instanceof HTMLInputElement ? QUIET_TYPING_MS : QUIET_MS,
        cancelled: () => handedOver,
        lastInputMs: () => lastInputMs,
      });
      if (!quiet) return false;
      if (typeof nextMod.mountApp !== 'function' || nextMod.HANDOFF_CONTRACT !== HANDOFF_CONTRACT) {
        // Only a reload can get to this build, so it waits until there is no session to lose.
        const inUse = signaling !== null || localScreens.all.some((s) => !s.panel) || lobbyScene.inVR;
        if (!inUse && claimReloadFor(assets.moduleUrl)) window.location.reload();
        return false;
      }
      await swapStylesheets(assets.stylesheetUrls);
      const nextHandoff = detachForHandoff();
      swapBody(assets.body);
      try {
        nextMod.mountApp(nextHandoff);
      } catch (err) {
        // The old build is already stopped, so a full reload is the only way back to a working page.
        console.error('[vr-lobby] Live update mount failed; reloading:', err);
        window.location.reload();
      }
      return true;
    } catch (err) {
      console.warn('[vr-lobby] Update could not be loaded; trying again later:', err);
      return false;
    } finally {
      updating = false;
    }
  }

  if (shouldAutoUpdate(window.location.search)) cleanups.push(watchForUpdates(applyUpdate, showCaption));

  /**
   * Opened from the bookmarked lobby link: wait for a click on the scene (never HUD controls)
   * or a non-modifier keypress while focus is outside the HUD, or clicking Join Lobby.
   */
  function armAutoJoin(joinNow: boolean): void {
    let autoJoined = false;
    const stopAutoJoin = (): void => {
      window.removeEventListener('click', onAutoJoinClick);
      window.removeEventListener('keydown', onAutoJoinKey);
      if (cancelAutoJoin === stopAutoJoin) cancelAutoJoin = null;
    };
    const triggerAutoJoin = (): void => {
      const invite = readInviteFromHash();
      if (autoJoined || signaling || !invite) return;
      autoJoined = true;
      stopAutoJoin();
      joinLobby(invite);
    };
    const onAutoJoinClick = (ev: MouseEvent): void => {
      if (!shouldTriggerAutoJoin(ev.target as HTMLElement | null)) return;
      triggerAutoJoin();
    };
    const onAutoJoinKey = (ev: KeyboardEvent): void => {
      if (ev.key === 'Shift' || ev.key === 'Control' || ev.key === 'Alt' || ev.key === 'Meta') return;
      if (!shouldTriggerAutoJoin(document.activeElement as HTMLElement | null)) return;
      if (!shouldTriggerAutoJoin(ev.target as HTMLElement | null)) return;
      triggerAutoJoin();
    };
    if (joinNow) {
      triggerAutoJoin();
      return;
    }
    setStatus('Lobby link detected — click the scene or "Join Lobby" to connect');
    window.addEventListener('click', onAutoJoinClick);
    window.addEventListener('keydown', onAutoJoinKey);
    cancelAutoJoin = stopAutoJoin;
  }

  /** Resumes the session handed over by the previous build. */
  async function adoptHandoff(h: AppHandoff): Promise<void> {
    setGamesLabel();
    renderGamesDrawer();
    setMuteLabel();
    setLayoutLabel();
    lobbyScene.restoreViewState(h.scene?.view);
    screenControls.bindSink();

    if (signaling) {
      bindSignalingSink();
      peer = createPeer(signaling, h.peer ?? undefined);
      if (worldLost) {
        peer.close();
        recoverSession();
      } else {
        peer.announceAdopted();
        // The friend's hello came to the build before this one: what it knew of who listens is asked for by saying it.
        if (peerEngines(world.store) !== null) voiceShare.peerJoined();
        world.media.assets.resume(h.state.worldAssets?.serving ?? []);
      }
      btnCopyInvite.disabled = !signaling.inviteUrl;
    }
    screenControls.render();

    if (h.state.worldAssets) world.media.sounds.restore(h.state.worldAssets.sounds);

    takeAiPairingFromAddress();
    const shown = h.state.aiAgent?.videos ?? (h.state.aiAgent?.video ? [h.state.aiAgent.video] : []);
    screenControls.setResume([...screenControls.resume, ...shown]);
    syncAiLink();

    if (h.scene?.xrSession) {
      try {
        await lobbyScene.adoptXRSession(h.scene.xrSession);
      } catch (err) {
        console.error('[vr-lobby][xr] Could not adopt the running VR session:', err);
        setStatus('Update applied — press Enter VR to return to VR');
      }
    }
    h.releaseOld?.();

    // The page already has user activation from the previous build, so audio can restart freely.
    try {
      const ctx = await voiceEngine.ensureContext();
      if (localMicStream && localMicTrack) await faceDriver.attachAudioStream(localMicStream, ctx);
    } catch (err) {
      console.warn('[vr-lobby] Audio restart after update deferred:', err);
    }

    // Game shelf: same cartridges, covers and console as before the update (nothing relaunches).
    refreshShelf();
    for (const [appId, b64] of coverB64) gameDesk.setArt(appId, `data:image/jpeg;base64,${b64}`);
    const inConsole = h.state.games?.console;
    if (inConsole && gameDesk.applyRemote(inConsole.owner, inConsole.appId, 'console', undefined)) {
      consoleFlow.insert(inConsole, false, false);
      consoleFlow.launched = h.state.games?.launched === true;
      consoleFlow.launchedAlone = h.state.games?.launchedAlone === true;
    }

    syncAgentConnection();
    screenControls.refreshControl();
    if (!worldLost && (!peer || peer.connectionState !== 'connected')) setStatus(h.state.statusText || `Updated to build ${BUILD_ID}`);
    if (h.state.autoJoinPending && !signaling && readInviteFromHash()) armAutoJoin(false);
    console.info(`[vr-lobby] Live update applied: now running build ${BUILD_ID}`);
  }

  (window as unknown as { __vrLobbyDiag?: () => unknown }).__vrLobbyDiag = () => ({
    buildId: BUILD_ID,
    inVR: lobbyScene.inVR,
    xrFramesRendered: lobbyScene.xrFramesRendered,
    baseLayerName: lobbyScene.baseLayerName,
    graphics: lobbyScene.graphics.id,
    render: { ...lobbyScene.renderer.info.render },
    xrRigPose: lobbyScene.xrRigPose,
    seatLocalHead: lobbyScene.getSeatLocalHead(),
    remoteAvatarPosition: remoteAvatar.object.position.toArray(),
    headWorld: lobbyScene.getListenerPose().pos.toArray(),
    headForward: lobbyScene.getListenerPose().forward.toArray(),
    localHands: lobbyScene.localHandModes,
    remoteHands: remoteAvatar.getHandModes?.() ?? { left: 'hidden', right: 'hidden' },
    remoteVoicePeak: voiceEngine.getRemoteAudioPeak(`peer-${remotePeerId}`),
    voice: { ...gameVoice.state, paused: gameVoice.paused, sending: localMicTrack?.enabled ?? null, remoteMuted },
    peerState: peer?.connectionState ?? 'none',
    agentState: agent.state,
    controllable: [...lobbyScene.screens.controllable],
    screenPositions: lobbyScene.screens.positions(),
    screens: localScreens.all.map((s) => ({ id: s.id, label: s.label, ...localScreens.prefs(s.id) })),
    layout,
    backdrop: lobbyScene.backdropId, backdropBaked: lobbyScene.backdropBaked,
    wristMenu: lobbyScene.wristMenuSide,
    role,
    gameShelf: {
      wanted: gamesWanted,
      local: localGames?.length ?? null,
      remote: remoteGames?.length ?? null,
      candidates: shelfCandidates?.length ?? null,
      undecided: shelfCandidates ? splitByChoice(shelfCandidates, shelfChoices).undecided.length : null,
      hiddenLeftOut: shelfHiddenCount,
      covers: coverB64.size,
      carts: gameDesk.snapshot,
      console: consoleFlow.cart,
      armed: consoleFlow.armed,
      launched: consoleFlow.launched,
      launchProblem,
      tv: gameDesk.tvState,
      helperShelfReady: agent.shelfReady,
    },
    tools: { gameTable: gameTableOn, deskVisible: gameDesk.group.visible, ...gamesMenuText(), ...helperMenuText() },
    wristMenuTarget: (target: MenuTarget) => lobbyScene.wristMenuTarget(target),
    /** The hosted agent's panel, for finding its buttons from automated tests. */
    aiPanel,
    summaryBoard: changes.summaryBoard,
    /** The desk itself, for driving grabs from automated tests. */
    gameDesk,
    world: {
      entities: world.store.size,
      /** The engine running now; `none` while the room's is loading for the first time. */
      engine: world.runtime.engine,
      engineState: engineStatus.state,
      /** `pick`: how the talk control finds whom it is for; `nextPick` is the wrist menu's button, for automated tests. */
      link: { state: aiLink.state, agents: aiLink.agents, list: aiLink.agentList, target: aiTarget, pick: talkPick, nextPick: cycleAiTarget },
      chat: { messages: aiLink.chat, panel: chatPanel.visible },
      /** Agents with a body, and the means to give the conversation that is talked to one, for automated tests. */
      actors: { shown: actors.shown(), bodies: Object.fromEntries(agentBodies.entries()), without: agentBodies.without, eyeContact: eyeContact.with, call: () => callBody(frontKey()) },
      voice: { speaking: agentVoice.speaking, context: voiceEngine.audioContext?.state ?? null, on: voicesOn, friendListens: voiceShare.friendListens },
      hosted: { agent: aiLink.hostedAgent, change: aiLink.agentChange, panel: aiPanel.visible, unread: aiPanelNews.unread },
      video: { sources: aiLink.video.sources.map((s) => s.id), wanted: aiLink.video.wanted, shown: localScreens.all.some((s) => s.forwarded) },
      ids: Array.from(world.store.entities(), (e) => e.id),
      caption: captionPanel.visible,
      assets: {
        ...world.media.assets.summary(),
        list: world.media.assets.list().assets,
        shown: world.media.visuals.shown,
        playing: world.media.sounds.playingIds,
        transferred: world.media.assets.transferred,
        persistent: assetCache.persistent,
        /** On the GPU, the whole scene's. */
        memory: { ...lobbyScene.renderer.info.memory },
      },
      talk: { state: agentTalk.state, heldBy: agentTalk.heldBy, indicator: talkIndicator.group.visible, heard: talkHeard, heardBody: talkHeardBody, choice: talkChoice(), text: talkText(agentTalk.state) },
      screenshots: { ...shotTally.shots },
      rules: { sets: rulesHost.list(), friend: rulesHost.friendSets(), copies: rulesHost.copies() },
    },
    /** The world itself, for reading and driving it from automated tests. */
    worldStore: world.store,
    /** Page coordinates of a cartridge (`owner:appId`) in the flatscreen view, for automated tests. */
    cartClientXY: (key: string) => {
      const cart = gameDesk.snapshot.find((c) => c.key === key);
      if (!cart) return null;
      const p = new Vector3().fromArray(cart.position).project(lobbyScene.camera);
      const rect = canvas.getBoundingClientRect();
      return { x: rect.left + ((p.x + 1) / 2) * rect.width, y: rect.top + ((1 - p.y) / 2) * rect.height };
    },
    screenLimits: shareGovernor.limits,
    describeScreens: () => lobbyScene.screens.describe(lobbyScene.camera, canvas.getBoundingClientRect()),
    getTelemetry: () => peer?.getTelemetry() ?? null,
    diagnostics: () => monitor.view,
    applyUpdate,
  });

  // The panels that stood in the room stand there again.
  pinned.restore();

  if (handoff) {
    void adoptHandoff(handoff).catch((err) => {
      console.error('[vr-lobby] Could not resume after live update; reloading:', err);
      window.location.reload();
    });
  } else {
    setGamesLabel();
    renderGamesDrawer();
    // The game shelf was on last time: reconnect to the helper if it is still running. If it is
    // not, joining the lobby (a click or key press) starts it.
    if (gamesWanted) syncAgentConnection();
    takeAiPairingFromAddress();

    // Auto-join when opened via ?transport=local&room=<id>&role=guest or #invite=tc...
    const queryTransport = params.get('transport');
    if (queryTransport === 'local' && params.get('room')) {
      const queryRole: SignalingRole = params.get('role') === 'guest' ? 'guest' : 'host';
      const room = params.get('room')!;
      if (!readStored(DISPLAY_NAME_KEY).trim()) {
        nameInput.value = queryRole === 'host' ? 'Host' : 'Guest';
        localDisplayName = nameInput.value;
      }
      void startSession(new LocalSignaling(queryRole, room));
    } else if (readInviteFromHash()) {
      armAutoJoin(navigator.userActivation?.hasBeenActive === true);
    }
    // Joining as the guest has made a new link and connected it already.
    if (aiLink.state === 'off') syncAiLink();
  }

  // Live telemetry HUD (1 Hz).
  let limitsAge = 0;
  const telemetryTimer = window.setInterval(async () => {
    if (!peer) {
      void monitor.sample(null);
      if (!lobbyScene.inVR) {
        const html = `<span>Avatar: 0/0 pps</span><span>Voice: ${gameVoice.paused ? 'paused for game' : micMuted ? 'muted' : 'ready'}</span><span>Video: —</span><span>RTT: —</span>`;
        if (html !== lastTelemetryHtml) {
          lastTelemetryHtml = html;
          telemetryHud.innerHTML = html;
        }
      }
      return;
    }
    // The shared window may have been resized. Limits are repeated because a friend whose page has
    // just updated itself has forgotten them.
    peer.refreshScreenTuning();
    if (remoteSharing && ++limitsAge % 5 === 0) sendScreenLimits();
    const t = await peer.getTelemetry();
    void monitor.sample(t);
    if (lobbyScene.inVR) return;
    const rtt = t.rttMs !== null ? `${t.rttMs} ms` : '—';
    const voiceStr = gameVoice.paused
      ? 'paused for game'
      : micMuted
        ? 'muted'
        : t.audioTxPackets > 0 || t.audioRxPackets > 0
          ? `${t.audioCodec.replace('audio/', '')} ${t.audioTxPackets}/${t.audioRxPackets}`
          : 'ready';
    const vid =
      t.videoRxFps !== null
        ? `${t.videoCodec.replace('video/', '')} ${t.videoWidth ?? 0}x${t.videoHeight ?? 0} ${t.videoRxFps}fps ${t.videoRxKbps ?? 0}k` +
          (t.videoDecodeMs !== null ? ` dec ${t.videoDecodeMs.toFixed(1)}ms` : '')
        : t.videoTxKbps !== null
          ? `tx ${t.videoTxKbps}k`
          : '—';
    const html =
      `<span>Avatar: ${Math.round(t.avatarTxPps)}/${Math.round(t.avatarRxPps)} pps</span>` +
      `<span>Voice: ${voiceStr}</span>` +
      `<span>ICE: ${t.candidatePair}</span>` +
      `<span>Video: ${vid}</span>` +
      `<span>RTT: ${rtt}</span>`;
    if (html !== lastTelemetryHtml) {
      lastTelemetryHtml = html;
      telemetryHud.innerHTML = html;
    }
  }, 1000);
  cleanups.push(() => window.clearInterval(telemetryTimer));

  listen('beforeunload', () => {
    agentTalk.dispose();
    teardownSession();
    agent.disconnect();
    faceDriver.dispose();
    remoteAvatar.dispose();
    voiceEngine.dispose();
    rulesHost.dispose();
    closeAiLink();
    disposeWorld(world);
    captionPanel.dispose();
    roomUi.dispose();
    chatPanel.dispose();
    friendChats.dispose();
    aiPanel.dispose();
    changes.dispose();
    room.arranger.dispose();
    talkIndicator.dispose();
    lobbyScene.dispose();
    gameDesk.dispose();
  });
}

if (!isHotLoading()) {
  mountApp(takeHandoff<AppHandoff>());
}
