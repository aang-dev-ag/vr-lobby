/** A bridge's folder in memory, answering `fs.list` and `fs.read` as the bridge does, for the tests. */
import type { MinimalTransport } from '../../minimalBridge/contracts.ts';
import { toBase64 } from '../../minimalBridge/bytes.ts';
import { MANIFEST } from '../../agents/host/acp/fake.testhelper.ts';

const encoder = new TextEncoder();

export interface FakeFolder {
  transport: MinimalTransport;
  /** Every path that was read or listed, in order. */
  asked: string[];
  /** The most bytes in one answer. */
  piece: number;
  /** What each request is rejected with, as when the bridge is gone. */
  down: Error | null;
  write(path: string, text: string | Uint8Array): void;
  remove(path: string): void;
  /** Whether `modified_ms` is told. */
  dated: boolean;
}

export function fakeFolder(initial: Record<string, string> = {}, { file_read = true, version = 3 } = {}): FakeFolder {
  const files = new Map<string, { bytes: Uint8Array; modified: number }>();
  let clock = 1;

  const list = (path: string) => {
    const inside = [...files].filter(([name]) => name.startsWith(`${path}/`));
    if (inside.length === 0) return { type: 'fs.listed', req_id: 0, ok: false, error: 'not a folder in the allowed folders' };
    const entries = new Map<string, unknown>();
    for (const [name, { bytes, modified }] of inside) {
      const [first, ...rest] = name.slice(path.length + 1).split('/');
      const dir = rest.length > 0;
      entries.set(first!, { name: first, dir, size_bytes: dir ? 0 : bytes.length, ...(folder.dated ? { modified_ms: modified } : {}) });
    }
    return { type: 'fs.listed', req_id: 0, ok: true, entries: [...entries.values()], truncated: false };
  };

  const read = (path: string, offset = 0, length = Infinity) => {
    const file = files.get(path);
    if (!file) return { type: 'fs.read_result', req_id: 0, ok: false, error: 'not a file in the allowed folders' };
    const bytes = file.bytes.subarray(offset, offset + Math.min(length, folder.piece));
    return { type: 'fs.read_result', req_id: 0, ok: true, body_b64: toBase64(bytes), size_bytes: file.bytes.length };
  };

  const folder: FakeFolder = {
    asked: [],
    piece: Infinity,
    down: null,
    dated: true,
    write: (path, text) => void files.set(path, { bytes: typeof text === 'string' ? encoder.encode(text) : text, modified: clock++ }),
    remove: (path) => void files.delete(path),
    transport: {
      state: 'connected',
      version,
      manifest: { ...MANIFEST, features: { ...MANIFEST.features, file_read } },
      request: async (frame: { type: string; path: string; offset?: number; length?: number }) => {
        if (folder.down) throw folder.down;
        folder.asked.push(frame.path);
        return frame.type === 'fs.list' ? list(frame.path) : read(frame.path, frame.offset, frame.length);
      },
    } as unknown as MinimalTransport,
  };
  for (const [path, text] of Object.entries(initial)) folder.write(path, text);
  return folder;
}
