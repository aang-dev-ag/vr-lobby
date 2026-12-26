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
import { LocalSignaling } from './net/localSignaling.ts';
import type { SignalingRole, SignalingTransport } from './net/signaling.ts';
import { TailcatSignaling, readInviteFromHash } from './net/tailcatSignaling.ts';
import { DEFAULT_ICE_SERVERS, WebRTCPeer } from './net/webrtcPeer.ts';
import {
  AVATAR_FLAG_HAS_EYE_GAZE,
  AVATAR_FLAG_HAS_FACE,
  AVATAR_FLAG_SPEAKING,
  encodeEyeGazeDeg,
  packBlinkFlags,
  type ControlMessage,
  type LobbyLayout,
} from './protocol/packets.ts';
import { startSteamWindowCapture, type ScreenShareHandle } from './screen/screenCapture.ts';
import { LobbyScene } from './scene/lobbyScene.ts';

function $<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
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

window.addEventListener('error', (ev) => {
  setStatus(`Error: ${ev.message || 'unknown runtime error'}`, 'idle');
});
window.addEventListener('unhandledrejection', (ev) => {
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
const turnDrawer = $<HTMLDivElement>('turn-drawer');
const turnUrlsInput = $<HTMLInputElement>('turn-urls');
const turnUserInput = $<HTMLInputElement>('turn-user');
const turnPassInput = $<HTMLInputElement>('turn-pass');
const inviteRow = $<HTMLDivElement>('invite-row');
const inviteInput = $<HTMLInputElement>('invite-input');
const btnConnectInvite = $<HTMLButtonElement>('btn-connect-invite');
const rmsMeter = $<HTMLDivElement>('rms-meter');
const driverLabel = $<HTMLSpanElement>('driver-label');
const canvas = $<HTMLCanvasElement>('scene-canvas');

const params = new URLSearchParams(window.location.search);

let role: SignalingRole = 'host';
let localPeerId = 0;
let remotePeerId = 1;
let localDisplayName = 'Player';
let remoteDisplayName = 'Friend';
let remoteMuted = false;
let micMuted = false;
let layout: LobbyLayout = 'co-watch';

let signaling: SignalingTransport | null = null;
let peer: WebRTCPeer | null = null;
let localMicStream: MediaStream | null = null;
let localMicTrack: MediaStreamTrack | null = null;
let screenHandle: ScreenShareHandle | null = null;
let avatarSeq = 0;
let lastAvatarTxMs = 0;

const voiceEngine = new SpatialVoiceEngine();
const spatialTemplate = new SpatialTemplate(layout);
const remoteJitter = new PoseJitterBuffer({ playoutDelayMs: 60, maxExtrapolateMs: 120 });
const faceDriver: FaceDriver = avatarRegistry.createFaceDriver();
const localAvatar: AvatarRenderer = avatarRegistry.createRenderer(undefined, {
  displayName: localDisplayName,
  accentColor: 0x38bdf8,
  isLocal: true,
});
const remoteAvatar: AvatarRenderer = avatarRegistry.createRenderer(undefined, {
  displayName: remoteDisplayName,
  accentColor: 0xa78bfa,
  isLocal: false,
});
const tmpMouthPos = new Vector3();
let latestRemoteFace = createNeutralFaceFrame(0);

const lobbyScene = new LobbyScene(canvas, {
  onFrame: (dtSec, nowMs) => tick(dtSec, nowMs),
  onXRVisibilityChange: (vis) => {
    setStatus(`WebXR visibility: ${vis} (session & WebRTC kept alive)`);
  },
  onXRSessionChange: (active) => {
    spatialTemplate.clearOrigin();
    localAvatar.object.visible = !active;
    btnEnterVR.textContent = active ? 'Exit VR' : 'Enter VR';
    btnEnterVR.classList.toggle('active', active);
    if (active) setXrBanner(null);
  },
  onXRReset: () => {
    spatialTemplate.clearOrigin();
    setStatus('VR recentered at seat');
  },
  onXRStatus: (msg, level) => {
    setStatus(msg);
    setXrBanner(msg, level);
  },
});

lobbyScene.scene.add(localAvatar.object);
lobbyScene.scene.add(remoteAvatar.object);
lobbyScene.setLocalSeat(role === 'host' ? 0 : 1);

// Seed default remote avatar at seat 1 so flatscreen preview immediately shows the 2-person lobby.
const initRemoteSeat = spatialTemplate.toWorldPose(1, [0, 0, 0], [0, 0, 0, 1]);
remoteAvatar.update(
  {
    pose: initRemoteSeat,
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

  const headPose = lobbyScene.getHeadPose();
  const { deltaPos, deltaRot } = spatialTemplate.toLocalDelta(headPose.position, headPose.quaternion);
  const localSeatIdx = role === 'host' ? 0 : 1;
  const remoteSeatIdx = role === 'host' ? 1 : 0;

  localAvatar.update(
    {
      pose: spatialTemplate.toWorldPose(localSeatIdx, deltaPos, deltaRot),
      face: localFace,
      displayName: localDisplayName,
      muted: micMuted,
      isLocal: true,
      accentColor: 0x38bdf8,
    },
    dtSec,
  );

  // Send compact binary avatar packet @ 30 Hz (33.3 ms interval).
  if (peer && nowMs - lastAvatarTxMs >= 33) {
    lastAvatarTxMs = nowMs;
    const flags =
      (localFace.hasFace ? AVATAR_FLAG_HAS_FACE : 0) |
      (localFace.hasEyeGaze ? AVATAR_FLAG_HAS_EYE_GAZE : 0) |
      (localFace.speaking && !micMuted ? AVATAR_FLAG_SPEAKING : 0);
    peer.sendAvatarPacket({
      peerId: localPeerId,
      flags,
      seq: avatarSeq++ & 0xffff,
      mediaTsMs: Math.floor(nowMs) >>> 0,
      deltaPosMm: [
        Math.round(deltaPos[0] * 1000),
        Math.round(deltaPos[1] * 1000),
        Math.round(deltaPos[2] * 1000),
      ],
      deltaRotQuat: deltaRot,
      eyeGaze: [encodeEyeGazeDeg(localFace.eyeGazeDeg[0]), encodeEyeGazeDeg(localFace.eyeGazeDeg[1])],
      blinkFlags: packBlinkFlags(localFace.leftBlink, localFace.rightBlink, localFace.openness),
      arkit52: localFace.hasFace ? localFace.arkit52 : undefined,
    });
  }

  // Sample remote avatar pose + face from jitter buffer.
  const sampled = remoteJitter.sample(performance.now());
  if (sampled) {
    latestRemoteFace = sampled.face;
    const worldPose = spatialTemplate.toWorldPose(remoteSeatIdx, sampled.posMeters, sampled.rotQuat);
    remoteAvatar.update(
      {
        pose: worldPose,
        face: sampled.face,
        displayName: remoteDisplayName,
        muted: remoteMuted,
        isLocal: false,
        accentColor: 0xa78bfa,
      },
      dtSec,
    );
  } else {
    remoteAvatar.update(
      {
        pose: spatialTemplate.toWorldPose(remoteSeatIdx, [0, 0, 0], [0, 0, 0, 1]),
        face: latestRemoteFace,
        displayName: remoteDisplayName,
        muted: remoteMuted,
        isLocal: false,
        accentColor: 0xa78bfa,
      },
      dtSec,
    );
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
  peer?.close();
  peer = null;
  signaling?.close();
  signaling = null;
  remoteJitter.reset();
  voiceEngine.removePeer(`peer-${remotePeerId}`);
  btnCopyInvite.disabled = true;
}

function handleControlMessage(msg: ControlMessage): void {
  switch (msg.type) {
    case 'peer_info':
      remotePeerId = msg.peer_id;
      remoteDisplayName = msg.display_name;
      break;
    case 'layout_change':
      layout = msg.layout;
      spatialTemplate.setLayout(layout);
      lobbyScene.applyLayout(layout);
      btnLayout.textContent = layout === 'co-watch' ? 'Layout: Co-Watch' : 'Layout: Conversational';
      break;
    case 'screen_state':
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

async function startSession(transport: SignalingTransport): Promise<void> {
  teardownSession();
  localDisplayName = nameInput.value.trim() || (transport.role === 'host' ? 'Host' : 'Guest');
  role = transport.role;
  localPeerId = role === 'host' ? 0 : 1;
  remotePeerId = role === 'host' ? 1 : 0;
  lobbyScene.setLocalSeat(localPeerId);
  signaling = transport;

  await ensureLocalMic();

  peer = new WebRTCPeer({
    role,
    peerId: localPeerId,
    displayName: localDisplayName,
    signaling: transport,
    iceServers: buildIceServers(),
    callbacks: {
      onStatus: (s) => setStatus(s),
      onConnectionState: (st) => {
        if (st === 'connected') setStatus('Connected (direct P2P WebRTC)', 'connected');
        else if (st === 'connecting') setStatus('Connecting WebRTC…', 'connecting');
        else if (st === 'failed' || st === 'disconnected') setStatus(`WebRTC ${st}`, 'idle');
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
      onAvatarPacket: (pkt, recvMs) => remoteJitter.pushPacket(pkt, recvMs),
    },
  });

  if (localMicTrack) peer.attachLocalVoiceTrack(localMicTrack);
  if (screenHandle) void peer.setScreenShareTrack(screenHandle.track);

  setStatus('Starting signaling…', 'connecting');
  try {
    await transport.start({
      onStatus: (s) => setStatus(s, 'connecting'),
      onPeerConnected: () => {
        void peer?.onSignalingConnected();
      },
      onMessage: (msg) => {
        void peer?.handleSignalingMessage(msg);
      },
      onPeerDisconnected: (reason) => {
        if (peer?.connectionState === 'connected') {
          console.info(
            '[vr-lobby] Signaling stream closed; direct WebRTC P2P + control DC remain active',
          );
          return;
        }
        setStatus(reason ? `Disconnected: ${reason}` : 'Peer disconnected', 'idle');
      },
      onError: (err) => {
        setStatus(`Signaling error: ${err.message}`, 'idle');
      },
    });
    if (transport.inviteUrl) {
      btnCopyInvite.disabled = false;
    }
  } catch (err) {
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
    void startSession(new TailcatSignaling({ role: 'guest', inviteAddr: hashInvite }));
    return;
  }
  inviteRow.classList.toggle('hidden');
};

btnConnectInvite.onclick = () => {
  const raw = inviteInput.value.trim();
  const tcMatch = raw.match(/#invite=([^&\s]+)/);
  const addr = tcMatch ? decodeURIComponent(tcMatch[1]) : raw;
  if (!addr.startsWith('tc')) {
    setStatus('Invite must be a tc... address or URL containing #invite=tc...');
    return;
  }
  inviteRow.classList.add('hidden');
  void startSession(new TailcatSignaling({ role: 'guest', inviteAddr: addr }));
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

btnMute.onclick = () => {
  micMuted = !micMuted;
  if (localMicTrack) localMicTrack.enabled = !micMuted;
  btnMute.textContent = micMuted ? 'Unmute Mic' : 'Mute Mic';
  btnMute.classList.toggle('danger', micMuted);
  peer?.sendControl({ type: 'voice_state', peer_id: localPeerId, muted: micMuted });
};

btnShare.onclick = async () => {
  if (screenHandle) {
    screenHandle.stop();
    screenHandle = null;
    lobbyScene.localScreen.setStream(null);
    await peer?.setScreenShareTrack(null);
    peer?.sendControl({ type: 'screen_state', peer_id: localPeerId, sharing: false, width: 0, height: 0 });
    btnShare.textContent = 'Share Steam Window';
    btnShare.classList.remove('active');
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
    const handle = await startSteamWindowCapture(() => {
      screenHandle = null;
      lobbyScene.localScreen.setStream(null);
      void peer?.setScreenShareTrack(null);
      peer?.sendControl({ type: 'screen_state', peer_id: localPeerId, sharing: false, width: 0, height: 0 });
      btnShare.textContent = 'Share Steam Window';
      btnShare.classList.remove('active');
    });
    screenHandle = handle;
    lobbyScene.localScreen.setStream(handle.stream, handle.label);
    await peer?.setScreenShareTrack(handle.track);
    peer?.sendControl({
      type: 'screen_state',
      peer_id: localPeerId,
      sharing: true,
      width: handle.width,
      height: handle.height,
      label: handle.label,
    });
    btnShare.textContent = 'Stop Sharing';
    btnShare.classList.add('active');
  } catch (err) {
    setStatus(`Screen share cancelled: ${err instanceof Error ? err.message : String(err)}`);
  }
};

btnLayout.onclick = () => {
  layout = layout === 'co-watch' ? 'conversational' : 'co-watch';
  spatialTemplate.setLayout(layout);
  lobbyScene.applyLayout(layout);
  btnLayout.textContent = layout === 'co-watch' ? 'Layout: Co-Watch' : 'Layout: Conversational';
  peer?.sendControl({ type: 'layout_change', layout });
};

btnRecenter.onclick = () => {
  const pose = lobbyScene.getHeadPose();
  spatialTemplate.recenter(pose.position, pose.quaternion);
  setStatus('Seat recentered');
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
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void refreshVRSupport();
});

(window as unknown as { __vrLobbyDiag?: () => unknown }).__vrLobbyDiag = () => ({
  inVR: lobbyScene.inVR,
  xrFramesRendered: lobbyScene.xrFramesRendered,
  baseLayerName: lobbyScene.baseLayerName,
  xrRigPose: lobbyScene.xrRigPose,
  localAvatarVisible: localAvatar.object.visible,
  remoteVoicePeak: voiceEngine.getRemoteAudioPeak(`peer-${remotePeerId}`),
  peerState: peer?.connectionState ?? 'none',
  layout,
  role,
  getTelemetry: () => peer?.getTelemetry() ?? null,
});

// Auto-join when opened via ?transport=local&room=<id>&role=guest or #invite=tc...
const queryTransport = params.get('transport');
if (queryTransport === 'local' && params.get('room')) {
  const queryRole: SignalingRole = params.get('role') === 'guest' ? 'guest' : 'host';
  const room = params.get('room')!;
  nameInput.value = queryRole === 'host' ? 'Host' : 'Guest';
  void startSession(new LocalSignaling(queryRole, room));
} else if (readInviteFromHash()) {
  setStatus('Invite detected in URL fragment — click "Join #invite" to connect');
}

// Live telemetry HUD (1 Hz).
setInterval(async () => {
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

window.addEventListener('beforeunload', () => {
  teardownSession();
  faceDriver.dispose();
  localAvatar.dispose();
  remoteAvatar.dispose();
  voiceEngine.dispose();
  lobbyScene.dispose();
});
