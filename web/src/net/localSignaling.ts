import { isSignalingMessage, type SignalingMessage } from '../protocol/packets.ts';
import type { SignalingEvents, SignalingRole, SignalingTransport } from './signaling.ts';

interface LocalEnvelope {
  from: string;
  role: SignalingRole;
  kind: 'join' | 'ready' | 'msg' | 'leave';
  payload?: SignalingMessage;
}

/**
 * Same-origin BroadcastChannel signaling adapter (?transport=local&room=<id>)
 * for instant 2-tab local testing and automated verification without external relays.
 */
export class LocalSignaling implements SignalingTransport {
  readonly kind = 'local' as const;
  readonly role: SignalingRole;
  readonly room: string;
  readonly inviteUrl: string;

  private readonly tabId = Math.random().toString(36).slice(2, 10);
  private channel: BroadcastChannel | null = null;
  private peerConnected = false;
  private events: SignalingEvents = {};
  private closed = false;

  constructor(role: SignalingRole, room: string) {
    this.role = role;
    this.room = room;
    const url = new URL(window.location.href);
    url.hash = '';
    url.searchParams.set('transport', 'local');
    url.searchParams.set('room', room);
    url.searchParams.set('role', 'guest');
    this.inviteUrl = url.toString();
  }

  async start(events: SignalingEvents): Promise<void> {
    this.events = events;
    this.closed = false;
    const channel = new BroadcastChannel(`vr-lobby-local-${this.room}`);
    this.channel = channel;
    channel.onmessage = (ev: MessageEvent<LocalEnvelope>) => {
      if (this.closed) return;
      const env = ev.data;
      if (!env || env.from === this.tabId) return;
      if (env.kind === 'join' && this.role === 'host') {
        this.markConnected();
        this.post({ from: this.tabId, role: this.role, kind: 'ready' });
      } else if (env.kind === 'ready' && this.role === 'guest') {
        this.markConnected();
      } else if (env.kind === 'leave') {
        if (this.peerConnected) {
          this.peerConnected = false;
          this.events.onPeerDisconnected?.('local peer left');
        }
      } else if (env.kind === 'msg' && isSignalingMessage(env.payload)) {
        if (!this.peerConnected) this.markConnected();
        this.events.onMessage?.(env.payload);
      }
    };

    if (this.role === 'host') {
      events.onStatus?.(`Local room "${this.room}" ready — open guest tab`);
    } else {
      events.onStatus?.(`Joining local room "${this.room}"…`);
      this.post({ from: this.tabId, role: this.role, kind: 'join' });
    }
  }

  private markConnected(): void {
    if (this.peerConnected) return;
    this.peerConnected = true;
    this.events.onStatus?.(`Local peer connected (room "${this.room}")`);
    this.events.onPeerConnected?.();
  }

  private post(env: LocalEnvelope): void {
    this.channel?.postMessage(env);
  }

  async send(msg: SignalingMessage): Promise<void> {
    if (!this.channel || this.closed) {
      throw new Error('LocalSignaling is closed');
    }
    this.post({ from: this.tabId, role: this.role, kind: 'msg', payload: msg });
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      try {
        this.post({ from: this.tabId, role: this.role, kind: 'leave' });
        this.channel?.close();
      } catch {
        // ignore
      }
      this.channel = null;
    }
  }
}
