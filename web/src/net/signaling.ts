import type { CallerEvent } from './newcomer.ts';
import { SIGNALING_MAX_FRAME_BYTES, isSignalingMessage, type SignalingMessage } from '../protocol/signalingMessages.ts';

export type SignalingRole = 'host' | 'guest';

export interface SignalingEvents {
  onStatus?: (status: string) => void;
  onPeerConnected?: () => void;
  onMessage?: (msg: SignalingMessage) => void;
  onPeerDisconnected?: (reason?: string) => void;
  onError?: (err: Error) => void;
  /**
   * Whether the friend's connection is alive now (net/newcomer.ts). While it is, the host lets nobody else
   * take their place. A page that does not say is taken to have none.
   */
  linkAlive?: () => boolean;
  /** Somebody dialled the host, and what became of them; `caller` counts up and says nothing of who it is. */
  onCaller?: (event: CallerEvent, caller: number) => void;
}

export interface SignalingTransport {
  readonly kind: 'tailcat' | 'local';
  readonly role: SignalingRole;
  readonly inviteUrl: string;
  start(events: SignalingEvents): Promise<void>;
  send(msg: SignalingMessage): Promise<void>;
  close(): void;
  /** The same lobby, for a guest to dial again after the host was gone for a while; null where there is no way back. */
  redial(): SignalingTransport | null;
}

export type { CallerEvent };

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * Encodes a signaling message as 4-byte big-endian length prefix + UTF-8 JSON bytes.
 */
export function encodeFramedMessage(msg: SignalingMessage): Uint8Array {
  const json = textEncoder.encode(JSON.stringify(msg));
  if (json.byteLength === 0 || json.byteLength > SIGNALING_MAX_FRAME_BYTES) {
    throw new Error(`Signaling frame size out of bounds: ${json.byteLength}`);
  }
  const out = new Uint8Array(4 + json.byteLength);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, json.byteLength, false);
  out.set(json, 4);
  return out;
}

/**
 * Incremental decoder for 4-byte BE length-prefixed UTF-8 JSON streams (Tailcat BrowserConn).
 */
export class FrameDecoder {
  private buffer = new Uint8Array(0);

  push(chunk: Uint8Array): SignalingMessage[] {
    if (chunk.byteLength === 0) return [];
    const merged = new Uint8Array(this.buffer.byteLength + chunk.byteLength);
    merged.set(this.buffer, 0);
    merged.set(chunk, this.buffer.byteLength);
    this.buffer = merged;

    const messages: SignalingMessage[] = [];
    let offset = 0;
    while (this.buffer.byteLength - offset >= 4) {
      const dv = new DataView(this.buffer.buffer, this.buffer.byteOffset + offset, 4);
      const len = dv.getUint32(0, false);
      if (len === 0 || len > SIGNALING_MAX_FRAME_BYTES) {
        this.buffer = new Uint8Array(0);
        throw new Error(`Invalid signaling frame length: ${len}`);
      }
      if (this.buffer.byteLength - offset - 4 < len) {
        break;
      }
      const slice = this.buffer.subarray(offset + 4, offset + 4 + len);
      const parsed: unknown = JSON.parse(textDecoder.decode(slice));
      if (!isSignalingMessage(parsed)) {
        throw new Error('Received invalid signaling message payload');
      }
      messages.push(parsed);
      offset += 4 + len;
    }

    if (offset > 0) {
      this.buffer = this.buffer.slice(offset);
    }
    return messages;
  }

  reset(): void {
    this.buffer = new Uint8Array(0);
  }
}
