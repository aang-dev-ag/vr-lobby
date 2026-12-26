import './style.css';
import { Vector3 } from 'three';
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
  fetchEntryAssets,
  parkHandoff,
  swapBody,
  swapStylesheets,
  takeHandoff,
  watchForUpdates,
} from './live/hotUpdate.ts';
import { LocalSignaling } from './net/localSignaling.ts';
import type { SignalingEvents, SignalingRole, SignalingTransport } from './net/signaling.ts';
import {
  TailcatSignaling,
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
  encodeEyeGazeDeg,
  packBlinkFlags,
  type ControlMessage,
  type LobbyLayout,
  type WireHands,
} from './protocol/packets.ts';
import {
  DEFAULT_AGENT_URL,
  HELPER_INSTALLER_FILE,
  launchHelper,
  personaliseInstaller,
  probeHelper,
  DesktopAgentClient,
  describeCaptureTarget,
  type AgentInput,
} from './screen/desktopAgent.ts';
import { startSteamWindowCapture, type ScreenShareHandle } from './screen/screenCapture.ts';
import { LobbyScene, type SceneHandoff, type ScreenHit } from './scene/lobbyScene.ts';
import { HandVisual, handPoseToWire, type Handedness } from './xr/hands.ts';

/**
 * Everything a newer build needs to carry on where this one left off (see live/hotUpdate.ts).
 * Platform objects and plain data only; every field of `state` is optional to the reader.
 */
interface AppHandoff {
  state: {
    role: SignalingRole;
    localPeerId: number;
    remotePeerId: number;
    localDisplayName: string;
    remoteDisplayName: string;
    remoteMuted: boolean;
    micMuted: boolean;
    layout: LobbyLayout;
    avatarSeq: number;
    agentWanted: boolean;
    statusText: string;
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

const handoff = takeHandoff<AppHandoff>();

function $<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
}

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
const btnJoin = $<HTMLButtonElement>('btn-join');
const btnLocalTest = $<HTMLButtonElement>('btn-local-test');
const btnMute = $<HTMLButtonElement>('btn-mute');
const btnShare = $<HTMLButtonElement>('btn-share');
const btnLayout = $<HTMLButtonElement>('btn-layout');
const btnRecenter = $<HTMLButtonElement>('btn-recenter');
const btnEnterVR = $<HTMLButtonElement>('btn-enter-vr');
const btnTurnToggle = $<HTMLButtonElement>('btn-turn-toggle');
const btnControlToggle = $<HTMLButtonElement>('btn-control-toggle');
const btnUpdate = $<HTMLButtonElement>('btn-update');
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
let micMuted = handoff?.state.micMuted ?? false;
let layout: LobbyLayout = handoff?.state.layout ?? 'co-watch';
let remoteSharing = false;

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

const voiceEngine = new SpatialVoiceEngine();
const spatialTemplate = new SpatialTemplate(layout);
const remoteJitter = new PoseJitterBuffer({ playoutDelayMs: 60, maxExtrapolateMs: 120 });
const faceDriver: FaceDriver = avatarRegistry.createFaceDriver();
const remoteAvatar: AvatarRenderer = avatarRegistry.createRenderer(undefined, {
  displayName: remoteDisplayName,
  accentColor: 0xa78bfa,
  isLocal: false,
});
const remoteHands: Record<Handedness, HandVisual> = {
  left: new HandVisual(0xa78bfa),
  right: new HandVisual(0xa78bfa),
};
const tmpMouthPos = new Vector3();
let latestRemoteFace = createNeutralFaceFrame(0);

// --- Desktop control (pointer on a shared screen -> OS input via the local agent) ---

const AGENT_URL_KEY = 'vr-lobby.agentUrl';
const AGENT_TOKEN_KEY = 'vr-lobby.agentToken';
const DISPLAY_NAME_KEY = 'vr-lobby.displayName';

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

if (!handoff) {
  agentUrlInput.value = readStored(AGENT_URL_KEY) || DEFAULT_AGENT_URL;
  agentTokenInput.value = readStored(AGENT_TOKEN_KEY);
  // Rejoining (or reloading) keeps the nickname typed last time instead of the default.
  const storedName = readStored(DISPLAY_NAME_KEY).trim();
  if (storedName) nameInput.value = storedName.slice(0, 32);
}
nameInput.addEventListener('input', () => writeStored(DISPLAY_NAME_KEY, nameInput.value.trim()));

const agent = new DesktopAgentClient((state, detail) => {
  agentStatus.textContent =
    state === 'off'
      ? 'Helper: checked when you share a screen'
      : state === 'ready'
        ? `Helper: connected${detail ? ` (${detail})` : ''} — you can click your shared screen`
        : state === 'connecting'
          ? 'Helper: looking for it on this PC…'
          : `Helper: ${detail || 'not found'} — click Start helper (first time: Download helper and run it once)`;
  refreshControl();
});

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
  } else {
    lobbyScene.localScreen.setControlHint(
      agent.state === 'ready'
        ? 'Pointer only — this kind of share (browser tab) cannot be clicked; share a window or screen'
        : 'Pointer only — to click, open Desktop Control → Start helper (first time: Download helper)',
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
  if (hit) routeScreenInput(hit, { action: 'move' });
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
});

