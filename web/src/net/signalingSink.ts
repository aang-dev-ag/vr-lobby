/**
 * What the page does with what the signaling brings: a friend's page that reached the lobby, its messages,
 * and the stream's end. The transport outlives a live update, so it only ever calls a sink, and each build
 * puts its own handlers there.
 */
import type { SignalingMessage } from '../protocol/signalingMessages.ts';
import type { CallerEvent } from './newcomer.ts';
import type { SignalingEvents, SignalingRole } from './signaling.ts';

export interface SinkPeer {
  readonly connectionState: string;
  onSignalingConnected(): Promise<void>;
  handleSignalingMessage(msg: SignalingMessage): Promise<void>;
}

/** The friend's way into the room, followed and written down (diag/joinWatch.ts). */
export interface SinkWatch {
  alive(): boolean;
  reached(role: SignalingRole): void;
  caller(event: CallerEvent, caller: number): void;
  signallingClosed(reason: string | undefined, linkState: string): void;
}

export interface SignalingSinkOptions {
  peer: () => SinkPeer | null;
  role: () => SignalingRole;
  watch: SinkWatch;
  status: (text: string, state: 'idle' | 'connecting') => void;
  /** The transport said where it stands: its invite link may be there now. */
  onProgress: () => void;
  /** Whether a friend's page has reached this session before. */
  greeted: { get: () => boolean; set: (value: boolean) => void };
  /** Replaces the WebRTC peer with a fresh one on the same transport. */
  resetPeer: () => void;
  /** Gets back to waiting in the lobby, at once or after the grace a link that is still being made gets. */
  recover: (grace: boolean) => void;
}

export function createSignalingSink(o: SignalingSinkOptions): SignalingEvents {
  return {
    onStatus: (s) => {
      o.status(s, 'connecting');
      o.onProgress();
    },
    onPeerConnected: () => {
      // The friend came back on a new signaling stream: the old WebRTC connection is dead. While it was
      // alive, nobody was let in (net/newcomer.ts).
      if (o.greeted.get()) o.resetPeer();
      o.greeted.set(true);
      o.watch.reached(o.role());
      void o.peer()?.onSignalingConnected();
    },
    onMessage: (msg) => {
      void o.peer()?.handleSignalingMessage(msg);
    },
    linkAlive: () => o.watch.alive(),
    onCaller: (event, caller) => o.watch.caller(event, caller),
    onPeerDisconnected: (reason) => {
      const state = o.peer()?.connectionState;
      o.watch.signallingClosed(reason, state ?? 'none');
      if (state === 'connected') {
        console.info('[vr-lobby] Signaling stream closed; direct WebRTC P2P + control DC remain active');
        return;
      }
      if (state === 'connecting') {
        console.info('[vr-lobby] Signaling stream closed while WebRTC connecting; waiting grace period');
        o.recover(true);
        return;
      }
      o.status(reason ? `Disconnected: ${reason}` : 'Peer disconnected', 'idle');
      o.recover(false);
    },
    onError: (err) => {
      o.status(`Signaling error: ${err.message}`, 'idle');
    },
  };
}
