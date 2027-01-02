/**
 * The connection with the friend, from the signaling that finds them to the WebRTC peer, and how it is got back when
 * it drops. It knows who the two players are (`session`), and tells the page what comes in and when the friend has
 * arrived or gone. A live update hands all of it to the next build without a break.
 */
import { ConnectionLog } from '../diag/connectionLog.ts';
import { FriendLog } from '../diag/friendLog.ts';
import { createJoinWatch } from '../diag/joinWatch.ts';
import type { SignalingEvents, SignalingRole, SignalingTransport } from '../net/signaling.ts';
import { createSignalingSink } from '../net/signalingSink.ts';
import { WebRTCPeer, type PeerHandoff, type WebRTCPeerCallbacks, type WebRTCPeerOptions } from '../net/webrtcPeer.ts';
import type { ControlMessage } from '../protocol/controlMessages.ts';
import { readStored, writeStored } from '../storedSettings.ts';
import type { Session } from './feature.ts';

/** When the friend joined and left, for the status page. */
const FRIEND_LOG_KEY = 'vr-lobby.friendLog';
const CONNECTION_LOG_KEY = 'vr-lobby.connectionLog';
/** A brief blip heals itself; a friend who reloaded or left does not. */
const DROP_GRACE_MS = 6000;

export type SayStatus = (text: string, state?: 'idle' | 'connecting' | 'connected') => void;
/** What arrives over the connection and is not the connection's own business. */
type Arriving = Pick<
  WebRTCPeerCallbacks,
  | 'onRemoteVoiceTrack' | 'onRemoteScreens' | 'onAvatarPacket' | 'onWorldOpen' | 'onWorldClose' | 'onWorldMessage'
  | 'onWorldState' | 'onAssetsOpen' | 'onAssetsClose' | 'onAssetChunk' | 'onAssetsDrained'
>;

export interface ConnectionEvents {
  /** A lobby is about to be opened or joined. */
  starting(): void;
  /** Who is who in the lobby is settled. */
  seated(): void;
  /** There is a new peer: the microphone and the screens go out over it. */
  peerMade(peer: WebRTCPeer): void;
  linked(): void;
  /** The friend's page has said who it is, and can be told what it has to know. */
  arrived(chatTrace: boolean): void;
  /** The friend said that they are leaving. */
  bye(): void;
  /** The connection is about to be closed, and has been. `ended`: the lobby with it. */
  closing(): void;
  closed(ended: boolean): void;
  /** There is a link for the friend, or none any more. */
  inviteChanged(): void;
  /** The lobby is open, over this transport. */
  opened(transport: SignalingTransport): void;
  /** A message of the friend's page. */
  control(msg: ControlMessage): void;
}

export interface ConnectionDeps {
  say: SayStatus;
  /** The name the player typed; '' for none. */
  typedName: () => string;
  /** The player's name until they join. */
  firstName: string;
  peerOptions: () => Pick<WebRTCPeerOptions, 'iceServers' | 'shareBitrate'>;
  ensureMic: () => Promise<void>;
  on: ConnectionEvents;
  arriving: Arriving;
  /** This build has handed over to a newer one. */
  gone: () => boolean;
}

export interface ConnectionState {
  role: SignalingRole;
  localPeerId: number;
  remotePeerId: number;
  localDisplayName: string;
  remoteDisplayName: string;
}

export interface ConnectionHandoff {
  peer: PeerHandoff | null;
  signaling: SignalingTransport | null;
  signalingSink: { current: SignalingEvents };
}

export type Connection = ReturnType<typeof createConnection>;