lobbyScene.scene.add(remoteAvatar.object, remoteHands.left.object, remoteHands.right.object);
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

function tick(dtSec: number, nowMs: number): void {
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
    },
    dtSec,
  );
  for (const side of ['left', 'right'] as const) {
    // Hands freeze briefly on packet loss like the head does, and disappear once the peer is silent.
    const hand = sampled && performance.now() - lastAvatarRxMs < 1000 ? sampled.hands[side] : null;
    if (!hand) {
      remoteHands[side].hide();
      continue;
    }
    const world = spatialTemplate.toWorldPose(remoteSeatIdx, hand.wristPos, hand.wristQuat);
    remoteHands[side].setPose({ wristPos: world.position, wristQuat: world.quaternion, joints: hand.joints });
  }

  // Sync HRTF voice listener + remote mouth source position every frame.
  const listener = lobbyScene.getListenerPose();
  voiceEngine.updateListener(listener.pos, listener.forward, listener.up);
  remoteAvatar.getMouthWorldPosition(tmpMouthPos);
  voiceEngine.setPeerPosition(`peer-${remotePeerId}`, tmpMouthPos);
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
  peerGreeted = false;
  peer?.close();
  peer = null;
  signaling?.close();
  signaling = null;
  signalingSink.current = {};
  remoteJitter.reset();
  voiceEngine.removePeer(`peer-${remotePeerId}`);
  remoteSharing = false;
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
      if (micMuted) peer?.sendControl({ type: 'voice_state', peer_id: localPeerId, muted: true });
      break;
    case 'layout_change':
      layout = msg.layout;
      spatialTemplate.setLayout(layout);
      lobbyScene.applyLayout(layout);
      setLayoutLabel();
      break;
    case 'screen_state':
      remoteSharing = msg.sharing;
      refreshControl();
      if (!msg.sharing) {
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
  }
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

const DROP_GRACE_MS = 6000;

/** Replaces the WebRTC peer with a fresh one on the same signaling transport. */
function resetPeer(): void {
  if (!signaling) return;
  window.clearTimeout(dropTimer);
  peer?.close();
  remoteJitter.reset();
  voiceEngine.removePeer(`peer-${remotePeerId}`);
  remoteSharing = false;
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
      setStatus(reason ? `Disconnected: ${reason}` : 'Peer disconnected', 'idle');
      recoverSession();
    },
    onError: (err) => {
      setStatus(`Signaling error: ${err.message}`, 'idle');
    },
  };
}

