import { isSignalingMessage, type SignalingMessage } from '../protocol/signalingMessages.ts';
import { NewcomerGate } from './newcomer.ts';
import type { SignalingEvents, SignalingRole, SignalingTransport } from './signaling.ts';

/** How often a guest asks again for a host that has not answered. */
const JOIN_AGAIN_MS = 1000;

interface LocalEnvelope {
  from: string;
  role: SignalingRole;
  kind: 'join' | 'ready' | 'msg' | 'leave';
  payload?: SignalingMessage;
  /** The tab a host means, of the guests in the room: the others are not spoken to. A build from before this names none. */
  to?: string;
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
  /** The host's: which of the tabs that joined has the friend's place (net/newcomer.ts), as with the real signaling. */
  private gate: NewcomerGate<string> | null = null;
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
      if (this.role === 'host') return this.fromGuest(env);
      // A guest hears the host only, and only what is meant for it.
      if (env.role !== 'host' || (env.to !== undefined && env.to !== this.tabId)) return;
      if (env.kind === 'ready') {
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
      // The host's tab may not be there yet, or be loading again: asked until it answers, as the real link dials.
      const ask = (): void => {
        if (this.closed || this.channel !== channel || this.peerConnected) return;
        this.post({ from: this.tabId, role: this.role, kind: 'join' });
        setTimeout(ask, JOIN_AGAIN_MS);
      };
      ask();
    }
  }

  /** The host's side: several tabs may join, and one of them is the friend. */
  private fromGuest(env: LocalEnvelope): void {
    if (env.role !== 'guest') return;
    this.gate ??= new NewcomerGate<string>({
      alive: () => this.events.linkAlive?.() ?? false,
      accept: (tab, queued) => {
        this.peerConnected = false;
        this.markConnected();
        this.post({ from: this.tabId, role: this.role, kind: 'ready', to: tab });
        for (const msg of queued) this.events.onMessage?.(msg);
      },
      drop: () => undefined,
      onCaller: (event, caller) => this.events.onCaller?.(event, caller),
    });
    if (env.kind === 'join') {
      this.gate.arrive(env.from);
    } else if (env.kind === 'leave') {
      if (this.gate.closed(env.from) && this.gate.friend === null && this.peerConnected) {
        this.peerConnected = false;
        this.events.onPeerDisconnected?.('local peer left');
      }
    } else if (env.kind === 'msg' && isSignalingMessage(env.payload)) {
      // A guest that was here before this page was: its join was not heard.
      if (this.gate.friend === null) this.gate.arrive(env.from);
      if (this.gate.message(env.from, env.payload)) this.events.onMessage?.(env.payload);
    }
  }

  private markConnected(): void {
    if (this.peerConnected) return;
    this.peerConnected = true;
    // Only the signalling so far: the players are together once the page says "Connected".
    this.events.onStatus?.(`Local peer is joining (room "${this.room}")…`);
    this.events.onPeerConnected?.();
  }

  private post(env: LocalEnvelope): void {
    this.channel?.postMessage(env);
  }

  async send(msg: SignalingMessage): Promise<void> {
    if (!this.channel || this.closed) {
      throw new Error('LocalSignaling is closed');
    }
    const to = this.gate?.friend;
    this.post({ from: this.tabId, role: this.role, kind: 'msg', payload: msg, ...(to ? { to } : {}) });
  }

  redial(): SignalingTransport {
    return new LocalSignaling(this.role, this.room);
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.gate?.dispose();
      this.gate = null;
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
