import { afterEach, expect, it, vi } from 'vitest';
import { createFileStore, memoryShelf } from '../files/store.ts';
import { memoryBackend } from '../store/db.ts';
import { createStore } from '../store/store.ts';
import { createFileShare, type Channel, type FileShare, type FileShareDeps, type ShareView } from './host.ts';
import { shareKind } from './kept.ts';
import { PIECE_BYTES, type Parts } from './parts.ts';

const open: FileShare[] = [];
afterEach(() => open.splice(0).forEach((share) => share.dispose()));

interface End extends Channel {
  other: End | null;
  bytesSent: number;
}

/** Both ends of a channel; `cut` closes it, with what is on its way lost. */
function wire(): { a: End; b: End; cut: () => void } {
  const end = (): End => ({
    readyState: 'open',
    binaryType: 'arraybuffer',
    onmessage: null,
    other: null,
    bytesSent: 0,
    send(data: unknown) {
      if (this.readyState !== 'open') throw new Error('closed');
      const copy = typeof data === 'string' ? data : (data as Uint8Array<ArrayBuffer>).slice().buffer;
      if (typeof copy !== 'string') this.bytesSent += copy.byteLength;
      setTimeout(() => {
        if (this.readyState === 'open') this.other?.onmessage?.call(null as never, { data: copy } as MessageEvent);
      }, 0);
    },
  });
  const a = end();
  const b = end();
  a.other = b;
  b.other = a;
  return { a, b, cut: () => void ((a as { readyState: string }).readyState = (b as { readyState: string }).readyState = 'closed') };
}

function memoryParts(): Parts & { pieces: Map<string, Uint8Array<ArrayBuffer>> } {
  const pieces = new Map<string, Uint8Array<ArrayBuffer>>();
  return {
    pieces,
    async count(hash) {
      let count = 0;
      while (pieces.has(`${hash}/${count}`)) count++;
      return count;
    },
    put: async (hash, index, piece) => void pieces.set(`${hash}/${index}`, piece),
    join: async (hash, count) => new Blob(Array.from({ length: count }, (_, i) => pieces.get(`${hash}/${i}`)!)),
    async drop(hash) {
      for (const key of pieces.keys()) if (key.startsWith(hash)) pieces.delete(key);
    },
    only: async () => {},
  };
}

/** What one browser keeps, and the page on it, which can be loaded again. */
function browser(name: string) {
  const db = createStore(memoryBackend());
  const store = createFileStore(memoryShelf());
  const parts = memoryParts();
  const said: string[] = [];
  const asks = vi.fn();
  const got: ShareView[] = [];
  const one = {
    store,
    parts,
    said,
    asks,
    got,
    line: null as End | null,
    share: null! as FileShare,
    async load(more: Partial<FileShareDeps> = {}): Promise<FileShare> {
      one.share?.dispose();
      one.share = createFileShare({ friendName: () => (name === 'Ann' ? 'Ben' : 'Ann'), channel: () => one.line, say: (text) => void said.push(text), asks, store, parts, kept: await db.collection(shareKind), room: async () => 1e9, ...more });
      open.push(one.share);
      one.share.receiver('file', { question: ({ name: what }) => `Take ${what}?`, received: async (offer) => void got.push(offer) });
      return one.share;
    },
    async give(files: Record<string, Uint8Array<ArrayBuffer>>, key = 'k'): Promise<string> {
      const listed = [];
      for (const [path, bytes] of Object.entries(files)) listed.push({ path, hash: await store.put(new Blob([bytes])), size: bytes.length });
      return one.share.offer({ kind: 'file', key, name: Object.keys(files)[0]!, files: listed });
    },
  };
  return one;
}

async function two() {
  const ann = browser('Ann');
  const ben = browser('Ben');
  await ann.load();
  await ben.load();
  const join = () => {
    const { a, b, cut } = wire();
    ann.line = a;
    ben.line = b;
    ann.share.look();
    ben.share.look();
    return { a, b, cut };
  };
  return { ann, ben, join };
}

const bytes = (length: number, seed = 1): Uint8Array<ArrayBuffer> => Uint8Array.from({ length }, (_, i) => (i * 31 + seed * (i >> 8)) & 255);
const state = (share: FileShare): string => share.list().map((s) => `${s.name}:${s.state}`).join();
const until = (check: () => void) => vi.waitFor(check, { timeout: 8000, interval: 5 });

it('asks the friend, and brings all files over once they say yes', async () => {
  const { ann, ben, join } = await two();
  join();
  const files = { 'film.mp4': bytes(PIECE_BYTES * 2 + 77), 'notes/empty.txt': bytes(0), 'notes/short.txt': bytes(5, 3) };
  await ann.give(files);
  await until(() => expect(ben.asks).toHaveBeenCalledOnce());
  expect(ben.share.question(ben.share.list()[0]!)).toBe('Take film.mp4?');
  expect(ben.line!.other!.bytesSent).toBe(0);

  await ben.share.accept(ben.share.list()[0]!.id);
  await until(() => expect(state(ann.share)).toBe('film.mp4:done'));
  expect(state(ben.share)).toBe('film.mp4:done');
  expect(ben.got).toHaveLength(1);
  for (const { path, hash } of ben.got[0]!.files) expect(new Uint8Array(await (await ben.store.get(hash))!.arrayBuffer())).toEqual(files[path as keyof typeof files]);
  expect(ben.parts.pieces.size).toBe(0);
  expect(ann.said).toContain('Ben has film.mp4 now');
});

