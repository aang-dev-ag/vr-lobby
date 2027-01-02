/**
 * The five ways a recording is written down, each through what the bridge forwards: a stream to a
 * `ws` endpoint (Deepgram, OpenAI Realtime) or a `tcp` one (Wyoming), a request to an `http` one
 * (OpenAI's batch transcription), or one run of a program.
 */
import type { MinimalStream, MinimalTransport, SpeechToTextPrefs } from '../minimalBridge/contracts.ts';
import { base64Length, fromBase64 } from '../minimalBridge/bytes.ts';
import type { SpeechDsp } from './dsp.ts';
import { INPUT_RATE, REALTIME_RATE, pcmBytes } from './sttWorker.ts';
import type { Utterance } from './utterance.ts';
import { WyomingDecoder, encodeWyoming, type WyomingEvent } from './wyoming.ts';

export interface SttTiming {
  /** Between two looks at whether there is something new to preview. */
  partialInterval: number;
  /** For a Deepgram server to answer `Finalize`, before it is asked to close. */
  flush: number;
  /** For one answer, beside the length of the recording. */
  attempt: number;
  /** Before the second try of a batch request; doubled up to two seconds. */
  backoff: number;
  /** For all tries of one, beside the length of the recording. */
  retry: number;
}

export const STT_TIMING: SttTiming = { partialInterval: 500, flush: 3000, attempt: 60_000, backoff: 250, retry: 120_000 };

export interface SttContext {
  transport: MinimalTransport;
  dsp: SpeechDsp;
  prefs: SpeechToTextPrefs;
  utterance: Utterance;
  timing: SttTiming;
  /** Aborted when the recording is thrown away or the connection given up. */
  signal: AbortSignal;
  /** The text of the stretch still being written down; the next one replaces it. */
  partial(text: string): void;
  /** A stretch that will not change any more. */
  segment(text: string): void;
}

export class SttError extends Error {
  readonly code: 'stt_failed' | 'stt_timeout' | 'stt_not_configured';
  readonly transient: boolean;

  constructor(code: SttError['code'], message: string, transient = true) {
    super(message);
    this.name = 'SttError';
    this.code = code;
    this.transient = transient;
  }
}

/** A server refuses to transcribe next to nothing. */
const MIN_SAMPLES = INPUT_RATE / 4;
/** What a preview needs that the one before did not have. */
const NEW_SAMPLES = (INPUT_RATE * 3) / 10;
/** Beyond this, what comes before a pause is not sent again for previews. */
const TAIL_SAMPLES = 15 * INPUT_RATE;
const MIN_PART_SAMPLES = 5 * INPUT_RATE;
/** A frame to the bridge is at most 8 MiB: a longer recording is uploaded in parts, cut at pauses. */
export const MAX_UPLOAD_SAMPLES = 150 * INPUT_RATE;
const TRANSIENT_STATUS = [400, 408, 409, 423, 425, 429];

const seconds = (samples: number): number => samples / INPUT_RATE;
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const join = (a: string, b: string): string => [a.trim(), b.trim()].filter(Boolean).join(' ');

function errorOf(err: unknown): SttError {
  if (err instanceof SttError) return err;
  const code = (err as { code?: unknown } | null)?.code;
  const gone = code === 'unknown_id' || code === 'disabled';
  const message = err instanceof Error ? err.message : String(err);
  return new SttError(gone ? 'stt_not_configured' : 'stt_failed', message, !gone && code !== 'denied');
}

function sleep(ms: number, until: Promise<unknown>): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    void until.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

const aborted = (signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', () => resolve(), { once: true });
  });

/** A stream of the bridge as something that is waited for. */
interface Channel {
  stream: MinimalStream;
  /** The next message; null once closed. */
  receive(): Promise<string | ArrayBuffer | null>;
}

