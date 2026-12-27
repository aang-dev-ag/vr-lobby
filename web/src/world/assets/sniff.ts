/**
 * What an asset's bytes say they are: its type, a picture's size, a sound's length. Read from the
 * headers alone, before anything decodes the file. The declared type is never trusted, and no length
 * in the file is: every read is checked against the end.
 */
import type { WorldAssetMime } from '../types.ts';

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function text(bytes: Uint8Array, at: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(at, at + length));
}

/** Magic bytes only; null for anything that is not one of the room's asset types. */
export function sniffMime(bytes: Uint8Array): WorldAssetMime | null {
  if (bytes.length < 12) return null;
  const four = text(bytes, 0, 4);
  if (four === 'glTF') return 'model/gltf-binary';
  if (text(bytes, 0, 8) === '\x89PNG\r\n\x1a\n') return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (four === 'RIFF' && text(bytes, 8, 4) === 'WEBP') return 'image/webp';
  if (four === 'RIFF' && text(bytes, 8, 4) === 'WAVE') return 'audio/wav';
  if (four === 'OggS') return 'audio/ogg';
  if (four.startsWith('ID3') || mp3Frame(bytes, 0)) return 'audio/mpeg';
  return null;
}

/** Names of common files that are not taken, so that the refusal can say what the file is. */
export function describeUnknown(bytes: Uint8Array): string {
  const start = text(bytes, 0, Math.min(16, bytes.length));
  if (start.startsWith('GIF8')) return 'a GIF';
  if (start.startsWith('BM')) return 'a BMP';
  if (start.startsWith('fLaC')) return 'a FLAC file';
  if (start.startsWith('Kaydara FBX')) return 'an FBX model';
  if (start.startsWith('PK')) return 'a zip archive';
  if (start.startsWith('«KTX')) return 'a KTX texture';
  if (start.slice(4, 8) === 'ftyp') return 'an MP4, M4A, AVIF or HEIC file';
  const trimmed = start.trimStart();
  if (trimmed.startsWith('{')) return 'JSON text (a .gltf? convert it to one self-contained .glb)';
  if (trimmed.startsWith('<')) return 'XML or HTML text (an SVG? render it to PNG)';
  return 'none of the types the room takes';
}

export interface ImageSize {
  width: number;
  height: number;
}

/** The size a picture's header declares; null when there is none to be found. */
export function imageSize(bytes: Uint8Array, mime: WorldAssetMime): ImageSize | null {
  const size =
    mime === 'image/png' ? pngSize(bytes)
    : mime === 'image/jpeg' ? jpegSize(bytes)
    : mime === 'image/webp' ? webpSize(bytes)
    : null;
  return size && size.width > 0 && size.height > 0 ? size : null;
}

function pngSize(bytes: Uint8Array): ImageSize | null {
  if (bytes.length < 24 || text(bytes, 12, 4) !== 'IHDR') return null;
  const v = view(bytes);
  return { width: v.getUint32(16), height: v.getUint32(20) };
}

function jpegSize(bytes: Uint8Array): ImageSize | null {
  const v = view(bytes);
  let at = 2;
  while (at + 9 <= bytes.length) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1];
    if (marker === 0xff) {
      at++; // padding
      continue;
    }
    // Start of frame; C4, C8 and CC in that range are other things.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { width: v.getUint16(at + 7), height: v.getUint16(at + 5) };
    }
    if (marker === 0xd9 || marker === 0xda) return null;
    const bare = marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8);
    at += bare ? 2 : 2 + Math.max(2, v.getUint16(at + 2));
  }
  return null;
}

