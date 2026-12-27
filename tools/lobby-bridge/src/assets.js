import { open } from 'node:fs/promises';
import { extname, isAbsolute } from 'node:path';
import { PageError } from './pageLink.js';

// The limits repeat web/src/world/types.ts. The page checks every asset again, and more closely.
export const MAX_ASSET_BYTES = 4 * 1024 * 1024;
export const MAX_ASSETS = 64;
export const MAX_ASSETS_BYTES = 48 * 1024 * 1024;

/** The types an asset can have, with the file extensions each goes by. @type {Record<string, string[]>} */
export const ASSET_TYPES = {
  'model/gltf-binary': ['.glb'],
  'image/png': ['.png'],
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/webp': ['.webp'],
  'audio/mpeg': ['.mp3'],
  'audio/ogg': ['.ogg', '.oga', '.opus'],
  'audio/wav': ['.wav'],
};
const EXTENSIONS = Object.values(ASSET_TYPES).flat();

const TOO_BIG = `at most ${MAX_ASSET_BYTES} (4 MiB) are allowed. Make it smaller: fewer triangles, smaller pictures, or a compressed sound`;

/**
 * What a file's first bytes say it is; null for anything that is not an asset type.
 * @param {Buffer} bytes
 * @returns {string | null}
 */
export function sniffAsset(bytes) {
  const four = bytes.toString('latin1', 0, 4);
  const form = bytes.toString('latin1', 8, 12);
  if (four === 'glTF') return 'model/gltf-binary';
  if (bytes.toString('latin1', 0, 8) === '\x89PNG\r\n\x1a\n') return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (four === 'RIFF' && form === 'WEBP') return 'image/webp';
  if (four === 'RIFF' && form === 'WAVE') return 'audio/wav';
  if (four === 'OggS') return 'audio/ogg';
  // An MP3 begins with a tag or straight with a frame of layer III.
  if (four.startsWith('ID3') || (bytes[0] === 0xff && (bytes[1] & 0xe6) === 0xe2)) return 'audio/mpeg';
  return null;
}

/**
 * Reads a file an agent named, if it looks like an asset. The checks are also what keeps this from
 * being a way to read any file: nothing about the contents of another file gets into an error.
 * @param {string} path
 * @returns {Promise<{ mime: string, bytes: Buffer }>}
 */
export async function readAssetFile(path) {
  if (!isAbsolute(path)) {
    throw new PageError('invalid', `path must be absolute; "${path}" is relative, and the bridge does not know your working folder`);
  }
  const extension = extname(path).toLowerCase();
  const expected = Object.keys(ASSET_TYPES).find((mime) => ASSET_TYPES[mime].includes(extension));
  if (!expected) {
    const hint = extension === '.gltf' ? ' Export the model as one self-contained .glb.' : '';
    throw new PageError('invalid', `"${extension || path}" files are not supported; use ${EXTENSIONS.join(', ')}.${hint}`);
  }
  let file;
  try {
    file = await open(path, 'r');
    const { size } = await file.stat().then((s) => (s.isFile() ? s : Promise.reject(new Error('it is not a file'))));
    if (size > MAX_ASSET_BYTES) throw new PageError('limit', `${path} is ${size} bytes; ${TOO_BIG}`);
    // Bounded by hand: the file may grow while it is read.
    const buffer = Buffer.alloc(size);
    let length = 0;
    while (length < size) {
      const { bytesRead } = await file.read(buffer, length, size - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    const bytes = buffer.subarray(0, length);
    if (sniffAsset(bytes) !== expected) {
      throw new PageError('invalid', `${path} is not really a ${extension} file: its contents do not match its extension`);
    }
    return { mime: expected, bytes };
  } catch (err) {
    if (err instanceof PageError) throw err;
    const { code, message } = /** @type {NodeJS.ErrnoException} */ (err);
    if (code === 'ENOENT') throw new PageError('not_found', `there is no file ${path} on the computer the bridge runs on`);
    throw new PageError('invalid', `${path} cannot be read: ${message}`);
  } finally {
    await file?.close();
  }
}

/** Hashing and saving 4 MiB takes the page longer than its other ops. */
const PUT_TIMEOUT_MS = 30_000;

/**
 * Gives an asset to the page, which checks it, keeps it and returns its hash.
 * @param {import('./pageLink.js').PageLink} page
 * @param {string | undefined} mime  As declared; the page refuses one that does not fit the contents.
 * @param {Buffer | string} data  The bytes, or base64.
 */
export function putAsset(page, mime, data) {
  const data_b64 = typeof data === 'string' ? data : data.toString('base64');
  if (data_b64.length > Math.ceil(MAX_ASSET_BYTES / 3) * 4) {
    throw new PageError('limit', `the asset is about ${Math.floor((data_b64.length * 3) / 4)} bytes; ${TOO_BIG}`);
  }
  return page.request('asset_put', { ...(mime === undefined ? {} : { mime }), data_b64 }, PUT_TIMEOUT_MS);
}

/**
 * The body of `POST /api/asset`: the file itself, with its type in `Content-Type`. Types that say
 * nothing (what curl sends by itself) are left to the page to find out.
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<{ mime: string | undefined, bytes: Buffer }>}
 */
export async function readAssetBody(req) {
  const declared = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  const vague = ['', 'application/octet-stream', 'application/x-www-form-urlencoded'].includes(declared);
  if (!vague && !Object.hasOwn(ASSET_TYPES, declared)) {
    throw new PageError('invalid', `Content-Type "${declared}" is not supported; use ${Object.keys(ASSET_TYPES).join(', ')}, and send the file itself as the body`);
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_ASSET_BYTES) throw new PageError('limit', `the asset is over ${MAX_ASSET_BYTES} bytes; ${TOO_BIG}`);
    chunks.push(chunk);
  }
  if (size === 0) throw new PageError('invalid', 'the request has no body; send the file itself (curl: --data-binary @file)');
  return { mime: vague ? undefined : declared, bytes: Buffer.concat(chunks) };
}