async function openChannel(ctx: SttContext, query?: string): Promise<Channel> {
  const stream = await ctx.transport.openStream({ id: ctx.prefs.source, ...(query ? { query } : {}) });
  const messages: Array<string | ArrayBuffer> = [];
  let closed = false;
  let wake: (() => void) | null = null;
  stream.onmessage = (data) => {
    messages.push(data);
    wake?.();
  };
  const close = (): void => {
    closed = true;
    wake?.();
  };
  stream.onclose = close;
  ctx.signal.addEventListener('abort', () => {
    close();
    stream.close();
  });
  if (ctx.signal.aborted) {
    stream.close();
    closed = true;
  }
  return {
    stream,
    async receive() {
      while (!messages.length && !closed) await new Promise<void>((resolve) => (wake = resolve));
      wake = null;
      return messages.shift() ?? null;
    },
  };
}

/** Sends the recording as it grows, then calls `end` (not when it was too short to send). */
async function feed(ctx: SttContext, send: (piece: Int16Array<ArrayBuffer>) => void | Promise<void>): Promise<boolean> {
  for (let piece = await ctx.utterance.next(); piece; piece = await ctx.utterance.next()) {
    if (ctx.signal.aborted) return false;
    await send(piece);
  }
  return !ctx.signal.aborted;
}

