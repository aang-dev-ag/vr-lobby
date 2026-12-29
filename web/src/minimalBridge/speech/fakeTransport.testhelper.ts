/** A `MinimalTransport` that answers from the test. */
import type { MinimalBridgePrefs, MinimalStream, MinimalTransport } from '../contracts.ts';
import type { BridgeFrame, Manifest } from '../wire.ts';

export const MANIFEST: Manifest = {
  executables: [{ id: 'cli', kind: 'oneshot-file' }],
  endpoints: [
    { id: 'ws', protocol: 'ws' },
    { id: 'http', protocol: 'http' },
    { id: 'tcp', protocol: 'tcp' },
  ],
  video: [],
  features: { web_fetch: true, open_url: true, file_read: true },
};

export class FakeStream implements MinimalStream {
  readonly id = 's1';
  readonly sent: Array<string | Uint8Array> = [];
  closed = false;
  onmessage: ((data: string | ArrayBuffer) => void) | null = null;
  onclose: ((code: number) => void) | null = null;
  onsend: ((data: string | Uint8Array) => void) | null = null;

  send(data: string | ArrayBufferView<ArrayBuffer>): void {
    const kept = typeof data === 'string' ? data : new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
    this.sent.push(kept);
    queueMicrotask(() => this.onsend?.(kept));
  }

  close(): void {
    this.closed = true;
  }

  /** What the server sends. */
  emit(data: string | Uint8Array): void {
    this.onmessage?.(typeof data === 'string' ? data : data.slice().buffer);
  }
}

type Frame = Record<string, unknown> & { type: string };

export function fakeTransport(options: { request?: (frame: Frame) => Record<string, unknown>; stream?: (stream: FakeStream) => void } = {}) {
  const requests: Frame[] = [];
  const opened: Array<{ id: string; query?: string; stream: FakeStream }> = [];
  const state = { state: 'connected', manifest: MANIFEST as Manifest | null };
  const transport = {
    get state() {
      return state.state;
    },
    get manifest() {
      return state.manifest;
    },
    request(frame: Frame) {
      requests.push(frame);
      return Promise.resolve().then(() => options.request?.(frame) as unknown as BridgeFrame);
    },
    openStream(open: { id: string; query?: string }) {
      const stream = new FakeStream();
      opened.push({ ...open, stream });
      options.stream?.(stream);
      return Promise.resolve(stream);
    },
  } as unknown as MinimalTransport;
  return { transport, requests, opened, state };
}

export function prefs(part: Partial<MinimalBridgePrefs> = {}): MinimalBridgePrefs {
  return { version: 1, video: {}, puppet_voices: {}, auto_approve: false, lend: false, remotes: [], ...part };
}
