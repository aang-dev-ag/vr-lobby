/**
 * Bytes and base64, as the frames of the Minimal Bridge carry them, and the sounds made of them.
 * Pure: the workers and the page both use it.
 */

const CHUNK = 0x8000;

export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  return btoa(binary);
}

export function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** How many bytes a base64 text holds, without decoding it. */
export function base64Length(text: string): number {
  const padding = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
  return Math.floor((text.length * 3) / 4) - padding;
}

export function concatBytes(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

const ascii = (bytes: Uint8Array, from: number, to: number): string => String.fromCharCode(...bytes.subarray(from, to));

export type SoundMime = 'audio/wav' | 'audio/mpeg' | 'audio/ogg';

/** What kind of sound begins with `head`, of those the page plays. */
export function sniffSound(head: Uint8Array): SoundMime | null {
  if (ascii(head, 0, 4) === 'RIFF' && ascii(head, 8, 12) === 'WAVE') return 'audio/wav';
  if (ascii(head, 0, 4) === 'OggS') return 'audio/ogg';
  if (ascii(head, 0, 3) === 'ID3' || (head[0] === 0xff && ((head[1] ?? 0) & 0xe0) === 0xe0)) return 'audio/mpeg';
  return null;
}

/** `pcm` (little-endian, `width` bytes a sample) as a WAV. */
export function wrapWav(rate: number, width: number, channels: number, pcm: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(44 + pcm.length);
  const view = new DataView(out.buffer);
  const tag = (at: number, text: string): void => {
    for (let i = 0; i < text.length; i++) out[at + i] = text.charCodeAt(i);
  };
  tag(0, 'RIFF');
  view.setUint32(4, pcm.length + 36, true);
  tag(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * width * channels, true);
  view.setUint16(32, width * channels, true);
  view.setUint16(34, width * 8, true);
  tag(36, 'data');
  view.setUint32(40, pcm.length, true);
  out.set(pcm, 44);
  return out;
}

/**
 * A server that streams its answer cannot know how long it will be, and writes 0 or the largest
 * number (Kokoro-FastAPI does). `head` is the start of a file of `total` bytes; true when changed.
 */
export function correctWavLengths(head: Uint8Array, total: number): boolean {
  if (head.length < 12 || sniffSound(head) !== 'audio/wav') return false;
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  let at = 12;
  while (at + 8 <= head.length) {
    const length = view.getUint32(at + 4, true);
    const rest = Math.max(0, total - at - 8);
    if (ascii(head, at, at + 4) === 'data') {
      if (length <= rest && !(length === 0 && rest > 0)) return false;
      view.setUint32(at + 4, rest, true);
      view.setUint32(4, total - 8, true);
      return true;
    }
    if (length > rest) return false;
    // A chunk of odd length is followed by a byte of padding.
    at += 8 + length + (length & 1);
  }
  return false;
}
