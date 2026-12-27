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
  HELPER_INSTALLER_FILE,
  DesktopAgentClient,
  describeCaptureTarget,
  helperSharePlan,
  launchHelper,
  personaliseInstaller,
  probeHelper,
  waitForHelper,
  type AgentInput,
} from './screen/desktopAgent.ts';
import { startSteamWindowCapture, type ScreenShareHandle } from './screen/screenCapture.ts';
import { GolfCourse } from './golf/golfCourse.ts';
import {
  RUNG_POINTS,
  applyPresence,
  applyThrow,
  canThrow,
  describeGolf,
  newGame,
  type GolfState,
  type Present,
  type Seat,
} from './golf/rules.ts';
import { LobbyScene, type SceneHandoff, type SceneInteractable, type ScreenHit } from './scene/lobbyScene.ts';
import { ShareGovernor } from './screen/shareQuality.ts';
import { BACKDROPS, DEFAULT_BACKDROP_ID } from './scene/backdrops.ts';
import { handPoseToWire, type HandPose, type Handedness } from './xr/hands.ts';
import type { MenuTarget } from './xr/wristMenu.ts';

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
    /** Redneck Golf (absent when handed over by a build that predates it). */
    golf?: { on: boolean; state: GolfState };
    /** The page was opened from a lobby link and is waiting for the click that joins it. */
    autoJoinPending?: boolean;
  };
  peer: PeerHandoff | null;
  signaling: SignalingTransport | null;
  signalingSink: { current: SignalingEvents };
  localMicStream: MediaStream | null;
  screen: ScreenShareHandle | null;
  screenSink: { onEnded: () => void };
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
const GOLF_KEY = 'vr-lobby.tool.redneckGolf';
const DISPLAY_NAME_KEY = 'vr-lobby.displayName';
const BACKDROP_KEY = 'vr-lobby.backdrop';

function $<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
}

