/** A long sound as several shorter ones. Pure; loaded when there is one (agents/voices/roomVoices.ts). */
import { sniffSound } from './sounds.ts';

const ascii = (bytes: Uint8Array, from: number, to: number): string => String.fromCharCode(...bytes.subarray(from, to));

/** A long sound is cut where it is quietest within this long before the most one piece may hold. */
const CUT_SEARCH_S = 1.5;
/** How long the quiet is that it looks for. */
const CUT_QUIET_S = 0.05;

/**
 * `bytes` as WAVs of at most `max` bytes each, cut between words where there is a pause. What is no WAV, or has no
 * samples it can count, stays whole.
 */
export function cutWav(bytes: Uint8Array, max: number): Uint8Array[] {
  if (bytes.length <= max || sniffSound(bytes) !== 'audio/wav') return [bytes];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let format = { rate: 0, block: 0, bits: 0, float: false };
  let data = 0;
  for (let at = 12; at + 8 <= bytes.length && data === 0; ) {
    const name = ascii(bytes, at, at + 4);
    const size = view.getUint32(at + 4, true);
    if (name === 'fmt ' && at + 24 <= bytes.length) {
      format = { rate: view.getUint32(at + 12, true), block: view.getUint16(at + 20, true), bits: view.getUint16(at + 22, true), float: view.getUint16(at + 8, true) === 3 };
    }
    if (name === 'data') data = at + 8;
    at += 8 + size + (size & 1);
  }
  const { rate, block, bits, float } = format;
  const most = block > 0 ? Math.floor((max - data) / block) * block : 0;
  const window = Math.round(CUT_QUIET_S * rate) * block;
  if (data === 0 || rate === 0 || most <= window) return [bytes];
  const end = Math.min(bytes.length, data + view.getUint32(data - 4, true));

  /** How loud the first channel is from there on; 0 for samples it cannot read, which are cut anywhere. */
  const loudness = (from: number): number => {
    let sum = 0;
    for (let at = from; at < from + window; at += block) {
      if (bits === 16) sum += Math.abs(view.getInt16(at, true));
      else if (bits === 32 && float) sum += Math.abs(view.getFloat32(at, true));
    }
    return sum;
  };
  const cutBefore = (limit: number, from: number): number => {
    let best = limit - window;
    let least = Infinity;
    const first = Math.max(from + window, limit - Math.round(CUT_SEARCH_S * rate) * block);
    for (let at = limit - window; at >= first; at -= window) {
      const loud = loudness(at);
      if (loud < least) [best, least] = [at, loud];
    }
    return best + Math.floor(window / block / 2) * block;
  };

  const out: Uint8Array[] = [];
  for (let from = data; from < end; ) {
    const to = end - from <= most ? end : cutBefore(from + most, from);
    const piece = new Uint8Array(data + to - from);
    piece.set(bytes.subarray(0, data));
    piece.set(bytes.subarray(from, to), data);
    const head = new DataView(piece.buffer);
    head.setUint32(4, piece.length - 8, true);
    head.setUint32(data - 4, to - from, true);
    out.push(piece);
    from = to;
  }
  return out;
}