export function createConnection(deps: ConnectionDeps, handed: (ConnectionHandoff & { state: ConnectionState }) | null) {
  const { say, on, arriving } = deps;
  let role: SignalingRole = handed?.state.role ?? 'host';
  let localPeerId = handed?.state.localPeerId ?? 0;
  let remotePeerId = handed?.state.remotePeerId ?? 1;
  let localName = handed?.state.localDisplayName ?? deps.firstName;
  let friendName = handed?.state.remoteDisplayName ?? 'Friend';

  let signaling = handed?.signaling ?? null;
  /** Indirection so a long-lived signaling transport can be re-pointed at a newer build's handlers. */
  const sink: { current: SignalingEvents } = handed?.signalingSink ?? { current: {} };
  let peer: WebRTCPeer | null = null;
  /** True once the current `peer` has started a handshake; a returning friend then needs a fresh one. */
  let greeted = handed?.peer != null;
  let dropTimer = 0;
  /** A lobby is being opened or joined (including the microphone prompt). */
  let starting = false;

  const friendLog = new FriendLog({ read: () => readStored(FRIEND_LOG_KEY), write: (v) => writeStored(FRIEND_LOG_KEY, v) }, greeted);
  /** What happens to the connection, written down, and where a join stands. */
  const log = new ConnectionLog({ read: () => readStored(CONNECTION_LOG_KEY), write: (v) => writeStored(CONNECTION_LOG_KEY, v) });
  const watch = createJoinWatch({ log, status: say, peer: () => peer, together: greeted });

  const session: Session = {
    get isHost() {
      return role === 'host';
    },
    get localPeerId() {
      return localPeerId;
    },
    get remotePeerId() {
      return remotePeerId;
    },
    get localName() {
      return localName;
    },
    get friendName() {
      return friendName;
    },
    get connected() {
      return peer?.connectionState === 'connected';
    },
    send: (msg) => peer?.sendControl(msg),
    say: (text) => say(text),
  };

  function stopDropTimer(): void {
    window.clearTimeout(dropTimer);
    dropTimer = 0;
  }

  function linkStateChanged(state: RTCPeerConnectionState): void {
    stopDropTimer();
    // "Connected" is said once something arrives from the friend's page: the watch does that.
    watch.linkState(state);
    if (state === 'connected') {
      friendLog.connected(friendName);
      on.linked();
    } else if (state === 'failed') {
      friendLog.left();
      say('WebRTC failed', 'idle');
      recover();
    } else if (state === 'disconnected') {
      friendLog.dropped();
      say('WebRTC disconnected', 'idle');
      dropTimer = window.setTimeout(recover, DROP_GRACE_MS);
    }
  }

  function createPeer(transport: SignalingTransport, adopt?: PeerHandoff): WebRTCPeer {
    return new WebRTCPeer({
      role,
      peerId: localPeerId,
      displayName: localName,
      signaling: transport,
      ...deps.peerOptions(),
      ...(adopt !== undefined ? { adopt } : {}),
      callbacks: {
        ...arriving,
        onStatus: (text) => say(text),
        onConnectionState: linkStateChanged,
        onRemoteHello: (hello) => {
          remotePeerId = hello.peer_id;
          friendName = hello.display_name;
          watch.hello(hello.version);
        },
        onRemoteBye: () => {
          friendLog.left();
          on.bye();
        },
        onControlMessage: (msg) => {
          watch.heard('message');
          if (msg.type === 'peer_info') {
            remotePeerId = msg.peer_id;
            friendName = msg.display_name;
            on.arrived(msg.chat_trace === true);
          } else {
            on.control(msg);
          }
        },
        onAvatarPacket: (packet, recvMs) => {
          watch.heard('pose');
          arriving.onAvatarPacket?.(packet, recvMs);
        },
        onWorldMessage: (msg) => {
          watch.heard('message');
          arriving.onWorldMessage?.(msg);
        },
      },
    });
  }

  /** Ends the session: the friend, the connection and the lobby. */
  function close(): void {
    stopDropTimer();
    greeted = false;
    on.closing();
    friendLog.closed();
    if (signaling) watch.reset('session closed');
    peer?.close();
    peer = null;
    signaling?.close();
    signaling = null;
    sink.current = {};
    on.closed(true);
    on.inviteChanged();
  }

  /** Replaces the WebRTC peer with a fresh one on the same signaling transport. */
  function resetPeer(): void {
    if (!signaling) return;
    on.closing();
    stopDropTimer();
    // Only a friend who came back or gave no sign of life gets the peer replaced.
    friendLog.left();
    watch.reset('peer replaced');
    peer?.close();
    on.closed(false);
    peer = createPeer(signaling);
    greeted = false;
    on.peerMade(peer);
  }

  /**
   * Gets back to "waiting in the lobby" after the friend drops, so both players can return with
   * the same link: the host keeps the lobby open, the guest dials it again until it answers.
   */
  function recover(): void {
    stopDropTimer();
    const transport = signaling;
    if (deps.gone() || session.connected) return;
    friendLog.left();
    if (!transport || (role === 'host' && transport.kind !== 'tailcat')) return;
    if (role === 'host') {
      resetPeer();
      say('Friend left — lobby still open, waiting for them to come back', 'connecting');
      return;
    }
    const again = transport.redial();
    if (again) void start(again);
  }

  function bindSink(): void {
    sink.current = createSignalingSink({
      peer: () => peer,
      role: () => role,
      watch,
      status: say,
      onProgress: () => on.inviteChanged(),
      greeted: { get: () => greeted, set: (value) => (greeted = value) },
      resetPeer,
      // A link that is still being made gets a moment before the session is given up.
      recover: (grace) => {
        if (!grace) recover();
        else if (!dropTimer) dropTimer = window.setTimeout(recover, DROP_GRACE_MS);
      },
    });
  }

  /** Opens the lobby, or joins it, over this transport. What was open before is closed. */
  async function start(transport: SignalingTransport): Promise<void> {
    starting = true;
    try {
      await run(transport);
    } finally {
      // A newer attempt that replaced this one is still going.
      if (signaling === transport || signaling === null) starting = false;
    }
  }

  async function run(transport: SignalingTransport): Promise<void> {
    on.starting();
    close();
    localName = deps.typedName() || (transport.role === 'host' ? 'Host' : 'Guest');
    role = transport.role;
    localPeerId = role === 'host' ? 0 : 1;
    remotePeerId = role === 'host' ? 1 : 0;
    signaling = transport;
    on.seated();

    await deps.ensureMic();

    peer = createPeer(transport);
    on.peerMade(peer);

    say('Starting signaling…', 'connecting');
    watch.started(role);
    bindSink();
    // A guest dials until the friend shows up, which can take hours; that carries on across an update.
    if (transport.role === 'guest') starting = false;
    try {
      // The transport outlives this build across live updates, so it only ever calls the sink.
      await transport.start({
        onStatus: (s) => sink.current.onStatus?.(s),
        onPeerConnected: () => sink.current.onPeerConnected?.(),
        onMessage: (msg) => sink.current.onMessage?.(msg),
        onPeerDisconnected: (reason) => sink.current.onPeerDisconnected?.(reason),
        onError: (err) => sink.current.onError?.(err),
        linkAlive: () => sink.current.linkAlive?.() ?? false,
        onCaller: (event, caller) => sink.current.onCaller?.(event, caller),
      });
      if (signaling !== transport) return;
      on.opened(transport);
    } catch (err) {
      if (signaling !== transport) return;
      say(`Failed to start signaling: ${err instanceof Error ? err.message : String(err)}`, 'idle');
    }
  }

  return {
    session,
    friendLog,
    log,
    watch,
    get peer(): WebRTCPeer | null {
      return peer;
    },
    get role(): SignalingRole {
      return role;
    },
    /** How the friend finds this page; null while no lobby is open. */
    get signaling(): SignalingTransport | null {
      return signaling;
    },
    /** A friend's page has reached this session. */
    get greeted(): boolean {
      return greeted;
    },
    /** The connection is being made or repaired, which a live update would cut off. */
    get busy(): boolean {
      return starting || dropTimer !== 0 || peer?.connectionState === 'connecting';
    },
    start,
    close,
    rename(name: string): void {
      localName = name;
      session.send({ type: 'peer_info', peer_id: localPeerId, display_name: name, platform: 'web', seat_index: localPeerId, chat_trace: true });
    },
    /** Goes on with what the build before handed over. `lost`: not with the peer, whose world is gone. */
    adopt(before: PeerHandoff | null, lost: boolean): void {
      if (!signaling) return;
      bindSink();
      peer = createPeer(signaling, before ?? undefined);
      if (lost) {
        peer.close();
        recover();
      } else {
        peer.announceAdopted();
      }
      on.inviteChanged();
    },
    state: (): ConnectionState => ({ role, localPeerId, remotePeerId, localDisplayName: localName, remoteDisplayName: friendName }),
    /** Lets go of everything without closing it, for the next build. */
    handOver(): ConnectionHandoff {
      stopDropTimer();
      watch.dispose();
      const handoff = { peer: peer?.detach() ?? null, signaling, signalingSink: sink };
      peer = null;
      sink.current = {};
      return handoff;
    },
  };
}