function parseJson(data: string | ArrayBuffer): Record<string, unknown> | null {
  if (typeof data !== 'string') return null;
  try {
    const value = JSON.parse(data) as unknown;
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function deepgram(ctx: SttContext): Promise<string> {
  const { prefs, timing } = ctx;
  const query = new URLSearchParams({ encoding: 'linear16', sample_rate: String(INPUT_RATE), channels: '1', interim_results: 'true' });
  if (prefs.model) query.set('model', prefs.model);
  if (prefs.language) query.set('language', prefs.language);
  const channel = await openChannel(ctx, query.toString());
  const { stream } = channel;
  let interim = '';
  let heard = false;
  let finalized = false;
  let closing = false;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const lost = (): string => {
    if (closing && (!timedOut || heard)) return interim;
    if (timedOut) throw new SttError('stt_timeout', 'The speech server did not answer.');
    throw new SttError('stt_failed', 'The speech server closed the connection.');
  };
  const giveUp = (): void => {
    if (closing) {
      timedOut = true;
      stream.close();
      stream.onclose?.(1000);
      return;
    }
    // A server that does not answer Finalize still flushes when it is closed.
    closing = true;
    stream.send(JSON.stringify({ type: 'CloseStream' }));
    timer = setTimeout(giveUp, timing.attempt + seconds(ctx.utterance.length) * 1000);
  };
  const sending = feed(ctx, (piece) => stream.send(pcmBytes(piece))).then((all) => {
    if (!all) return;
    finalized = true;
    stream.send(JSON.stringify({ type: 'Finalize' }));
    timer = setTimeout(giveUp, timing.flush);
  });
  sending.catch(() => stream.close());
  try {
    for (;;) {
      const data = await channel.receive();
      if (data === null) return lost();
      if (finalized && !closing) {
        clearTimeout(timer);
        timer = setTimeout(giveUp, timing.flush);
      }
      const message = parseJson(data);
      if (message?.['type'] === 'Error') throw new SttError('stt_failed', `The speech server says: ${text(message['message'])}`);
      if (message?.['type'] !== 'Results') continue;
      const alternatives = (message['channel'] as { alternatives?: Array<{ transcript?: unknown }> } | undefined)?.alternatives;
      const transcript = text(alternatives?.[0]?.transcript);
      heard ||= transcript !== '';
      if (finalized && message['from_finalize'] === true) return transcript;
      if (message['is_final'] === true) {
        interim = '';
        if (transcript) ctx.segment(transcript);
      } else {
        interim = transcript;
        ctx.partial(transcript);
      }
    }
  } finally {
    clearTimeout(timer);
    stream.close();
  }
}

/** Runs `work`, and fails it when `ms` pass after `arm` was called. */
function deadline<T>(work: (arm: (ms: number) => void) => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return new Promise<T>((resolve, reject) => {
    const arm = (ms: number): void => {
      clearTimeout(timer);
      timer = setTimeout(() => reject(new SttError('stt_timeout', 'The speech server did not answer.')), ms);
    };
    work(arm).then(resolve, reject);
  }).finally(() => clearTimeout(timer));
}

let streams = 0;

function realtimeSession(prefs: SpeechToTextPrefs): unknown {
  return {
    type: 'session.update',
    session: {
      type: 'transcription',
      audio: {
        input: {
          format: { type: 'audio/pcm', rate: REALTIME_RATE },
          transcription: { ...(prefs.model ? { model: prefs.model } : {}), ...(prefs.language ? { language: prefs.language } : {}) },
          turn_detection: null,
        },
      },
    },
  };
}

/** One message of a Realtime server: the whole text once it is done, else null. */
function hearRealtime(message: Record<string, unknown>, said: { text: string }): string | null {
  switch (message['type']) {
    case 'conversation.item.input_audio_transcription.delta':
    case 'transcription.delta':
      said.text += text(message['delta']);
      return null;
    case 'conversation.item.input_audio_transcription.completed':
      return text(message['transcript']);
    case 'transcription.done':
      return text(message['text']);
    case 'conversation.item.input_audio_transcription.failed':
    case 'error': {
      const error = (message['error'] ?? {}) as { code?: unknown; message?: unknown; type?: unknown };
      if (error.code === 'input_audio_buffer_commit_empty') return '';
      const why = text(error.message) || 'no reason given';
      throw new SttError('stt_failed', `The speech server says: ${why.slice(0, 200)}`, error.type !== 'invalid_request_error');
    }
    default:
      return null;
  }
}

async function openaiRealtime(ctx: SttContext): Promise<string> {
  const channel = await openChannel(ctx);
  const { stream } = channel;
  const id = `realtime-${++streams}`;
  try {
    return await deadline(async (arm) => {
      stream.send(JSON.stringify(realtimeSession(ctx.prefs)));
      let committed = false;
      let short = false;
      const sending = (async () => {
        const all = await feed(ctx, async (samples) => {
          const audio = await ctx.dsp.run({ op: 'append', stream: id, samples });
          stream.send(JSON.stringify({ type: 'input_audio_buffer.append', audio }));
        });
        if (!all) return;
        if (ctx.utterance.length < MIN_SAMPLES) {
          short = true;
          stream.close();
          stream.onclose?.(1000);
          return;
        }
        committed = true;
        stream.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
        arm(ctx.timing.attempt + seconds(ctx.utterance.length) * 1000);
      })();
      sending.catch(() => stream.close());
      const said = { text: '' };
      for (;;) {
        const data = await channel.receive();
        if (data === null) {
          if (short) return '';
          throw new SttError('stt_failed', 'The speech server closed the connection.');
        }
        const message = parseJson(data);
        if (!message) continue;
        const before = said.text.length;
        const done = hearRealtime(message, said);
        if (done !== null && committed) return done;
        if (said.text.length !== before) ctx.partial(said.text);
      }
    });
  } finally {
    stream.close();
    void ctx.dsp.run({ op: 'drop', stream: id }).catch(() => {});
  }
}

async function wyoming(ctx: SttContext): Promise<string> {
  const { prefs } = ctx;
  const channel = await openChannel(ctx);
  const { stream } = channel;
  const format = { rate: INPUT_RATE, width: 2, channels: 1 };
  try {
    return await deadline(async (arm) => {
      stream.send(
        encodeWyoming('transcribe', { ...(prefs.model ? { name: prefs.model } : {}), ...(prefs.language ? { language: prefs.language } : {}) }),
      );
      stream.send(encodeWyoming('audio-start', format));
      let stopped = false;
      let short = false;
      const sending = feed(ctx, (piece) => stream.send(encodeWyoming('audio-chunk', format, pcmBytes(piece)))).then((all) => {
        if (!all) return;
        if (ctx.utterance.length < MIN_SAMPLES) {
          short = true;
          stream.close();
          stream.onclose?.(1000);
          return;
        }
        stopped = true;
        stream.send(encodeWyoming('audio-stop'));
        arm(ctx.timing.attempt + seconds(ctx.utterance.length) * 1000);
      });
      sending.catch(() => stream.close());
      const decoder = new WyomingDecoder();
      let said = '';
      for (;;) {
        const data = await channel.receive();
        if (data === null) {
          if (short) return '';
          throw new SttError('stt_failed', 'The speech server closed the connection.');
        }
        if (typeof data === 'string') continue;
        const events: WyomingEvent[] = decoder.push(new Uint8Array(data));
        for (const event of events) {
          if (event.type === 'error') throw new SttError('stt_failed', `The speech server says: ${text(event.data['text'])}`);
          if (event.type === 'transcript-chunk') {
            said += text(event.data['text']);
            ctx.partial(said);
          } else if (event.type === 'transcript' && stopped) {
            return text(event.data['text']);
          }
        }
      }
    });
  } finally {
    stream.close();
  }
}

/** One upload of the OpenAI batch protocol. */
async function upload(ctx: SttContext, samples: Int16Array): Promise<string> {
  const { prefs } = ctx;
  const boundary = `lobby-${Math.random().toString(36).slice(2)}`;
  const fields: Array<[string, string]> = [];
  if (prefs.model) fields.push(['model', prefs.model]);
  if (prefs.language) fields.push(['language', prefs.language]);
  const limit = Math.round(ctx.timing.attempt + seconds(samples.length) * 1000);
  const body = await ctx.dsp.run({ op: 'multipart', samples, fields, boundary });
  const response = await ctx.transport.request<'http.request'>({
    type: 'http.request',
    id: prefs.source,
    method: 'POST',
    headers: [
      { name: 'content-type', value: `multipart/form-data; boundary=${boundary}` },
      { name: 'accept', value: 'application/json' },
    ],
    body_b64: body,
    timeout_ms: limit,
  });
  if (!response.ok) throw new SttError('stt_failed', `The speech server cannot be reached: ${response.error ?? 'no answer'}`);
  const status = response.status ?? 0;
  if (status < 200 || status >= 300) {
    // 400 is what FluidVoice says while it is busy with another recording.
    throw new SttError('stt_failed', `The speech server answered ${status}.`, TRANSIENT_STATUS.includes(status) || status >= 500);
  }
  const answer = parseJson(new TextDecoder().decode(fromBase64(response.body_b64 ?? '')));
  if (typeof answer?.['text'] !== 'string') throw new SttError('stt_failed', 'The speech server answered without a "text".', false);
  return answer['text'];
}

/** One run of the program, which finds the recording in its `{file}`. */
async function program(ctx: SttContext, samples: Int16Array): Promise<string> {
  const { prefs } = ctx;
  const input = await ctx.dsp.run({ op: 'wav', samples });
  const run = (placeholders?: Record<string, string>) =>
    ctx.transport.request<'exec.run'>({
      type: 'exec.run',
      id: prefs.source,
      input_file_b64: input,
      timeout_ms: Math.round(ctx.timing.attempt + seconds(samples.length) * 1000),
      ...(placeholders ? { placeholders } : {}),
    });
  let result;
  try {
    result = await run(prefs.language ? { language: prefs.language } : undefined);
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    // A command with no `{language}` in it does not allow one.
    if (!prefs.language || (code !== 'invalid' && code !== 'denied')) throw err;
    result = await run();
  }
  if (!result.ok) throw new SttError('stt_failed', `The speech program failed: ${result.error ?? 'no reason given'}`, false);
  const out = result.stdout_b64 ?? '';
  return base64Length(out) > 0 ? new TextDecoder().decode(fromBase64(out)).trim() : '';
}

/** All of the recording, in as many parts as the bridge's frames need. */
async function whole(ctx: SttContext, one: (ctx: SttContext, samples: Int16Array) => Promise<string>): Promise<string> {
  const length = ctx.utterance.length;
  let all = '';
  for (let from = 0; from < length; ) {
    let to = length;
    if (length - from > MAX_UPLOAD_SAMPLES) {
      const samples = ctx.utterance.slice(from, from + MAX_UPLOAD_SAMPLES);
      const cut = await ctx.dsp.run({ op: 'cut', samples, from: MIN_PART_SAMPLES, to: samples.length, forced: true });
      to = from + (cut ?? samples.length);
    }
    all = join(all, await one(ctx, ctx.utterance.slice(from, to)));
    from = to;
  }
  return all;
}

/**
 * Text while the player speaks: what was said so far is sent again and again, one request at a
 * time. Returns when the recording has ended. A failure here costs only the preview.
 */
async function previews(ctx: SttContext): Promise<void> {
  const stop = Promise.race([ctx.utterance.finished, aborted(ctx.signal)]);
  let settled = '';
  let from = 0;
  let sent = 0;
  for (;;) {
    await sleep(ctx.timing.partialInterval, stop);
    if (ctx.utterance.done || ctx.signal.aborted) return;
    const length = ctx.utterance.length;
    if (length < MIN_SAMPLES || length < sent + NEW_SAMPLES) continue;
    try {
      const tail = ctx.utterance.slice(from, length);
      let cut: number | null = null;
      if (tail.length > TAIL_SAMPLES) {
        const forced = tail.length > 2 * TAIL_SAMPLES;
        cut = await ctx.dsp.run({ op: 'cut', samples: tail, from: MIN_PART_SAMPLES, to: tail.length - INPUT_RATE, forced });
      }
      // Not abandoned when the recording ends meanwhile: the server would still be busy with it.
      const heard = await upload(ctx, cut === null ? tail : tail.slice(0, cut));
      if (ctx.signal.aborted) return;
      if (cut === null) {
        sent = length;
        ctx.partial(join(settled, heard));
      } else {
        settled = join(settled, heard);
        from += cut;
        sent = from;
      }
    } catch (err) {
      console.debug('[vr-lobby] speech preview', err);
    }
  }
}

async function openaiBatch(ctx: SttContext): Promise<string> {
  await previews(ctx);
  await ctx.utterance.finished;
  if (ctx.signal.aborted || ctx.utterance.length < MIN_SAMPLES) return '';
  // All of it at once, so that no word suffers from where a preview was cut. A busy server is tried again.
  const until = Date.now() + ctx.timing.retry + seconds(ctx.utterance.length) * 1000;
  let backoff = ctx.timing.backoff;
  for (;;) {
    try {
      return await whole(ctx, upload);
    } catch (err) {
      const error = errorOf(err);
      if (!error.transient || Date.now() >= until || ctx.signal.aborted) throw error;
      await sleep(backoff, aborted(ctx.signal));
      backoff = Math.min(2000, backoff * 2);
    }
  }
}

async function oneshotFile(ctx: SttContext): Promise<string> {
  await ctx.utterance.finished;
  if (ctx.signal.aborted || ctx.utterance.length < MIN_SAMPLES) return '';
  return whole(ctx, program);
}

const BACKENDS: Record<SpeechToTextPrefs['protocol'], (ctx: SttContext) => Promise<string>> = {
  deepgram,
  'openai-realtime': openaiRealtime,
  'openai-batch': openaiBatch,
  wyoming,
  'oneshot-file': oneshotFile,
};

/** Writes the recording down, and gives what is not yet in a `segment`. Rejects with `SttError`. */
export async function transcribe(ctx: SttContext): Promise<string> {
  try {
    return await BACKENDS[ctx.prefs.protocol](ctx);
  } catch (err) {
    throw errorOf(err);
  }
}
