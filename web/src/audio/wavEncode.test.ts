import { describe, expect, it } from 'vitest';
import { encodeMonoWav, encodeMonoWavB64, isValidVoiceName, sanitizeVoiceName, trimClipSilence } from './wavEncode.ts';

describe('sanitizeVoiceName', () => {
  it('normalizes spaces, dots, capitals and disallowed characters', () => {
    expect(sanitizeVoiceName('  My Guppy.Voice!  ')).toBe('my-guppy-voice');
    expect(sanitizeVoiceName('---Bob_2027--')).toBe('bob_2027');
    expect(sanitizeVoiceName('GUPPI')).toBe('guppi');
    expect(isValidVoiceName(sanitizeVoiceName('My Guppy.Voice!'))).toBe(true);
    expect(isValidVoiceName('../bad')).toBe(false);
    expect(isValidVoiceName('')).toBe(false);
  });

  it('caps length at 64 characters', () => {
    const out = sanitizeVoiceName('a'.repeat(80));
    expect(out.length).toBe(64);
    expect(isValidVoiceName(out)).toBe(true);
  });
});

describe('trimClipSilence', () => {
  it('removes leading and trailing silence with a 25 ms safety margin', () => {
    const sr = 1_000;
    const buf = new Float32Array(500);
    for (let i = 150; i < 300; i++) buf[i] = 0.2;
    const trimmed = trimClipSilence(buf, sr);
    expect(trimmed.length).toBe(200); // 125..325
  });

  it('returns empty for all-silent input', () => {
    expect(trimClipSilence(new Float32Array(200), 1_000).length).toBe(0);
  });
});

describe('encodeMonoWav', () => {
  it('writes a valid 16-bit mono PCM RIFF/WAVE header and clamps samples', () => {
    const samples = new Float32Array([0, 1.5, -1.5, 0.5]);
    const wav = encodeMonoWav(samples, 24_000);
    const text = new TextDecoder().decode(wav.subarray(0, 12));
    expect(text.slice(0, 4)).toBe('RIFF');
    expect(text.slice(8, 12)).toBe('WAVE');
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    expect(view.getUint32(4, true)).toBe(36 + 8);
    expect(view.getUint16(20, true)).toBe(1);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(24_000);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(8);
    expect(view.getInt16(44, true)).toBe(0);
    expect(view.getInt16(46, true)).toBe(32767);
    expect(view.getInt16(48, true)).toBe(-32767);
    expect(view.getInt16(50, true)).toBe(16383);
  });

  it('encodes to base64 round-tripping cleanly', () => {
    const b64 = encodeMonoWavB64(new Float32Array([0.1, -0.2]), 24_000);
    const decoded = atob(b64);
    expect(decoded.slice(0, 4)).toBe('RIFF');
    expect(decoded.length).toBe(48);
  });
});
