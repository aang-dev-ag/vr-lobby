/**
 * What has arrived of files that are not complete, in pieces in this browser: a dropped connection, a reload or a
 * closed browser costs at most the last piece.
 */
export const PIECE_BYTES = 1024 * 1024;
const CACHE = 'vr-lobby-file-parts';

export interface Parts {
  /** How many pieces are here, counted from the start of the file. */
  count(hash: string): Promise<number>;
  put(hash: string, index: number, piece: Uint8Array<ArrayBuffer>): Promise<void>;
  /** The first `count` of them in one; null when one is missing. */
  join(hash: string, count: number): Promise<Blob | null>;
  drop(hash: string): Promise<void>;
  /** Drops those of all other files. */
  only(hashes: ReadonlySet<string>): Promise<void>;
}

export function browserParts(): Parts {
  const open = (): Promise<Cache> => caches.open(CACHE);
  const prefix = new URL('/file-part/', window.location.origin).href;
  const key = (hash: string, index: number): string => `${prefix}${hash}/${index}`;
  const named = (request: Request): [hash: string, index: number] => {
    const [hash = '', index = ''] = request.url.slice(prefix.length).split('/');
    return [hash, Number(index)];
  };
  const removeWhere = async (filter: (hash: string) => boolean): Promise<void> => {
    const cache = await open();
    await Promise.all((await cache.keys()).filter((request) => filter(named(request)[0])).map((request) => cache.delete(request)));
  };
  return {
    async count(hash) {
      const here = new Set((await (await open()).keys()).map(named).flatMap(([of, index]) => (of === hash ? [index] : [])));
      let count = 0;
      while (here.has(count)) count++;
      return count;
    },
    put: async (hash, index, piece) => (await open()).put(key(hash, index), new Response(piece)),
    async join(hash, count) {
      const cache = await open();
      const pieces: Blob[] = [];
      for (let i = 0; i < count; i++) {
        const piece = await cache.match(key(hash, i));
        if (!piece) return null;
        pieces.push(await piece.blob());
      }
      return new Blob(pieces);
    },
    drop: (hash) => removeWhere((of) => of === hash),
    only: (hashes) => removeWhere((of) => !hashes.has(of)),
  };
}
