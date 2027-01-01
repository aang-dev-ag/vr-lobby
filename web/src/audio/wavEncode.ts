/**
 * Helpers for recording and uploading short mono voice-template clips. Free of the DOM.
 */

const VOICE_NAME_MAX = 64;
const SILENCE_FLOOR_MIN = 0.004;
const SILENCE_FLOOR_RATIO = 0.01; // ~ -40 dB relative to peak
const SILENCE_MARGIN_SEC = 0.025;

/** Converts a display name into a voice template id matching `^[a-z0-9][a-z0-9_-]{0,63}$`. */
export function sanitizeVoiceName(raw: string): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[\s.]+/g, '-')
    .replace(/[^a-z0-9_-]/g, '')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/-{2,}/g, '-');
  return normalized.slice(0, VOICE_NAME_MAX).replace(/[-_]+$/, '');
}

export function isValidVoiceName(name: string): boolean {
  return /^[a-z0-9][a-z0-9_-]{0,63}$/.test(name);
}

/** Trims leading and trailing silence at ~-40 dB while keeping a 25 ms safety margin. */
export function trimClipSilence(samples: Float32Array, sampleRate: number): Float32Array {
  if (samples.length === 0 || sampleRate <= 0) return new Float32Array(0);
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i] ?? 0;
    const abs = Number.isFinite(v) ? Math.abs(v) : 0;
    if (abs > peak) peak = abs;
  }
  if (peak === 0) return new Float32Array(0);
  const floor = Math.max(SILENCE_FLOOR_MIN, peak * SILENCE_FLOOR_RATIO);
  let first = -1;
  let last = -1;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i] ?? 0;
    if (Number.isFinite(v) && Math.abs(v) >= floor) {
      if (first === -1) first = i;
      last = i;
    }
  }
  if (first === -1 || last === -1) return new Float32Array(0);
  const margin = Math.round(sampleRate * SILENCE_MARGIN_SEC);
  const start = Math.max(0, first - margin);
  const end = Math.min(samples.length, last + 1 + margin);
  return start < end ? samples.slice(start, end) : new Float32Array(0);
}

/** Encodes mono Float32 samples into a 16-bit PCM RIFF/WAVE base64 string. */
export function encodeMonoWavB64(samples: Float32Array, sampleRate: number): string {
  const bytes = encodeMonoWav(samples, sampleRate);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function encodeMonoWav(samples: Float32Array, sampleRate: number): Uint8Array<ArrayBuffer> {
  const rate = Math.max(8_000, Math.min(96_000, Math.round(sampleRate)));
  const dataBytes = samples.length * 2;
  const out = new Uint8Array(44 + dataBytes);
  const view = new DataView(out.buffer);
  const writeAscii = (at: number, text: string): void => {
    for (let i = 0; i < text.length; i++) out[at + i] = text.charCodeAt(i);
  };
  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < samples.length; i++) {
    const raw = samples[i] ?? 0;
    const clamped = Number.isFinite(raw) ? Math.max(-1, Math.min(1, raw)) : 0;
    view.setInt16(44 + i * 2, Math.trunc(clamped * 32767), true);
  }
  return out;
}