function webpSize(bytes: Uint8Array): ImageSize | null {
  if (bytes.length < 30) return null;
  const v = view(bytes);
  switch (text(bytes, 12, 4)) {
    case 'VP8 ':
      return { width: v.getUint16(26, true) & 0x3fff, height: v.getUint16(28, true) & 0x3fff };
    case 'VP8L': {
      const bits = v.getUint32(21, true);
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    case 'VP8X':
      return {
        width: (v.getUint16(24, true) | (bytes[26] << 16)) + 1,
        height: (v.getUint16(27, true) | (bytes[29] << 16)) + 1,
      };
    default:
      return null;
  }
}

/** Whether a picture's format says that it can have see-through parts. */
export function hasAlpha(bytes: Uint8Array, mime: WorldAssetMime): boolean {
  if (mime === 'image/png') return bytes[25] === 4 || bytes[25] === 6; // its colour type
  if (mime !== 'image/webp') return false;
  const kind = text(bytes, 12, 4);
  return kind === 'VP8L' || (kind === 'VP8X' && (bytes[20] & 0x10) !== 0);
}

/** How long a sound plays, in seconds; null when the file is broken. */
export function soundSeconds(bytes: Uint8Array, mime: WorldAssetMime): number | null {
  const seconds =
    mime === 'audio/wav' ? wavSeconds(bytes)
    : mime === 'audio/ogg' ? oggSeconds(bytes)
    : mime === 'audio/mpeg' ? mp3Seconds(bytes)
    : null;
  return seconds !== null && Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

function wavSeconds(bytes: Uint8Array): number | null {
  const v = view(bytes);
  let bytesPerSecond = 0;
  for (let at = 12; at + 8 <= bytes.length; ) {
    const id = text(bytes, at, 4);
    const size = v.getUint32(at + 4, true);
    if (id === 'fmt ' && at + 24 <= bytes.length) {
      const channels = v.getUint16(at + 10, true);
      if (channels < 1 || channels > 8) return null;
      // From the parts: the byte rate in the header is a second opinion that can be wrong.
      bytesPerSecond = (channels * v.getUint32(at + 12, true) * v.getUint16(at + 22, true)) / 8;
    } else if (id === 'data') {
      // A streaming writer leaves the size at its maximum.
      return bytesPerSecond > 0 ? Math.min(size, bytes.length - at - 8) / bytesPerSecond : null;
    }
    at += 8 + size + (size & 1);
  }
  return null;
}

/** The position on the last page over the sample rate in the first. */
function oggSeconds(bytes: Uint8Array): number | null {
  const v = view(bytes);
  if (bytes.length < 28) return null;
  const head = 27 + bytes[26];
  let rate = 0;
  if (text(bytes, head, 8) === 'OpusHead') rate = 48_000;
  else if (text(bytes, head + 1, 6) === 'vorbis' && head + 16 <= bytes.length) rate = v.getUint32(head + 12, true);
  if (rate === 0) return null;
  let last = 0;
  for (let at = 0; at + 27 <= bytes.length; ) {
    if (text(bytes, at, 4) !== 'OggS') return null;
    const high = v.getUint32(at + 10, true);
    // All ones: no packet ends on this page.
    if (high !== 0xffffffff) last = Math.max(last, high * 2 ** 32 + v.getUint32(at + 6, true));
    const segments = bytes[at + 26];
    if (at + 27 + segments > bytes.length) break;
    let body = 0;
    for (let i = 0; i < segments; i++) body += bytes[at + 27 + i];
    at += 27 + segments + body;
  }
  return last / rate;
}

const MP3_KBPS_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MP3_KBPS_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const MP3_RATES = [44_100, 48_000, 32_000];

/** The layer III frame that starts at `at`, or null. */
function mp3Frame(bytes: Uint8Array, at: number): { length: number; seconds: number } | null {
  if (at + 4 > bytes.length || bytes[at] !== 0xff || (bytes[at + 1] & 0xe0) !== 0xe0) return null;
  const version = (bytes[at + 1] >> 3) & 3; // 3: MPEG 1, 2: MPEG 2, 0: MPEG 2.5
  const layer = (bytes[at + 1] >> 1) & 3; // 1: layer III
  const kbps = (version === 3 ? MP3_KBPS_V1 : MP3_KBPS_V2)[bytes[at + 2] >> 4];
  const base = MP3_RATES[(bytes[at + 2] >> 2) & 3];
  if (version === 1 || layer !== 1 || !kbps || !base) return null;
  const rate = version === 3 ? base : version === 2 ? base / 2 : base / 4;
  const samples = version === 3 ? 1152 : 576;
  const padding = (bytes[at + 2] >> 1) & 1;
  return { length: Math.floor((samples / 8) * ((kbps * 1000) / rate)) + padding, seconds: samples / rate };
}

function mp3Seconds(bytes: Uint8Array): number | null {
  let at = 0;
  if (text(bytes, 0, 3) === 'ID3') {
    at = 10 + (((bytes[6] & 0x7f) << 21) | ((bytes[7] & 0x7f) << 14) | ((bytes[8] & 0x7f) << 7) | (bytes[9] & 0x7f));
  }
  let seconds = 0;
  while (at + 4 <= bytes.length) {
    const frame = mp3Frame(bytes, at);
    // Padding after the tag, or a tag at the end.
    if (!frame) at++;
    else {
      seconds += frame.seconds;
      at += frame.length;
    }
  }
  return seconds;
}
