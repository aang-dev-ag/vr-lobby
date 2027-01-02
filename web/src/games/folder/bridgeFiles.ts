/** The files of the bridge's computer that its `file_read` allows, as text or as they are (protocol/minimal-bridge-v1.md §4.7). */
import type { BridgeFiles } from '../../world/gamesFolderTypes.ts';
import { WorldError } from '../../world/types.ts';
import type { MinimalTransport } from '../../minimalBridge/contracts.ts';
import { fileText } from '../../agents/host/mcp/text.ts';
import { concatBytes, fromBase64, toBase64 } from '../../shared/bytes.ts';

/** `fs.list`, and `fs.read` in pieces, came with this version. */
const LIST_VERSION = 3;
/** Most files come in one piece; the bridge may send less than is asked for. */
const PIECE_BYTES = 128 * 1024;
/** What the bridge says of a folder that is not there. Any other failure says nothing about that. */
const NO_FOLDER = 'not a folder in the allowed folders';

/** The whole file, read in pieces. */
async function readPieces(transport: MinimalTransport, path: string, maxBytes: number): Promise<Uint8Array<ArrayBuffer>[]> {
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  for (let at = 0; at === 0 || at < size; at += parts.at(-1)!.length) {
    const piece = await transport.request<'fs.read'>({ type: 'fs.read', path, offset: at, length: PIECE_BYTES });
    if (!piece.ok) throw new WorldError('not_found', piece.error ?? 'the file cannot be read');
    const bytes = fromBase64(piece.body_b64 ?? '');
    const whole = piece.size_bytes ?? bytes.length;
    if (whole > maxBytes) throw new WorldError('limit', `it is ${whole} bytes; at most ${maxBytes} are allowed`);
    // Not a fault of the file: it is read again the next time.
    if ((at > 0 && whole !== size) || (bytes.length === 0 && at < whole)) throw new Error(`${path} changed while it was read`);
    size = whole;
    parts.push(bytes);
    if (bytes.length === 0) break;
  }
  return parts;
}

const readsPieces = (transport: MinimalTransport): boolean => transport.manifest?.features.file_read === true && (transport.version ?? 0) >= LIST_VERSION;

/** A file of any size up to `maxBytes`. */
export async function readBlob(transport: MinimalTransport | null | undefined, path: string, maxBytes: number): Promise<Blob> {
  if (!transport || !readsPieces(transport)) throw Object.assign(new Error('this bridge does not read files'), { code: 'disabled' });
  return new Blob(await readPieces(transport, path, maxBytes));
}

/** Null where the bridge reads no files, or is too old to list a folder. */
export function createBridgeFiles(transport: MinimalTransport): BridgeFiles | null {
  if (!readsPieces(transport)) return null;
  const readAll = async (path: string, maxBytes: number): Promise<Uint8Array> => concatBytes(await readPieces(transport, path, maxBytes));
  return {
    async list(path) {
      const { ok, entries, error } = await transport.request<'fs.list'>({ type: 'fs.list', path });
      if (!ok && error === NO_FOLDER) return null;
      if (!ok) throw new Error(error ?? `the folder ${path} cannot be read`);
      return (entries ?? []).map(({ name, dir, size_bytes, modified_ms }) => ({
        name,
        dir,
        ...(modified_ms !== undefined ? { stamp: `${size_bytes}:${modified_ms}` } : {}),
      }));
    },
    text: async (path, maxBytes) => fileText(await readAll(path, maxBytes)),
    base64: async (path, maxBytes) => toBase64(await readAll(path, maxBytes)),
  };
}
