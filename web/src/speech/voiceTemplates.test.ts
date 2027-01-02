import { describe, expect, it, vi } from 'vitest';
import type { MinimalTransport, RequestBody } from '../minimalBridge/contracts.ts';
import { fromBase64, toBase64 } from '../minimalBridge/bytes.ts';
import { defaultPrefs } from '../minimalBridge/storage.ts';
import { createVoiceTemplates } from './voiceTemplates.ts';
import type { Manifest } from '../minimalBridge/wire.ts';

const encoder = new TextEncoder();
const jsonB64 = (obj: unknown): string => toBase64(encoder.encode(JSON.stringify(obj)));

function fakeWavB64(): string {
  const wav = new Uint8Array(48);
  wav.set(encoder.encode('RIFF'), 0);
  const view = new DataView(wav.buffer);
  view.setUint32(4, 40, true);
  wav.set(encoder.encode('WAVE'), 8);
  wav.set(encoder.encode('fmt '), 12);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 24_000, true);
  view.setUint32(28, 48_000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  wav.set(encoder.encode('data'), 36);
  view.setUint32(40, 4, true);
  return toBase64(wav);
}

const manifest: Manifest = {
  executables: [],
  endpoints: [
    { id: 'kokoro-tts', provides: ['tts'], protocol: 'http' },
    { id: 'guppi-tts', provides: ['tts'], protocol: 'http' },
  ],
  video: [],
  features: { web_fetch: false, open_url: false, file_read: false },
};

describe('createVoiceTemplates', () => {
  it('lists only writable HTTP TTS endpoints and refreshes voices on save/delete', async () => {
    const sent: RequestBody<'http.request'>[] = [];
    const refreshVoices = vi.fn(async () => {});
    const transport = {
      state: 'connected',
      manifest,
      request: vi.fn(async (frame: RequestBody<'http.request'>) => {
        sent.push(frame);
        if (frame.method === 'GET' && frame.path_suffix === 'voices') {
          if (frame.id === 'kokoro-tts') return { type: 'http.response', req_id: 1, ok: true, status: 200, body_b64: jsonB64({ voices: ['bm_lewis'] }) };
          return { type: 'http.response', req_id: 1, ok: true, status: 200, body_b64: jsonB64({ voices: ['guppi'], writable: true, max_seconds: 5 }) };
        }
        if (frame.method === 'POST' && frame.path_suffix === 'voices') {
          return { type: 'http.response', req_id: 2, ok: true, status: 200, body_b64: jsonB64({ ok: true, voice: 'karel', duration_s: 3.2, sample_rate: 24_000, voices: ['guppi', 'karel'] }) };
        }
        if (frame.method === 'DELETE' && frame.path_suffix === 'voices/karel') {
          return { type: 'http.response', req_id: 3, ok: true, status: 200, body_b64: jsonB64({ ok: true, deleted: 'karel', voices: ['guppi'] }) };
        }
        if (frame.method === 'POST' && !frame.path_suffix) {
          return { type: 'http.response', req_id: 4, ok: true, status: 200, body_b64: fakeWavB64() };
        }
        return { type: 'http.response', req_id: 5, ok: true, status: 404, body_b64: jsonB64({ error: 'no such path' }) };
      }),
    } as unknown as MinimalTransport;

    const api = createVoiceTemplates({ transport, prefs: () => defaultPrefs(), refreshVoices });
    const targets = await api.listTargets();
    expect(targets).toEqual([{ id: 'guppi-tts', voices: ['guppi'], maxSeconds: 5 }]);

    const saved = await api.save('guppi-tts', 'Karel', 'Hello there.', fakeWavB64());
    expect(saved).toEqual({ voice: 'karel', durationSeconds: 3.2, sampleRate: 24_000, voices: ['guppi', 'karel'] });
    expect(refreshVoices).toHaveBeenCalledTimes(1);

    const payload = JSON.parse(new TextDecoder().decode(fromBase64(sent.find((f) => f.method === 'POST' && f.path_suffix === 'voices')!.body_b64!)));
    expect(payload.name).toBe('karel');
    expect(payload.transcript).toBe('Hello there.');

    const wav = await api.sample('guppi-tts', 'karel', 'Test.');
    expect(wav.length).toBe(48);

    const remaining = await api.remove('guppi-tts', 'karel');
    expect(remaining).toEqual(['guppi']);
    expect(refreshVoices).toHaveBeenCalledTimes(2);
  });

  it('surfaces server error text and rejects invalid names before sending', async () => {
    const request = vi.fn(async () => ({ type: 'http.response', req_id: 1, ok: true, status: 400, body_b64: jsonB64({ error: 'bad request: recording is too short' }) }));
    const transport = { state: 'connected', manifest, request } as unknown as MinimalTransport;
    const api = createVoiceTemplates({ transport, prefs: () => defaultPrefs(), refreshVoices: async () => {} });

    await expect(api.save('guppi-tts', '../evil', 'Hello', fakeWavB64())).rejects.toThrow(/Invalid voice name/);
    expect(request).not.toHaveBeenCalled();

    await expect(api.save('guppi-tts', 'ok', 'Hello', fakeWavB64())).rejects.toThrow(/recording is too short/);
  });
});
