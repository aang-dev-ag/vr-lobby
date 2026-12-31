/**
 * Speech written down while it is spoken: the recording, sent to a speech
 * server through a socket its caller opens (`minimalBridge/speech/sttClient.ts`).
 *
 * The recording is kept here until the bridge has written all of it down. When the link drops, or
 * the bridge reports a failure, all of it is sent again on a new connection, so nothing that was
 * said is lost. There is no limit on its length.
 * Free of the DOM.
 */
import type { ListenControl, ListenEvent } from '../world/linkFrames.ts';
import { CLIP_RATE } from './clip.ts';

/** Audio is sent in pieces of at least this many samples (100 ms). */
const PIECE = CLIP_RATE / 10;
/** After a dropped link, and when sending a long recording again: one second a frame. */
const RESEND = CLIP_RATE;
const OPEN = 1;
const CLOSE_BAD_TOKEN = 4401;
/** Tries after the recording ended, before the caller is told. */
const ATTEMPTS = 6;
const RETRY_MS = 500;
const MAX_RETRY_MS = 4000;
/** The bridge waits for a busy speech server for two minutes and the length of the recording. */
const RESULT_MS = 5 * 60_000;

/** What of a `WebSocket` is used. */
export interface ListenSocket {
  readonly readyState: number;
  send(data: string | ArrayBufferView<ArrayBuffer>): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number }) => void) | null;
  onerror: (() => void) | null;
}

export interface ListenOptions {
  /** The socket's address; whoever makes the socket (`connect`) decides what it means. */
  url: string;
  /** The pairing token. */
  token: string;
  /** All that has been made of the recording so far. Its end may still change. */
  onText?: (text: string) => void;
  connect?: (url: string, protocols: string[]) => ListenSocket;
}

export class ListenError extends Error {
  /** `stt_failed`, `stt_timeout`, `stt_not_configured`, `bad_token` or `unreachable`. */
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ListenError';
    this.code = code;
  }
}

function toPcm16(samples: Float32Array): Int16Array<ArrayBuffer> {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) out[i] = Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767);
  return out;
}

export class ListenStream {
  private readonly options: ListenOptions;
  private socket: ListenSocket | null = null;
  /** The whole recording, in pieces of `PIECE` or more, and what is not a piece yet. */
  private readonly pieces: Int16Array<ArrayBuffer>[] = [];
  private pending: Int16Array<ArrayBuffer>[] = [];
  private pendingLength = 0;
  private length = 0;
  /** How many of `pieces` this connection has. */
  private sent = 0;
  private finals: string[] = [];
  private ended = false;
  private finalizeSent = false;
  private failures = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private waiting: { resolve: (text: string) => void; reject: (err: ListenError) => void } | null = null;
  private dead = false;

  constructor(options: ListenOptions) {
    this.options = options;
    this.open();
  }

  /** 16 kHz mono samples, as they are recorded. */
  push(samples: Float32Array): void {
    if (this.ended || this.dead || samples.length === 0) return;
    this.pending.push(toPcm16(samples));
    this.pendingLength += samples.length;
    this.length += samples.length;
    if (this.pendingLength >= PIECE) this.seal();
    this.flush();
  }

  /**
   * The recording is over: gives its text. After a rejection the recording is still here, and
   * calling this again tries once more.
   */
  finish(): Promise<string> {
    if (this.dead) return Promise.reject(new ListenError('stt_failed', 'This recording was thrown away.'));
    this.ended = true;
    this.seal();
    this.failures = 0;
    return new Promise((resolve, reject) => {
      this.waiting = { resolve, reject };
      if (this.socket) this.flush();
      else this.open();
    });
  }

  /** Throws the recording away. */
  cancel(): void {
    this.dead = true;
    this.pieces.length = 0;
    this.pending = [];
    this.drop();
  }

  private seal(): void {
    if (this.pendingLength === 0) return;
    const piece = new Int16Array(this.pendingLength);
    let at = 0;
    for (const part of this.pending) {
      piece.set(part, at);
      at += part.length;
    }
    this.pieces.push(piece);
    this.pending = [];
    this.pendingLength = 0;
  }