it('an offer waits for a friend who is away, and one taken back meanwhile is never asked about', async () => {
  const { ann, ben, join } = await two();
  await ann.give({ 'a.txt': bytes(3) }, 'a');
  await ann.give({ 'b.txt': bytes(4) }, 'b');
  ann.share.withdraw('file', 'a');
  await ann.load();
  join();
  await until(() => expect(state(ben.share)).toBe('b.txt:offered'));

  const { cut } = { cut: () => void ((ann.line as { readyState: string }).readyState = (ben.line as { readyState: string }).readyState = 'closed') };
  cut();
  ann.share.look();
  ben.share.look();
  ann.share.withdraw('file', 'b');
  join();
  await until(() => expect(state(ben.share)).toBe(''));
});

it('goes on where it stopped after the connection dropped and after a reload', async () => {
  const { ann, ben, join } = await two();
  const first = join();
  const size = PIECE_BYTES * 3;
  await ann.give({ 'film.mp4': bytes(size) });
  await until(() => expect(ben.share.list()).toHaveLength(1));
  await ben.share.accept(ben.share.list()[0]!.id);
  await until(() => expect(ben.parts.pieces.size).toBeGreaterThan(0));
  first.cut();
  ann.share.look();
  ben.share.look();
  await ben.load();
  const second = join();
  await until(() => expect(state(ann.share)).toBe('film.mp4:done'));
  expect(ben.got).toHaveLength(1);
  // The whole pieces that were there did not come again.
  expect(second.a.bytesSent).toBeLessThan(size * 1.01 - PIECE_BYTES);
});

it('a no reaches the other, also in the middle of a download', async () => {
  const { ann, ben, join } = await two();
  join();
  await ann.give({ 'a.txt': bytes(3) }, 'a');
  await until(() => expect(ben.share.list()).toHaveLength(1));
  ben.share.decline(ben.share.list()[0]!.id);
  await until(() => expect(state(ann.share)).toBe('a.txt:declined'));
  expect(state(ben.share)).toBe('');

  await ann.give({ 'big.bin': bytes(PIECE_BYTES * 4) }, 'b');
  await until(() => expect(ben.share.list()).toHaveLength(1));
  const { id } = ben.share.list()[0]!;
  await ben.share.accept(id);
  await until(() => expect(ann.line!.bytesSent).toBeGreaterThan(PIECE_BYTES));
  ben.share.decline(id);
  await until(() => expect(state(ann.share)).toBe('a.txt:declined,big.bin:declined'));
  const sent = ann.line!.bytesSent;
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(ann.line!.bytesSent).toBe(sent);
  expect(ben.got).toHaveLength(0);
});

it('what is here already does not come again, and a later offer of the same key takes the place of the earlier', async () => {
  const { ann, ben, join } = await two();
  join();
  const old = bytes(50_000);
  await ben.store.put(new Blob([old]));
  await ann.give({ 'plugin.js': bytes(10) });
  await until(() => expect(state(ben.share)).toBe('plugin.js:offered'));
  await ann.give({ 'plugin2.js': bytes(20), 'art.png': old });
  await until(() => expect(state(ben.share)).toBe('plugin2.js:offered'));
  await ben.share.accept(ben.share.list()[0]!.id);
  await until(() => expect(state(ann.share)).toBe('plugin2.js:done'));
  expect(ann.line!.bytesSent).toBeLessThan(100);
});

it('says on both sides what went wrong, and can be tried again', async () => {
  const { ann, ben, join } = await two();
  await ben.load({ room: async () => 10 });
  join();
  await ann.give({ 'a.bin': bytes(50) });
  await until(() => expect(ben.share.list()).toHaveLength(1));
  const { id } = ben.share.list()[0]!;
  await ben.share.accept(id);
  expect(ben.share.list()[0]!.problem).toContain('not enough room');
  await until(() => expect(ann.share.stateOf('file', 'k')?.state).toBe('failed'));
  // The file goes missing on the other side.
  await ben.load();
  await ann.store.keep('share', []);
  join();
  await ben.share.accept(id);
  await until(() => expect(ben.share.list()[0]!.problem).toContain('not there any more'));
  await ann.store.put(new Blob([bytes(50)]));
  await ben.share.accept(id);
  await until(() => expect(state(ann.share)).toBe('a.bin:done'));
});

it('a kind of offer nobody takes yet waits, and one whose receiver fails is handed over again', async () => {
  const { ann, ben, join } = await two();
  join();
  const files = [{ path: 'p.js', hash: await ann.store.put(new Blob(['x'])), size: 1 }];
  await ann.share.offer({ kind: 'plugin', key: 'p', name: 'P', files });
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(ben.asks).not.toHaveBeenCalled();
  const received = vi.fn().mockRejectedValueOnce(new Error('it is no plugin')).mockResolvedValue(undefined);
  ben.share.receiver('plugin', { question: () => 'Run it?', received });
  expect(ben.asks).toHaveBeenCalledOnce();
  const { id } = ben.share.list()[0]!;
  await ben.share.accept(id);
  await until(() => expect(ben.share.list()[0]!.problem).toBe('it is no plugin'));
  await ben.share.accept(id);
  await until(() => expect(ann.share.stateOf('plugin', 'p')?.state).toBe('done'));
  expect(received).toHaveBeenLastCalledWith(expect.objectContaining({ key: 'p', name: 'P', files }));
});

it('refuses names that would leave the folder', async () => {
  const { ann } = await two();
  for (const path of ['../a', '/a', 'a\\b', 'C:a', 'a//b', '']) await expect(ann.share.offer({ kind: 'file', key: 'k', name: 'n', files: [{ path, hash: 'a'.repeat(64), size: 1 }] })).rejects.toThrow('cannot be used');
});
