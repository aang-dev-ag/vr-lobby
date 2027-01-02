/**
 * Fetches the files of accepted offers from the friend's page, one after the other, each from where it stopped. Files
 * that are in the store already are not fetched. While the friend is away it waits, and goes on when they are back.
 */
import type { FileStore } from '../files/store.ts';
import { decodeChunk } from './chunk.ts';
import type { FileMessage, SharedFile } from './messages.ts';
import { PIECE_BYTES, type Parts } from './parts.ts';

/** Nothing came for so long although the channel is open: asked for again. */
const STALL_MS = 20_000;

export interface Wanted {
  id: string;
  files: readonly SharedFile[];
}

export interface ReceiverOptions {
  store: Pick<FileStore, 'has' | 'put'>;
  parts: Parts;
  say: (message: FileMessage) => void;
  /** The two pages have greeted. Before that nothing is asked for: `opened` does it. */
  met: () => boolean;
  /** So many bytes of the offer are here. */
  progress: (id: string, got: number) => void;
  /** All files are in the store. */
  finished: (id: string) => void;
  failed: (id: string, problem: string) => void;
  now?: () => number;
}

interface Fetching {
  /** Of the last request for it. */
  n: number;
  id: string;
  file: SharedFile;
  received: number;
  /** Of the offer's files before this one. */
  before: number;
  piece: Uint8Array<ArrayBuffer>;
  writes: Array<Promise<void>>;
  progressMs: number;
  settle: (problem: Error | null) => void;
}

/** Not a fault: the player stopped it, or the page goes. */
const STOPPED = new Error('stopped');

const sizeOfPiece = (file: SharedFile, index: number): number => Math.max(0, Math.min(PIECE_BYTES, file.size - index * PIECE_BYTES));

export function createReceiver({ store, parts, say, met, progress, finished, failed, now = () => performance.now() }: ReceiverOptions) {
  const queue: Wanted[] = [];
  let working = false;
  let fetching: Fetching | null = null;
  /** Counts requests. Starts anywhere, so that a chunk for the page before this one is not taken for ours. */
  let requests = Math.floor(Math.random() * 1e9);

  const ask = (): void => {
    if (!fetching || !met()) return;
    fetching.n = ++requests;
    fetching.progressMs = now();
    say({ t: 'need', n: fetching.n, id: fetching.id, hash: fetching.file.hash, offset: fetching.received });
  };

  const wanted = (share: Wanted): boolean => queue.includes(share);

  /** Until all of it is in `parts`. */
  async function fetchParts(share: Wanted, file: SharedFile, before: number): Promise<void> {
    const here = Math.min(await parts.count(file.hash), Math.ceil(file.size / PIECE_BYTES));
    if (!wanted(share)) throw STOPPED;
    const received = Math.min(file.size, here * PIECE_BYTES);
    progress(share.id, before + received);
    if (received === file.size) return;
    const writes: Array<Promise<void>> = [];
    try {
      await new Promise<void>((resolve, reject) => {
        fetching = {
          n: 0,
          id: share.id,
          file,
          received,
          before,
          piece: new Uint8Array(sizeOfPiece(file, here)),
          writes,
          progressMs: now(),
          settle: (problem) => (problem ? reject(problem) : resolve()),
        };
        ask();
      });
    } finally {
      fetching = null;
      await Promise.allSettled(writes);
    }
    await Promise.all(writes);
  }

  async function fetchFile(share: Wanted, file: SharedFile, before: number): Promise<void> {
    if (await store.has(file.hash)) return;
    for (let attempt = 0; attempt < 2; attempt++) {
      await fetchParts(share, file, before);
      const whole = file.size === 0 ? new Blob([]) : await parts.join(file.hash, Math.ceil(file.size / PIECE_BYTES));
      const right = whole?.size === file.size && (await store.put(whole)) === file.hash;
      await parts.drop(file.hash);
      if (right) return;
    }
    throw new Error(`${file.path} arrived damaged, twice`);
  }

  async function work(): Promise<void> {
    if (working) return;
    working = true;
    for (let share = queue[0]; share; share = queue[0]) {
      let problem: string | null = null;
      try {
        let before = 0;
        for (const file of share.files) {
          await fetchFile(share, file, before);
          if (!wanted(share)) throw STOPPED;
          before += file.size;
          progress(share.id, before);
        }
      } catch (err) {
        if (err !== STOPPED) problem = (err as { name?: unknown } | null)?.name === 'QuotaExceededError' ? 'there is not enough room in this browser' : err instanceof Error ? err.message : String(err);
      }
      const at = queue.indexOf(share);
      if (at < 0) continue;
      queue.splice(at, 1);
      if (problem === null) finished(share.id);
      else failed(share.id, problem);
    }
    working = false;
  }

  return {
    start(share: Wanted): void {
      if (queue.some(({ id }) => id === share.id)) return;
      queue.push(share);
      void work();
    },
    stop(id: string): void {
      const at = queue.findIndex((share) => share.id === id);
      if (at >= 0) queue.splice(at, 1);
      if (fetching?.id === id) fetching.settle(STOPPED);
    },
    /** The friend's page is there, or there again. */
    opened: ask,
    bytes(message: Uint8Array): void {
      const chunk = decodeChunk(message);
      const now_ = fetching;
      if (!chunk || chunk.n !== now_?.n || chunk.offset !== now_.received || now_.received + chunk.payload.length > now_.file.size) return;
      let { payload } = chunk;
      while (payload.length > 0) {
        const index = Math.floor(now_.received / PIECE_BYTES);
        const at = now_.received - index * PIECE_BYTES;
        const taken = payload.subarray(0, now_.piece.length - at);
        now_.piece.set(taken, at);
        now_.received += taken.length;
        payload = payload.subarray(taken.length);
        if (at + taken.length < now_.piece.length) break;
        const write = parts.put(now_.file.hash, index, now_.piece);
        write.catch((err: unknown) => now_.settle(err instanceof Error ? err : new Error(String(err))));
        now_.writes.push(write);
        now_.piece = new Uint8Array(sizeOfPiece(now_.file, index + 1));
      }
      now_.progressMs = now();
      const got = now_.before + now_.received;
      say({ t: 'ack', n: now_.n, offset: now_.received, got });
      progress(now_.id, got);
      if (now_.received === now_.file.size) now_.settle(null);
    },
    none(n: number): void {
      if (fetching?.n === n) fetching.settle(new Error(`${fetching.file.path} is not there any more on the other side`));
    },
    /** Once in a while. */
    look(): void {
      if (fetching && now() - fetching.progressMs > STALL_MS) ask();
    },
    dispose(): void {
      queue.length = 0;
      fetching?.settle(STOPPED);
    },
  };
}