async function startSession(transport: SignalingTransport): Promise<void> {
  teardownSession();
  localDisplayName = nameInput.value.trim() || (transport.role === 'host' ? 'Host' : 'Guest');
  role = transport.role;
  localPeerId = role === 'host' ? 0 : 1;
  remotePeerId = role === 'host' ? 1 : 0;
  lobbyScene.setLocalSeat(localPeerId);
  signaling = transport;

  await ensureLocalMic();

  peer = createPeer(transport);
  if (localMicTrack) peer.attachLocalVoiceTrack(localMicTrack);
  if (screenHandle) void peer.setScreenShareTrack(screenHandle.track);

  setStatus('Starting signaling…', 'connecting');
  bindSignalingSink();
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
  try {
    if (!navigator.mediaDevices?.getDisplayMedia) {
      throw new Error(
        window.isSecureContext
          ? 'getDisplayMedia is not available in this browser.'
          : 'Screen sharing requires HTTPS or http://localhost:5173.',
      );
    }
    // Start the installed helper if it is not already running. This has to happen here, while
    // the click still counts as a user action, and before the share picker takes it.
    if (!(await probeHelper(agentUrlInput.value, agentTokenInput.value))) launchHelper();
    bindScreenSink();
    // The capture outlives this build across live updates, so it only ever calls the sink.
    const handle = await startSteamWindowCapture(() => screenSink.onEnded());
    screenHandle = handle;
    lobbyScene.localScreen.setStream(handle.stream, handle.label);
    await peer?.setScreenShareTrack(handle.track);
    syncAgentConnection();
    refreshControl();
    sendScreenState();
    setShareLabel();
  } catch (err) {
    setStatus(`Screen share cancelled: ${err instanceof Error ? err.message : String(err)}`);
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

/** The helper is only needed, and only connected, while this player shares a screen. */
function syncAgentConnection(): void {
  if (screenHandle) {
    if (!agent.enabled) agent.connect(agentUrlInput.value, agentTokenInput.value);
  } else if (agent.enabled) {
    // Sharing was stopped on purpose: the helper is no longer needed, so let it exit now.
    agent.disconnect(true);
  }
  syncAgentTarget();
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

btnHelperDownload.onclick = async () => {
  try {
    const res = await fetch(`./${HELPER_INSTALLER_FILE}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const file = personaliseInstaller(await res.text(), window.location.origin);
    const url = URL.createObjectURL(new Blob([file], { type: 'application/octet-stream' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = HELPER_INSTALLER_FILE;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
    agentStatus.textContent = 'Helper: downloaded — run the file once, then share a window';
  } catch (err) {
    agentStatus.textContent = `Helper: download failed (${err instanceof Error ? err.message : String(err)})`;
  }
};

btnHelperStart.onclick = () => {
  launchHelper();
  agentStatus.textContent = 'Helper: starting… (if nothing happens, run the downloaded setup once)';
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
  cleanups.forEach((fn) => fn());
  cleanups.length = 0;
  const peerHandoff = peer?.detach() ?? null;
  peer = null;
  signalingSink.current = {};
  screenSink.onEnded = () => {};
  const agentWanted = agent.enabled;
  agent.disconnect();
  const scene = lobbyScene.detachForHandoff();
  faceDriver.dispose();
  remoteAvatar.dispose();
  remoteHands.left.dispose();
  remoteHands.right.dispose();
  voiceEngine.dispose();
  return {
    state: {
      role,
      localPeerId,
      remotePeerId,
      localDisplayName,
      remoteDisplayName,
      remoteMuted,
      micMuted,
      layout,
      avatarSeq,
      agentWanted,
      statusText: statusText.textContent ?? '',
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

async function applyUpdate(): Promise<boolean> {
  if (updating || handedOver) return false;
  updating = true;
  try {
    const assets = await fetchEntryAssets();
    if (!assets) throw new Error('could not read the new build');
    if (assets.moduleUrl === import.meta.url) return false;
    setStatus('Applying update…');
    await swapStylesheets(assets.stylesheetUrls);
    parkHandoff(detachForHandoff());
    swapBody(assets.body);
    try {
      await import(/* @vite-ignore */ assets.moduleUrl);
    } catch (err) {
      // The old build is already stopped, so a full reload is the only way back to a working page.
      console.error('[vr-lobby] Live update failed; reloading:', err);
      window.location.reload();
    }
    return true;
  } catch (err) {
    console.warn('[vr-lobby] Update check failed:', err);
    return false;
  } finally {
    updating = false;
  }
}

const autoUpdate = params.get('autoupdate') !== '0';
btnUpdate.onclick = () => void applyUpdate();
cleanups.push(
  watchForUpdates((buildId) => {
    if (autoUpdate) {
      void applyUpdate();
    } else {
      btnUpdate.textContent = `Apply Update (${buildId})`;
      btnUpdate.classList.remove('hidden');
    }
  }),
);

/** Resumes the session handed over by the previous build. */
async function adoptHandoff(h: AppHandoff): Promise<void> {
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

  syncAgentConnection();
  refreshControl();
  if (!peer || peer.connectionState !== 'connected') setStatus(h.state.statusText || `Updated to build ${BUILD_ID}`);
  console.info(`[vr-lobby] Live update applied: now running build ${BUILD_ID}`);
}

(window as unknown as { __vrLobbyDiag?: () => unknown }).__vrLobbyDiag = () => ({
  buildId: BUILD_ID,
  inVR: lobbyScene.inVR,
  xrFramesRendered: lobbyScene.xrFramesRendered,
  baseLayerName: lobbyScene.baseLayerName,
  xrRigPose: lobbyScene.xrRigPose,
  seatLocalHead: lobbyScene.getSeatLocalHead(),
  remoteAvatarPosition: remoteAvatar.object.position.toArray(),
  headWorld: lobbyScene.getListenerPose().pos.toArray(),
  localHands: lobbyScene.localHandModes,
  remoteHands: { left: remoteHands.left.mode, right: remoteHands.right.mode },
  remoteVoicePeak: voiceEngine.getRemoteAudioPeak(`peer-${remotePeerId}`),
  peerState: peer?.connectionState ?? 'none',
  agentState: agent.state,
  controllable: { ...lobbyScene.controllableScreens },
  screenPositions: {
    local: lobbyScene.localScreen.group.position.toArray(),
    remote: lobbyScene.remoteScreen.group.position.toArray(),
  },
  layout,
  role,
  getTelemetry: () => peer?.getTelemetry() ?? null,
  applyUpdate,
});

if (handoff) {
  void adoptHandoff(handoff).catch((err) => {
    console.error('[vr-lobby] Could not resume after live update; reloading:', err);
    window.location.reload();
  });
} else {
  // Auto-join when opened via ?transport=local&room=<id>&role=guest or #invite=tc...
  const queryTransport = params.get('transport');
  if (queryTransport === 'local' && params.get('room')) {
    const queryRole: SignalingRole = params.get('role') === 'guest' ? 'guest' : 'host';
    const room = params.get('room')!;
    if (!readStored(DISPLAY_NAME_KEY).trim()) nameInput.value = queryRole === 'host' ? 'Host' : 'Guest';
    void startSession(new LocalSignaling(queryRole, room));
  } else if (readInviteFromHash()) {
    // Opened from the bookmarked lobby link: go straight in. Browsers only start audio after a
    // click or key press, so a fresh page load waits for the first one.
    const autoJoin = (): void => {
      const invite = readInviteFromHash();
      if (autoJoined || signaling || !invite) return;
      autoJoined = true;
      joinLobby(invite);
    };
    let autoJoined = false;
    if (navigator.userActivation?.hasBeenActive) {
      autoJoin();
    } else {
      setStatus('Lobby link detected — click anywhere or press a key to join');
      listen('click', autoJoin);
      listen('keydown', autoJoin);
    }
  }
}

// Live telemetry HUD (1 Hz).
const telemetryTimer = window.setInterval(async () => {
  if (!peer) {
    telemetryHud.innerHTML =
      `<span>Avatar: 0/0 pps</span><span>Voice: ${micMuted ? 'muted' : 'ready'}</span><span>Video: —</span><span>RTT: —</span>`;
    return;
  }
  const t = await peer.getTelemetry();
  const rtt = t.rttMs !== null ? `${t.rttMs} ms` : '—';
  const voiceStr = micMuted
    ? 'muted'
    : t.audioTxPackets > 0 || t.audioRxPackets > 0
      ? `${t.audioCodec.replace('audio/', '')} ${t.audioTxPackets}/${t.audioRxPackets}`
      : 'ready';
  const vid =
    t.videoRxFps !== null
      ? `${t.videoCodec.replace('video/', '')} ${t.videoRxFps}fps ${t.videoRxKbps ?? 0}k`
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
});
