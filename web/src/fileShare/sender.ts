/** Sends the friend's page the file it asked for, from where it asked, as fast as the connection takes it (flow.ts). */
import { CHUNK_BYTES, encodeChunk } from './chunk.ts';
import { createFlow } from './flow.ts';
import type { FileMessage, NeedMessage } from './messages.ts';

/** Read from the disk at once. */
const BLOCK_BYTES = 16 * CHUNK_BYTES;

export interface Wire {
  say(message: FileMessage): void;
  /** Throws when it cannot be sent. */
  bytes(chunk: Uint8Array<ArrayBuffer>): void;
}

export interface SenderOptions {
  wire: Wire;
  /** What may be sent: null for anything that is not offered, or not here any more. */
  file: (need: NeedMessage) => Promise<Blob | null>;
  now?: () => number;
}

export function createSender({ wire, file, now = () => performance.now() }: SenderOptions) {
  const flow = createFlow();
  /** What is being sent; another in its place ends the work on it. */
  let current: NeedMessage | null = null;
  let wake: (() => void) | null = null;

  const replace = (need: NeedMessage | null): void => {
    current = need;
    flow.restart();
    wake?.();
  };

  async function send(need: NeedMessage): Promise<void> {
    const blob = await file(need);
    if (current !== need) return;
    if (!blob || need.offset >= blob.size) return wire.say({ t: 'none', n: need.n });
    for (let from = need.offset; from < blob.size; from += BLOCK_BYTES) {
      const block = new Uint8Array(await blob.slice(from, from + BLOCK_BYTES).arrayBuffer());
      for (let at = 0; at < block.length; at += CHUNK_BYTES) {
        while (current === need && !flow.room) await new Promise<void>((resolve) => (wake = resolve));
        if (current !== need) return;
        const part = block.subarray(at, at + CHUNK_BYTES);
        wire.bytes(encodeChunk(need.n, from + at, part));
        flow.sent(part.length, now());
      }
    }
  }

  return {
    need(need: NeedMessage): void {
      replace(need);
      send(need).catch((err: unknown) => {
        console.warn('[files] a file could not be sent:', err);
        // A closed channel throws too: then nobody hears this, and the friend's page asks again once it is back.
        if (current === need) wire.say({ t: 'none', n: need.n });
      });
    },
    /** The offer that the file being sent is of; null when it is another one by now. */
    ack(n: number, offset: number): string | null {
      if (current?.n !== n) return null;
      flow.acked(offset - current.offset, now());
      wake?.();
      return current.id;
    },
    /** Ends what is being sent of this offer, or whatever it is. */
    stop(id?: string): void {
      if (id === undefined || current?.id === id) replace(null);
    },
  };
}