  private open(): void {
    clearTimeout(this.timer);
    this.sent = 0;
    this.finals = [];
    this.finalizeSent = false;
    const connect = this.options.connect ?? ((url, protocols) => new WebSocket(url, protocols) as ListenSocket);
    let socket: ListenSocket;
    try {
      socket = connect(this.options.url, ['token', this.options.token]);
    } catch {
      this.retry(new ListenError('unreachable', 'The bridge cannot be reached.'));
      return;
    }
    this.socket = socket;
    socket.onopen = () => this.flush();
    socket.onmessage = (ev) => this.receive(ev.data);
    socket.onerror = () => {};
    socket.onclose = (ev) => {
      if (ev.code === CLOSE_BAD_TOKEN) this.fail(new ListenError('bad_token', 'The pairing token is wrong. Pair again.'));
      else this.retry(new ListenError('unreachable', 'The link to the bridge was lost.'));
    };
  }

  private flush(): void {
    const socket = this.socket;
    if (!socket || socket.readyState !== OPEN) return;
    // Several pieces in one frame when there is a lot to catch up with.
    while (this.sent < this.pieces.length) {
      const from = this.sent;
      let samples = this.pieces[this.sent++].length;
      while (this.sent < this.pieces.length && samples + this.pieces[this.sent].length <= RESEND) {
        samples += this.pieces[this.sent++].length;
      }
      if (this.sent - from === 1) socket.send(this.pieces[from]);
      else {
        const frame = new Int16Array(samples);
        let at = 0;
        for (let i = from; i < this.sent; i++) {
          frame.set(this.pieces[i], at);
          at += this.pieces[i].length;
        }
        socket.send(frame);
      }
    }
    if (this.ended && this.waiting && !this.finalizeSent) {
      this.finalizeSent = true;
      const finalize: ListenControl = { type: 'Finalize' };
      socket.send(JSON.stringify(finalize));
      clearTimeout(this.timer);
      // A link that is silently dead would otherwise be waited on for ever.
      const limit = RESULT_MS + (this.length / CLIP_RATE) * 1000;
      this.timer = setTimeout(() => this.retry(new ListenError('stt_timeout', 'The bridge did not answer.')), limit);
    }
  }

  private receive(data: unknown): void {
    if (typeof data !== 'string') return;
    let event: ListenEvent;
    try {
      event = JSON.parse(data) as ListenEvent;
    } catch {
      return;
    }
    if (event.type === 'Error') {
      const error = new ListenError(event.code, event.message);
      if (event.code === 'stt_not_configured') this.fail(error);
      else this.retry(error);
      return;
    }
    if (event.type !== 'Results') return;
    const text = event.channel.alternatives[0]?.transcript ?? '';
    if (event.is_final && text) this.finals.push(text);
    const all = event.is_final ? this.finals : [...this.finals, text];
    this.options.onText?.(all.filter(Boolean).join(' '));
    if (event.from_finalize && this.finalizeSent) {
      const waiting = this.waiting;
      this.waiting = null;
      this.cancel();
      waiting?.resolve(this.finals.join(' '));
    }
  }

  private drop(): void {
    clearTimeout(this.timer);
    const socket = this.socket;
    this.socket = null;
    if (!socket) return;
    socket.onopen = socket.onmessage = socket.onclose = null;
    socket.close();
  }

  private retry(error: ListenError): void {
    this.drop();
    if (this.dead) return;
    this.failures++;
    // While the player speaks there is no one to tell: it keeps trying.
    if (this.waiting && this.failures >= ATTEMPTS) return this.fail(error);
    const wait = Math.min(MAX_RETRY_MS, RETRY_MS * 2 ** (this.failures - 1));
    this.timer = setTimeout(() => this.open(), wait);
  }

  /** Gives up for now. The recording stays. */
  private fail(error: ListenError): void {
    this.drop();
    const waiting = this.waiting;
    this.waiting = null;
    waiting?.reject(error);
  }
}