function readStored(key: string): string {
  try {
    return window.localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

function writeStored(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // storage unavailable (private mode) — settings just won't persist
  }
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

  function setStatus(text: string, state?: 'idle' | 'connecting' | 'connected'): void {
    statusText.textContent = text;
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
  const btnLayout = $<HTMLButtonElement>('btn-layout');
  const backdropSelect = $<HTMLSelectElement>('backdrop-select');
  const btnRecenter = $<HTMLButtonElement>('btn-recenter');
  const btnEnterVR = $<HTMLButtonElement>('btn-enter-vr');
  const btnTurnToggle = $<HTMLButtonElement>('btn-turn-toggle');
  const btnControlToggle = $<HTMLButtonElement>('btn-control-toggle');
  const btnGames = $<HTMLButtonElement>('btn-games');
  const btnGamesReview = $<HTMLButtonElement>('btn-games-review');
  const btnGameTable = $<HTMLButtonElement>('btn-game-table');
  const btnGolf = $<HTMLButtonElement>('btn-golf');
  const btnProgramAdd = $<HTMLButtonElement>('btn-program-add');
  const btnGamesApply = $<HTMLButtonElement>('btn-games-apply');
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
  let layout: LobbyLayout = handoff?.state.layout ?? 'co-watch';

  let signaling: SignalingTransport | null = handoff?.signaling ?? null;
  /** Indirection so a long-lived signaling transport can be re-pointed at a newer build's handlers. */
  const signalingSink: { current: SignalingEvents } = handoff?.signalingSink ?? { current: {} };
  const screenSink: { onEnded: () => void } = handoff?.screenSink ?? { onEnded: () => {} };
  let peer: WebRTCPeer | null = null;
  let localMicStream: MediaStream | null = handoff?.localMicStream ?? null;
  let localMicTrack: MediaStreamTrack | null = localMicStream?.getAudioTracks()[0] ?? null;
  let screenHandle: ScreenShareHandle | null = handoff?.screen ?? null;
  let avatarSeq = handoff?.state.avatarSeq ?? 0;
  let lastAvatarTxMs = 0;
  let lastAvatarRxMs = 0;
  let handedOver = false;
  /** True once the current `peer` has started a handshake; a returning friend then needs a fresh one. */
  let peerGreeted = handoff?.peer != null;
  let dropTimer = 0;
  let helperTimer = 0;
  let cancelAutoJoin: (() => void) | null = null;
  let nameSyncTimer: number | null = null;
  /** A lobby is being opened or joined (including the microphone prompt). */
  let sessionStarting = false;
  /** The browser's window picker is open. */
  let sharePicking = false;

  cleanups.push(() => {
    window.clearTimeout(dropTimer);
    window.clearTimeout(helperTimer);
    if (nameSyncTimer !== null) window.clearTimeout(nameSyncTimer);
    cancelAutoJoin?.();
    cancelAutoJoin = null;
  });

  const voiceEngine = new SpatialVoiceEngine();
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
          ? 'Helper: starts when you share a screen or open the game shelf'
          : state === 'ready'
            ? agent.shelfOutdated && gamesWanted
              ? 'Helper: connected, but too old for the game shelf — Download helper and run it once more'
              : `Helper: connected${detail ? ` (${detail})` : ''}`
            : state === 'connecting'
              ? 'Helper: looking for it on this PC…'
              : `Helper: ${detail || 'not found'} — click Start helper (first time: Download helper and run it once)`;
      const ready = state === 'ready';
      if (ready && !agentWasReady) onAgentConnected();
      agentWasReady = ready;
      refreshControl();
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

  /** Our own shared screen can be driven (we are sharing and the local agent is connected). */
  function localScreenControllable(): boolean {
    return screenHandle !== null && agent.ready;
  }

  function sendScreenState(): void {
    peer?.sendControl({
      type: 'screen_state',
      peer_id: localPeerId,
      sharing: screenHandle !== null,
      width: screenHandle?.width ?? 0,
      height: screenHandle?.height ?? 0,
      ...(screenHandle ? { label: screenHandle.label } : {}),
    });
  }

  /** Each player can click only the screen they share themselves; a friend's screen is view-only. */
  function refreshControl(): void {
    lobbyScene.controllableScreens.local = localScreenControllable();
    lobbyScene.controllableScreens.remote = false;

    // Say on the screens themselves whether clicking works, and what is missing if it doesn't.
    if (!screenHandle) {
      lobbyScene.localScreen.setControlHint(null);
    } else if (localScreenControllable()) {
      lobbyScene.localScreen.setControlHint('Click enabled — only you can control your screen', true);
    } else if (agent.state === 'ready') {
      lobbyScene.localScreen.setControlHint(
        'Pointer only — this kind of share (browser tab) cannot be clicked; share a window or screen',
      );
    } else if (!getHelperPlan().connect) {
      lobbyScene.localScreen.setControlHint(
        'Pointer only — open Desktop Control to set up optional Windows clicking',
      );
    } else {
      lobbyScene.localScreen.setControlHint(
        'Pointer only — to click, open Desktop Control → Start helper (first time: Download helper)',
      );
    }
    lobbyScene.remoteScreen.setControlHint(
      remoteSharing ? `View only — ${remoteDisplayName}'s screen (you can point, not click)` : null,
    );
  }

  function syncAgentTarget(): void {
    agent.setTarget(
      screenHandle ? describeCaptureTarget(screenHandle.track.label, screenHandle.track.getSettings()) : null,
    );
  }

  /** Sends one input event to the local desktop agent — only for the screen this player shares. */
  function routeScreenInput(hit: ScreenHit, input: Omit<AgentInput, 'u' | 'v'>): void {
    if (hit.screen === 'local' && localScreenControllable()) agent.send({ ...input, u: hit.u, v: hit.v });
  }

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
    });
    // Never warp the physical mouse while merely hovering in flatscreen 2D Chrome.
    if (hit && (lobbyScene.inVR || lobbyScene.isFlatDraggingScreen)) {
      routeScreenInput(hit, { action: 'move' });
    }
  }

  // A live update replaces the page markup, so this build always renders into the canvas it found.
  const lobbyScene = new LobbyScene(canvas, {
    onFrame: (dtSec, nowMs) => tick(dtSec, nowMs),
    onXRVisibilityChange: (vis) => {
      setStatus(`WebXR visibility: ${vis} (session & WebRTC kept alive)`);
    },
    onXRSessionChange: (active) => {
      btnEnterVR.textContent = active ? 'Exit VR' : 'Enter VR';
      btnEnterVR.classList.toggle('active', active);
      if (active) setXrBanner(null);
    },
    onXRReset: () => {
      setStatus('Height and seat recalibrated');
    },
    onXRStatus: (msg, level) => {
      setStatus(msg);
      setXrBanner(msg, level);
    },
    onScreenPointer: (hit) => {
      const visibilityChanged = (hit === null) !== (pointerHit === null);
      pointerHit = hit;
      pointerDirty = true;
      if (visibilityChanged) flushPointer(performance.now(), true);
    },
    onScreenButton: (hit, button, down) => {
      routeScreenInput(hit, { action: down ? 'down' : 'up', button });
    },
    onScreenScroll: (hit, dy) => {
      routeScreenInput(hit, { action: 'scroll', dy });
    },
    onWristMenu: (target) => {
      if (target === 'game_table') toggleGameTable();
      else if (target === 'redneck_golf') toggleGolf();
      else if (target === 'load_games') void loadGames();
      else if (target === 'update_helper') void updateHelper();
      else changeBackdrop(target.slice('background:'.length));
    },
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
    if (!on) {
      // Nothing is carried, pointed at or counting down on a table that is not there.
      gameDesk.releaseAll();
      for (const source of ['left', 'right', 'flat'] as const) gameDesk.clearAim(source);
      clearConsole();
    }
  }
  setGameTable(gameTableOn);

  // --- Redneck Golf (ladder toss): a second room tool, set up behind the seats ---

  const golfCourse = new GolfCourse({
    onHold: (bola, hand) => {
      peer?.sendControl({
        type: 'golf_bola',
        peer_id: localPeerId,
        game: golfState.game,
        bola,
        state: hand ? 'held' : 'rack',
        ...(hand ? { hand } : {}),
      });
    },
    onThrow: (bola, p, v) => {
      peer?.sendControl({ type: 'golf_throw', peer_id: localPeerId, game: golfState.game, bola, p, v });
    },
    onResult: (bola, rung) => {
      const next = applyThrow(golfState, golfSeat(), bola, rung, golfPresent());
      if (next === golfState) return;
      peer?.sendControl({ type: 'golf_result', peer_id: localPeerId, game: golfState.game, bola, rung });
      const scored = rung > 0 ? `${['', 'bottom', 'middle', 'top'][rung]} rung, +${RUNG_POINTS[rung]}` : 'missed';
      setGolfState(next);
      setStatus(`Redneck Golf: ${scored} — ${describeGolf(next, golfNames(), golfSeat())}`);
    },
    onNewGame: () => newGolfGame(),
  });
  lobbyScene.scene.add(golfCourse.group);

  /** Seats are the peer ids: the host is seat 0. */
  function golfSeat(): Seat {
    return localPeerId === 0 ? 0 : 1;
  }

  function golfPresent(): Present {
    const friend = peer?.connectionState === 'connected';
    return golfSeat() === 0 ? [true, friend] : [friend, true];
  }

  function golfNames(): [string, string] {
    return golfSeat() === 0 ? [localDisplayName, remoteDisplayName] : [remoteDisplayName, localDisplayName];
  }

  let golfOn = handoff?.state.golf?.on ?? readStored(GOLF_KEY) === '1';
  let golfState: GolfState = handoff?.state.golf?.state ?? newGame(1, [true, false]);
  /** The host has told this friend the score since they connected. */
  let golfSynced = false;

  function setGolfState(next: GolfState): void {
    golfState = next;
    golfCourse.setState(next);
  }

  function sendGolfState(): void {
    peer?.sendControl({
      type: 'golf_state',
      peer_id: localPeerId,
      game: golfState.game,
      round: golfState.round,
      turn: golfState.turn,
      scores: [golfState.scores[0], golfState.scores[1]],
      round_points: [golfState.roundPoints[0], golfState.roundPoints[1]],
      thrown: [golfState.thrown[0], golfState.thrown[1]],
      overtime: golfState.overtime,
      winner: golfState.winner,
      rungs: [...golfState.rungs],
    });
  }

  /** The local player pressed New game on the scoreboard: it starts over for the friend too. */
  function newGolfGame(): void {
    setGolfState(newGame(golfState.game + 1, golfPresent()));
    sendGolfState();
    setStatus(`Redneck Golf: new game — ${describeGolf(golfState, golfNames(), golfSeat())}`);
  }

  function setGolf(on: boolean): void {
    golfOn = on;
    writeStored(GOLF_KEY, on ? '1' : '0');
    btnGolf.textContent = on ? 'Redneck Golf: On' : 'Redneck Golf: Off';
    btnGolf.classList.toggle('active', on);
    golfCourse.group.visible = on;
    if (!on) {
      golfCourse.releaseAll();
      for (const source of ['left', 'right', 'flat'] as const) golfCourse.clearAim(source);
    }
  }

  /** The local player flipped the switch (wrist menu, or the button on the page). */
  function toggleGolf(): void {
    setGolf(!golfOn);
    peer?.sendControl({ type: 'room_tool', peer_id: localPeerId, tool: 'redneck_golf', on: golfOn });
    setStatus(
      golfOn
        ? 'Redneck Golf is set up behind the seats: turn round, take a bola from your rack and throw it at the ladder'
        : 'Redneck Golf put away — the score is kept until you set it up again',
    );
  }
  btnGolf.onclick = toggleGolf;
  setGolfState(golfState);
  setGolf(golfOn);

  // The scene points at and grabs whichever of the two is nearer along the ray.
  const roomObjects: SceneInteractable = {
    aim(source, origin, direction) {
      const desk = gameTableOn ? gameDesk.aim(source, origin, direction) : null;
      const golf = golfOn ? golfCourse.aim(source, origin, direction) : null;
      if (desk !== null && golf !== null) {
        if (desk <= golf) golfCourse.clearAim(source);
        else gameDesk.clearAim(source);
        return Math.min(desk, golf);
      }
      return desk ?? golf;
    },
    clearAim(source) {
      gameDesk.clearAim(source);
      golfCourse.clearAim(source);
    },
    setLocalHand(hand, position, quaternion) {
      gameDesk.setLocalHand(hand, position, quaternion);
      golfCourse.setLocalHand(hand, position, quaternion);
    },
    press: (source) => (gameTableOn && gameDesk.press(source)) || (golfOn && golfCourse.press(source)),
    release(source) {
      gameDesk.release(source);
      golfCourse.release(source);
    },
    releaseAll() {
      gameDesk.releaseAll();
      golfCourse.releaseAll();
    },
  };
  lobbyScene.interactable = roomObjects;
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

  /** Tells the friend how much video this machine can take. */
  function sendScreenLimits(): void {
    const { maxPixels, maxFps } = shareGovernor.limits;
    peer?.sendControl({ type: 'screen_limits', peer_id: localPeerId, max_pixels: maxPixels, max_fps: maxFps });
  }

  function tick(dtSec: number, nowMs: number): void {
    if (shareGovernor.frame(nowMs, remoteSharing && lobbyScene.remoteScreen.isSharing, lobbyScene.inVR)) {
      const { maxPixels, maxFps } = shareGovernor.limits;
      console.info(`[vr-lobby] Frame rate dropped during the share; asking for at most ${maxPixels} px at ${maxFps} fps`);
      sendScreenLimits();
    }
    const localFace = faceDriver.update(dtSec * 1000, nowMs);
    rmsMeter.style.width = `${Math.round(localFace.rms * 100)}%`;
    driverLabel.textContent = `driver: ${faceDriver.mode}`;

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
        (localFace.speaking && !micMuted ? AVATAR_FLAG_SPEAKING : 0) |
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
        arkit52: localFace.hasFace ? localFace.arkit52 : undefined,
        hands: hasHands ? wireHands : undefined,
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
        golfCourse.setRemoteHand(side, null, null);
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
      golfCourse.setRemoteHand(side, tmpHandPos, tmpHandQuat);
    }
    remoteAvatar.update(
      {
        pose: spatialTemplate.toWorldPose(
          remoteSeatIdx,
          sampled?.posMeters ?? [0, 0, 0],
          sampled?.rotQuat ?? [0, 0, 0, 1],
        ),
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

    lobbyScene.setWristMenuState({
      gameTable: gameTableOn,
      golf: golfOn,
      golfStatus: golfOn ? describeGolf(golfState, golfNames(), golfSeat()) : 'ladder toss, behind the seats',
      ...gamesMenuText(),
      ...helperMenuText(),
    });

    // Redneck Golf: a turn whose player has left passes on; the bolas fly.
    golfCourse.setPlayers(golfSeat(), golfNames());
    const golfNow = applyPresence(golfState, golfPresent());
    if (golfNow !== golfState) setGolfState(golfNow);
    if (golfOn) golfCourse.update(dtSec);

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

  /** The friend is gone: their rack empties and anything they were carrying goes back. */
  function forgetRemoteShelf(): void {
    remoteGames = null;
    coverOutbox.length = 0;
    gameDesk.dropRemoteHolds();
    golfCourse.dropRemote();
    golfSynced = false;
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

  async function ensureLocalMic(): Promise<void> {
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
        localMicTrack.enabled = !micMuted;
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
    peer?.close();
    peer = null;
    signaling?.close();
    signaling = null;
    signalingSink.current = {};
    remoteJitter.reset();
    voiceEngine.removePeer(`peer-${remotePeerId}`);
    remoteSharing = false;
    forgetRemoteShelf();
    refreshControl();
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
        sendScreenState();
        sendScreenLimits();
        // Each side remembers its own last background; the host's wins when they meet.
        if (role === 'host') peer?.sendControl({ type: 'backdrop_change', backdrop: lobbyScene.backdropId });
        if (micMuted) peer?.sendControl({ type: 'voice_state', peer_id: localPeerId, muted: true });
        // Game shelf: our games, their covers, and what is already in the console (not a launch).
        if (localGames) sendLibrary();
        // The host's tools setting is the room's when a friend joins.
        if (role === 'host') {
          peer?.sendControl({ type: 'room_tool', peer_id: localPeerId, tool: 'game_table', on: gameTableOn });
          peer?.sendControl({ type: 'room_tool', peer_id: localPeerId, tool: 'redneck_golf', on: golfOn });
          // Once per connection: sent again later it could undo a throw that is on its way here.
          if (!golfSynced) {
            golfSynced = true;
            const joined = applyPresence(golfState, golfPresent());
            if (joined !== golfState) setGolfState(joined);
            sendGolfState();
          }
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
        setLayoutLabel();
        break;
      case 'backdrop_change':
        showBackdrop(msg.backdrop);
        break;
      case 'screen_limits':
        peer?.setScreenLimits({ maxPixels: msg.max_pixels, maxFps: msg.max_fps });
        break;
      case 'screen_state':
        remoteSharing = msg.sharing;
        refreshControl();
        if (!msg.sharing) {
          lobbyScene.remoteScreen.setStream(null);
          lobbyScene.remoteScreen.setStatusText('Friend stopped sharing');
        } else {
          lobbyScene.remoteScreen.setStatusText(
            `${msg.label ?? 'Steam Window'} (${msg.width}×${msg.height})`,
          );
        }
        break;
      case 'voice_state':
        remoteMuted = msg.muted;
        if (msg.handoff_reason) {
          setStatus(`Friend voice paused (${msg.handoff_reason}${msg.game_name ? `: ${msg.game_name}` : ''})`);
        }
        break;
      case 'pointer':
        lobbyScene.updateRemotePointer(msg.visible, msg.u, msg.v, msg.screen_owner_peer_id, localPeerId);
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
        if (msg.tool === 'redneck_golf') {
          if (msg.on !== golfOn) {
            setGolf(msg.on);
            setStatus(
              msg.on
                ? `${remoteDisplayName} set up Redneck Golf behind the seats`
                : `${remoteDisplayName} put Redneck Golf away — your wrist menu sets it up again`,
            );
          }
        } else if (msg.on !== gameTableOn) {
          setGameTable(msg.on);
          setStatus(
            msg.on
              ? `${remoteDisplayName} switched the game table on`
              : `${remoteDisplayName} switched the game table off — your wrist menu switches it back on`,
          );
        }
        break;
      case 'golf_bola':
        if (msg.game !== golfState.game) break;
        if (msg.state === 'rack') golfCourse.applyRemoteHold(msg.bola, null);
        else if (canThrow(golfState, remoteGolfSeat(), msg.bola)) golfCourse.applyRemoteHold(msg.bola, msg.hand ?? 'right');
        break;
      case 'golf_throw':
        if (msg.game === golfState.game && canThrow(golfState, remoteGolfSeat(), msg.bola)) {
          golfCourse.applyRemoteThrow(msg.bola, msg.p, msg.v);
        }
        break;
      case 'golf_result': {
        if (msg.game !== golfState.game) break;
        const next = applyThrow(golfState, remoteGolfSeat(), msg.bola, msg.rung, golfPresent());
        if (next === golfState) break;
        golfCourse.applyRemoteResult(msg.bola, msg.rung);
        setGolfState(next);
        break;
      }
      case 'golf_state':
        // The host's score is the room's; a guest can only start a newer game.
        if (role === 'host' && msg.game <= golfState.game) break;
        setGolfState({
          game: msg.game,
          round: msg.round,
          turn: msg.turn,
          scores: [msg.scores[0], msg.scores[1]],
          roundPoints: [msg.round_points[0], msg.round_points[1]],
          thrown: [msg.thrown[0], msg.thrown[1]],
          overtime: msg.overtime,
          winner: msg.winner,
          rungs: [...msg.rungs],
        });
        break;
      case 'cartridge': {
        if (!gameTableOn) break;
        const cart = gameDesk.applyRemote(msg.owner_peer_id, msg.app_id, msg.state, msg.hand);
        if (cart) onCartridgeMoved(cart, msg.state, msg.launch === true, false);
        break;
      }
    }
  }

  function remoteGolfSeat(): Seat {
    return golfSeat() === 0 ? 1 : 0;
  }

  function createPeer(transport: SignalingTransport, adopt?: PeerHandoff): WebRTCPeer {
    return new WebRTCPeer({
      role,
      peerId: localPeerId,
      displayName: localDisplayName,
      signaling: transport,
      iceServers: buildIceServers(),
      adopt,
      callbacks: {
        onStatus: (s) => setStatus(s),
        onConnectionState: (st) => {
          window.clearTimeout(dropTimer);
          dropTimer = 0;
          if (st === 'connected') setStatus('Connected (direct P2P WebRTC)', 'connected');
          else if (st === 'connecting') setStatus('Connecting WebRTC…', 'connecting');
          else if (st === 'failed') {
            setStatus('WebRTC failed', 'idle');
            recoverSession();
          } else if (st === 'disconnected') {
            setStatus('WebRTC disconnected', 'idle');
            // A brief blip heals itself; a friend who reloaded or left does not.
            dropTimer = window.setTimeout(recoverSession, DROP_GRACE_MS);
          }
        },
        onRemoteHello: (h) => {
          remotePeerId = h.peer_id;
          remoteDisplayName = h.display_name;
        },
        onRemoteVoiceTrack: (track) => {
          void voiceEngine.attachRemoteTrack(`peer-${remotePeerId}`, track);
        },
        onRemoteScreenTrack: (_track, stream) => {
          lobbyScene.remoteScreen.setStream(stream, `${remoteDisplayName}'s Steam Window`);
        },
        onControlMessage: handleControlMessage,
        onAvatarPacket: (pkt, recvMs) => {
          lastAvatarRxMs = recvMs;
          remoteJitter.pushPacket(pkt, recvMs);
        },
      },
    });
  }

  /** Replaces the WebRTC peer with a fresh one on the same signaling transport. */
  function resetPeer(): void {
    if (!signaling) return;
    window.clearTimeout(dropTimer);
    dropTimer = 0;
    peer?.close();
    remoteJitter.reset();
    voiceEngine.removePeer(`peer-${remotePeerId}`);
    remoteSharing = false;
    forgetRemoteShelf();
    peer = createPeer(signaling);
    peerGreeted = false;
    if (localMicTrack) peer.attachLocalVoiceTrack(localMicTrack);
    if (screenHandle) void peer.setScreenShareTrack(screenHandle.track);
    refreshControl();
  }

  /**
   * Gets back to "waiting in the lobby" after the friend drops, so both players can return with
   * the same link: the host keeps the lobby open, the guest dials it again until it answers.
   */
  function recoverSession(): void {
    window.clearTimeout(dropTimer);
    dropTimer = 0;
    const transport = signaling;
    if (!transport || transport.kind !== 'tailcat' || handedOver) return;
    if (peer?.connectionState === 'connected') return;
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
    lobbyScene.setLocalSeat(localPeerId);
    signaling = transport;
    refreshShelf();
    // Joining is a click or key press, which is what the browser needs to start the helper.
    if (gamesWanted) void startHelperIfMissing();

    await ensureLocalMic();

    peer = createPeer(transport);
    if (localMicTrack) peer.attachLocalVoiceTrack(localMicTrack);
    if (screenHandle) void peer.setScreenShareTrack(screenHandle.track);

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
    btnMute.textContent = micMuted ? 'Unmute Mic' : 'Mute Mic';
    btnMute.classList.toggle('danger', micMuted);
  }

  btnMute.onclick = () => {
    micMuted = !micMuted;
    if (localMicTrack) localMicTrack.enabled = !micMuted;
    setMuteLabel();
    peer?.sendControl({ type: 'voice_state', peer_id: localPeerId, muted: micMuted });
  };

  function setShareLabel(): void {
    btnShare.textContent = screenHandle ? 'Stop Sharing' : 'Share Steam Window';
    btnShare.classList.toggle('active', screenHandle !== null);
  }

  function onLocalShareStopped(): void {
    screenHandle = null;
    lobbyScene.localScreen.setStream(null);
    void peer?.setScreenShareTrack(null);
    syncAgentConnection();
    refreshControl();
    sendScreenState();
    setShareLabel();
  }

  function bindScreenSink(): void {
    screenSink.onEnded = onLocalShareStopped;
  }

  btnShare.onclick = async () => {
    if (screenHandle) {
      screenHandle.stop();
      onLocalShareStopped();
      return;
    }
    sharePicking = true;
    try {
      if (!navigator.mediaDevices?.getDisplayMedia) {
        throw new Error(
          window.isSecureContext
            ? 'getDisplayMedia is not available in this browser.'
            : 'Screen sharing requires HTTPS or http://localhost:5173.',
        );
      }
      const plan = getHelperPlan();
      // Probe in parallel without awaiting so getDisplayMedia() runs synchronously inside the
      // click handler (preserving user activation, 0 ms delay, and no competing modal dialog).
      const helperProbe = plan.launchIfStopped ? probeHelper(agentUrlInput.value, agentTokenInput.value) : null;
      bindScreenSink();
      // The capture outlives this build across live updates, so it only ever calls the sink.
      const handle = await startSteamWindowCapture(() => screenSink.onEnded());
      screenHandle = handle;
      lobbyScene.localScreen.setStream(handle.stream, handle.label);
      await peer?.setScreenShareTrack(handle.track);
      if (helperProbe && !(await helperProbe)) launchHelper();
      syncAgentConnection();
      refreshControl();
      sendScreenState();
      setShareLabel();
    } catch (err) {
      setStatus(`Screen share cancelled: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      sharePicking = false;
    }
  };

  btnLayout.onclick = () => {
    layout = layout === 'co-watch' ? 'conversational' : 'co-watch';
    spatialTemplate.setLayout(layout);
    lobbyScene.applyLayout(layout);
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

  /** The helper is only needed, and only connected, while sharing (opted in / manual token), using the game shelf, or updating it. */
  function syncAgentConnection(): void {
    if ((screenHandle && getHelperPlan().connect) || gamesWanted || helperWanted) {
      if (!agent.enabled) agent.connect(agentUrlInput.value, agentTokenInput.value);
    } else if (agent.enabled) {
      // Neither is in use any more: the helper is no longer needed, so let it exit now.
      agent.disconnect(true);
    }
    syncAgentTarget();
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
    refreshControl();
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

  /** Downloads the helper setup. Running it installs the helper, or replaces an older one. */
  async function downloadHelper(): Promise<boolean> {
    try {
      const res = await fetch(`./${HELPER_INSTALLER_FILE}`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const file = personaliseInstaller(await res.text(), window.location.origin, window.location.href);
      const url = URL.createObjectURL(new Blob([file], { type: 'application/octet-stream' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = HELPER_INSTALLER_FILE;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
      writeStored(HELPER_OPT_IN_KEY, '1');
      refreshControl();
      agentStatus.textContent = agent.shelfOutdated
        ? `Helper: update downloaded — run ${HELPER_INSTALLER_FILE} to replace the old helper; this page reconnects by itself`
        : 'Helper: downloaded — run the file once, then share a window';
      return true;
    } catch (err) {
      agentStatus.textContent = `Helper: download failed (${err instanceof Error ? err.message : String(err)})`;
      return false;
    }
  }

  btnHelperDownload.onclick = () => void downloadHelper();

  btnHelperStart.onclick = async () => {
    writeStored(HELPER_OPT_IN_KEY, '1');
    refreshControl();
    if (screenHandle || gamesWanted) syncAgentConnection();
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
    const autoJoinPending = cancelAutoJoin !== null;
    cleanups.forEach((fn) => fn());
    cleanups.length = 0;
    const peerHandoff = peer?.detach() ?? null;
    peer = null;
    signalingSink.current = {};
    screenSink.onEnded = () => {};
    const agentWanted = agent.enabled;
    window.clearTimeout(helperTimer);
    agent.disconnect();
    gameDesk.releaseAll();
    golfCourse.releaseAll();
    const scene = lobbyScene.detachForHandoff();
    gameDesk.dispose();
    golfCourse.dispose();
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
        golf: { on: golfOn, state: golfState },
        autoJoinPending,
      },
      peer: peerHandoff,
      signaling,
      signalingSink,
      localMicStream,
      screen: screenHandle,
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
      (golfOn && golfCourse.busy) ||
      consoleFlow.armed ||
      sessionStarting ||
      sharePicking ||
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
        quietMs: () =>
          !lobbyScene.inVR && document.activeElement instanceof HTMLInputElement ? QUIET_TYPING_MS : QUIET_MS,
        cancelled: () => handedOver,
        lastInputMs: () => lastInputMs,
      });
      if (!quiet) return false;
      if (typeof nextMod.mountApp !== 'function' || nextMod.HANDOFF_CONTRACT !== HANDOFF_CONTRACT) {
        // Only a reload can get to this build, so it waits until there is no session to lose.
        const inUse = signaling !== null || screenHandle !== null || lobbyScene.inVR;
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

  if (shouldAutoUpdate(window.location.search)) cleanups.push(watchForUpdates(applyUpdate));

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
    setShareLabel();
    setLayoutLabel();
    lobbyScene.restoreViewState(h.scene?.view);
    bindScreenSink();
    if (screenHandle) lobbyScene.localScreen.setStream(screenHandle.stream, screenHandle.label);

    if (signaling) {
      bindSignalingSink();
      peer = createPeer(signaling, h.peer ?? undefined);
      peer.announceAdopted();
      btnCopyInvite.disabled = !signaling.inviteUrl;
    }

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
    refreshControl();
    if (!peer || peer.connectionState !== 'connected') setStatus(h.state.statusText || `Updated to build ${BUILD_ID}`);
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
    localHands: lobbyScene.localHandModes,
    remoteHands: remoteAvatar.getHandModes?.() ?? { left: 'hidden', right: 'hidden' },
    remoteVoicePeak: voiceEngine.getRemoteAudioPeak(`peer-${remotePeerId}`),
    peerState: peer?.connectionState ?? 'none',
    agentState: agent.state,
    controllable: { ...lobbyScene.controllableScreens },
    screenPositions: {
      local: lobbyScene.localScreen.group.position.toArray(),
      remote: lobbyScene.remoteScreen.group.position.toArray(),
    },
    layout,
    backdrop: lobbyScene.backdropId,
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
    tools: {
      gameTable: gameTableOn,
      deskVisible: gameDesk.group.visible,
      golf: golfOn,
      ...gamesMenuText(),
      ...helperMenuText(),
    },
    golf: { on: golfOn, state: golfState, ...golfCourse.snapshot },
    /** The course itself, for driving throws from automated tests. */
    golfCourse,
    /** Page coordinates of a point in the room in the flatscreen view, for automated tests. */
    roomToClientXY: (position: number[]) => {
      const p = new Vector3().fromArray(position).project(lobbyScene.camera);
      const rect = canvas.getBoundingClientRect();
      return { x: rect.left + ((p.x + 1) / 2) * rect.width, y: rect.top + ((1 - p.y) / 2) * rect.height };
    },
    wristMenuTarget: (target: MenuTarget) => lobbyScene.wristMenuTarget(target),
    /** The desk itself, for driving grabs from automated tests. */
    gameDesk,
    /** Page coordinates of a cartridge (`owner:appId`) in the flatscreen view, for automated tests. */
    cartClientXY: (key: string) => {
      const cart = gameDesk.snapshot.find((c) => c.key === key);
      if (!cart) return null;
      const p = new Vector3().fromArray(cart.position).project(lobbyScene.camera);
      const rect = canvas.getBoundingClientRect();
      return { x: rect.left + ((p.x + 1) / 2) * rect.width, y: rect.top + ((1 - p.y) / 2) * rect.height };
    },
    screenLimits: shareGovernor.limits,
    getTelemetry: () => peer?.getTelemetry() ?? null,
    applyUpdate,
  });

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
  }

  // Live telemetry HUD (1 Hz).
  let limitsAge = 0;
  const telemetryTimer = window.setInterval(async () => {
    if (!peer) {
      telemetryHud.innerHTML =
        `<span>Avatar: 0/0 pps</span><span>Voice: ${micMuted ? 'muted' : 'ready'}</span><span>Video: —</span><span>RTT: —</span>`;
      return;
    }
    // The shared window may have been resized. Limits are repeated because a friend whose page has
    // just updated itself has forgotten them.
    peer.refreshScreenTuning();
    if (remoteSharing && ++limitsAge % 5 === 0) sendScreenLimits();
    const t = await peer.getTelemetry();
    const rtt = t.rttMs !== null ? `${t.rttMs} ms` : '—';
    const voiceStr = micMuted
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
    telemetryHud.innerHTML =
      `<span>Avatar: ${Math.round(t.avatarTxPps)}/${Math.round(t.avatarRxPps)} pps</span>` +
      `<span>Voice: ${voiceStr}</span>` +
      `<span>ICE: ${t.candidatePair}</span>` +
      `<span>Video: ${vid}</span>` +
      `<span>RTT: ${rtt}</span>`;
  }, 1000);
  cleanups.push(() => window.clearInterval(telemetryTimer));

  listen('beforeunload', () => {
    teardownSession();
    agent.disconnect();
    faceDriver.dispose();
    remoteAvatar.dispose();
    voiceEngine.dispose();
    lobbyScene.dispose();
    gameDesk.dispose();
    golfCourse.dispose();
  });
}

if (!isHotLoading()) {
  mountApp(takeHandoff<AppHandoff>());
}
