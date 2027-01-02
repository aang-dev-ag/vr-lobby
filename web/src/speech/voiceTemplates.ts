/**
 * Bridge-side client for saving, testing, and deleting custom voice-cloning templates on writable
 * OpenAI-compatible HTTP voice servers (e.g. `luxtts-coreml-server`) behind the player's bridge.
 *
 * Loaded on demand with the rest of this folder, so it stays out of the entry bundle (`index-*.js`).
 */
import { isValidVoiceName } from '../audio/wavEncode.ts';
import type { ListenStream } from '../audio/listenStream.ts';
import type { VoiceTemplateAccess, VoiceTemplateSaved, VoiceTemplateTarget } from '../agents/voices/templateLink.ts';
import { ttsSources } from './sources.ts';
import type { MinimalBridgePrefs, MinimalTransport } from '../minimalBridge/contracts.ts';
import { fromBase64, toBase64 } from '../minimalBridge/bytes.ts';
import { checkedSound } from './ttsClient.ts';

const PROBE_TIMEOUT_MS = 3_000;
const UPLOAD_TIMEOUT_MS = 30_000;
const SAMPLE_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_SECONDS = 5.0;

const decoder = new TextDecoder();
const encoder = new TextEncoder();

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function parseJson(bodyB64: string | undefined): Record<string, unknown> | null {
  if (!bodyB64) return null;
  try {
    const parsed: unknown = JSON.parse(decoder.decode(fromBase64(bodyB64)));
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function errorText(status: number, bodyB64: string | undefined): string {
  const json = parseJson(bodyB64);
  if (json && typeof json['error'] === 'string' && json['error'].trim()) return json['error'].trim();
  const raw = bodyB64 ? decoder.decode(fromBase64(bodyB64.slice(0, 400))).replace(/\p{Cc}+/gu, ' ').trim() : '';
  return raw || `server answered ${status}`;
}

export interface VoiceTemplatesOptions {
  transport: MinimalTransport;
  prefs: () => MinimalBridgePrefs;
  refreshVoices: () => Promise<void>;
  listen?: (() => ListenStream | null) | undefined;
}

export function createVoiceTemplates(opts: VoiceTemplatesOptions): VoiceTemplateAccess {
  const httpTtsIds = (): string[] => {
    const manifest = opts.transport.manifest;
    if (!manifest) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const source of ttsSources(manifest, opts.prefs())) {
      if (source.protocol !== 'openai-http' || seen.has(source.source)) continue;
      seen.add(source.source);
      out.push(source.source);
    }
    return out;
  };

  return {
    async listTargets(): Promise<VoiceTemplateTarget[]> {
      if (opts.transport.state !== 'connected') return [];
      const ids = httpTtsIds();
      const results = await Promise.all(
        ids.map(async (id): Promise<VoiceTemplateTarget | null> => {
          try {
            const response = await opts.transport.request<'http.request'>({
              type: 'http.request',
              id,
              method: 'GET',
              path_suffix: 'voices',
              timeout_ms: PROBE_TIMEOUT_MS,
            });
            if (!response.ok || (response.status ?? 0) < 200 || (response.status ?? 0) >= 300) return null;
            const json = parseJson(response.body_b64);
            if (!json || json['writable'] !== true) return null;
            const rawVoices = Array.isArray(json['voices']) ? json['voices'] : [];
            const voices = rawVoices.filter((v): v is string => typeof v === 'string' && isValidVoiceName(v));
            const maxRaw = json['max_seconds'];
            const maxSeconds = typeof maxRaw === 'number' && Number.isFinite(maxRaw) && maxRaw >= 1 && maxRaw <= 30 ? maxRaw : DEFAULT_MAX_SECONDS;
            return { id, voices, maxSeconds };
          } catch {
            return null;
          }
        }),
      );
      return results.filter((entry): entry is VoiceTemplateTarget => entry !== null);
    },

    async save(targetId, name, transcript, wavB64): Promise<VoiceTemplateSaved> {
      const cleanName = name.trim().toLowerCase();
      if (!isValidVoiceName(cleanName)) throw new Error('Invalid voice name (use lowercase letters, digits, - or _).');
      const body = encoder.encode(JSON.stringify({ name: cleanName, transcript: transcript.trim(), audio_b64: wavB64 }));
      const response = await opts.transport.request<'http.request'>({
        type: 'http.request',
        id: targetId,
        method: 'POST',
        path_suffix: 'voices',
        headers: [{ name: 'content-type', value: 'application/json' }],
        body_b64: toBase64(body),
        timeout_ms: UPLOAD_TIMEOUT_MS,
      });
      if (!response.ok) throw new Error(response.error ?? 'Could not reach the voice server.');
      const status = response.status ?? 0;
      if (status < 200 || status >= 300) throw new Error(errorText(status, response.body_b64));
      const json = parseJson(response.body_b64);
      const voices = Array.isArray(json?.['voices'])
        ? json['voices'].filter((v): v is string => typeof v === 'string' && isValidVoiceName(v))
        : [];
      const saved: VoiceTemplateSaved = {
        voice: typeof json?.['voice'] === 'string' ? json['voice'] : cleanName,
        durationSeconds: typeof json?.['duration_s'] === 'number' ? json['duration_s'] : 0,
        sampleRate: typeof json?.['sample_rate'] === 'number' ? json['sample_rate'] : 24_000,
        voices,
      };
      await opts.refreshVoices();
      return saved;
    },

    async remove(targetId, name): Promise<string[]> {
      const cleanName = name.trim().toLowerCase();
      if (!isValidVoiceName(cleanName)) throw new Error('Invalid voice name.');
      const response = await opts.transport.request<'http.request'>({
        type: 'http.request',
        id: targetId,
        method: 'DELETE',
        path_suffix: `voices/${cleanName}`,
        timeout_ms: UPLOAD_TIMEOUT_MS,
      });
      if (!response.ok) throw new Error(response.error ?? 'Could not reach the voice server.');
      const status = response.status ?? 0;
      if (status < 200 || status >= 300) throw new Error(errorText(status, response.body_b64));
      const json = parseJson(response.body_b64);
      const voices = Array.isArray(json?.['voices'])
        ? json['voices'].filter((v): v is string => typeof v === 'string' && isValidVoiceName(v))
        : [];
      await opts.refreshVoices();
      return voices;
    },

    async sample(targetId, voice, text): Promise<Uint8Array> {
      const body = encoder.encode(JSON.stringify({ input: text, voice, response_format: 'wav' }));
      const response = await opts.transport.request<'http.request'>({
        type: 'http.request',
        id: targetId,
        method: 'POST',
        headers: [{ name: 'content-type', value: 'application/json' }],
        body_b64: toBase64(body),
        timeout_ms: SAMPLE_TIMEOUT_MS,
      });
      if (!response.ok) throw new Error(response.error ?? 'Could not reach the voice server.');
      const status = response.status ?? 0;
      if (status < 200 || status >= 300) throw new Error(errorText(status, response.body_b64));
      const sound = checkedSound(response.body_b64 ?? '');
      return fromBase64(sound.audio_b64);
    },

    transcribe: opts.listen
      ? async (samples16k: Float32Array): Promise<string> => {
          const stream = opts.listen?.();
          if (!stream) throw new Error('Speech-to-text is not set up on this bridge.');
          try {
            stream.push(samples16k);
            return (await stream.finish()).trim();
          } finally {
            stream.cancel();
          }
        }
      : undefined,
  };
}
