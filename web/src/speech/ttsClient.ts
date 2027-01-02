/**
 * The agents' voices. What an agent says is shown in writing first, then turned into sound through
 * the bridge (an OpenAI-compatible server, a Wyoming server, or a program) and played by the page.
 * A voice that fails undoes nothing: it is only logged.
 */
import type { AgentRef } from '../agents/agentChat.ts';
import type { MinimalBridgePrefs, MinimalTransport, SoundProducer, SpeechCallbacks, TextToSpeechPrefs } from '../minimalBridge/contracts.ts';
export type { SoundProducer };
import { base64Length, fromBase64, toBase64 } from '../shared/bytes.ts';
import { correctWavLengths, sniffSound } from './sounds.ts';
import type { SpeechDsp } from './dsp.ts';
import { pronounce } from './pronounce.ts';
import { Sentences } from './sentences.ts';
import { WyomingDecoder, encodeWyoming, type WyomingEvent } from './wyoming.ts';

/** How long one thing said may take to turn into sound. */
const TIMEOUT_MS = 30_000;
/** As much sound as the page takes for one thing said. */
export const MAX_VOICE_BYTES = 5 * 1024 * 1024;
/** So many answers may wait for their turn. One more, and the oldest that waits is left unsaid. */
const MAX_WAITING = 3;
/** Conservative initial synthesis cost (~3x RTFx) so pipelined chunks start early enough. */
const DEFAULT_MS_PER_CHAR = 25;
const MIN_LEAD_MS = 1_500;
const MAX_LEAD_MS = 8_000;
/** How fast a voice reads, where the page does not say how long a sound is. */
const CHARS_PER_SECOND = 15;
const VOICE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** Enough of a WAV to find the start of its sound. A multiple of 4, so that it decodes by itself. */
const HEAD_CHARS = 4096;

export interface Sound {
  audio_b64: string;
  mime: string;
}

/** Checks what came back without decoding all of it. */
export function checkedSound(audio: string): Sound {
  const length = base64Length(audio);
  if (length <= 0) throw new Error('no sound came back');
  if (length > MAX_VOICE_BYTES) throw new Error(`more than ${MAX_VOICE_BYTES} bytes of sound`);
  const head = fromBase64(audio.slice(0, HEAD_CHARS));
  const mime = sniffSound(head);
  if (!mime) throw new Error('what came back is not a WAV, MP3 or Ogg sound');
  const fixed = correctWavLengths(head, length);
  return { mime, audio_b64: fixed ? toBase64(head) + audio.slice(HEAD_CHARS) : audio };
}

interface Synthesis {
  transport: MinimalTransport;
  dsp: SpeechDsp;
  prefs: TextToSpeechPrefs;
  text: string;
  voice: string | undefined;
}

async function openaiHttp({ transport, prefs, text, voice }: Synthesis): Promise<Sound> {
  const body = { input: text, response_format: 'wav', ...(prefs.model ? { model: prefs.model } : {}), ...(voice ? { voice } : {}) };
  const response = await transport.request<'http.request'>({
    type: 'http.request',
    id: prefs.source,
    method: 'POST',
    headers: [{ name: 'content-type', value: 'application/json' }],
    body_b64: toBase64(new TextEncoder().encode(JSON.stringify(body))),
    timeout_ms: TIMEOUT_MS,
  });
  if (!response.ok) throw new Error(`cannot reach the server: ${response.error ?? 'no answer'}`);
  const status = response.status ?? 0;
  if (status < 200 || status >= 300) {
    // It says what was wrong: a voice or a model it does not have, say.
    const said = new TextDecoder().decode(fromBase64((response.body_b64 ?? '').slice(0, 400))).replace(/\p{Cc}+/gu, ' ');
    throw new Error(`the server answered ${status}: ${said}`);
  }
  return checkedSound(response.body_b64 ?? '');
}

interface Shape {
  rate: number;
  width: number;
  channels: number;
}

function shapeOf(data: Record<string, unknown>): Shape | null {
  const { rate, width, channels } = data;
  if (typeof rate !== 'number' || typeof width !== 'number' || typeof channels !== 'number') return null;
  const whole = Number.isInteger(rate) && Number.isInteger(width) && Number.isInteger(channels);
  const sane = rate >= 8000 && rate <= 192_000 && width >= 1 && width <= 4 && channels >= 1 && channels <= 2;
  return whole && sane ? { rate, width, channels } : null;
}

/** The sound of a `synthesize`: `audio-start`, `audio-chunk`s and `audio-stop`. */
class Collected {
  shape: Shape | null = null;
  readonly chunks: Uint8Array[] = [];
  private length = 0;

  /** True once it is all there. */
  take(event: WyomingEvent): boolean {
    if (event.type === 'audio-start') this.shape = shapeOf(event.data) ?? this.shape;
    else if (event.type === 'audio-chunk') {
      this.shape ??= shapeOf(event.data);
      this.chunks.push(event.payload);
      this.length += event.payload.length;
      if (this.length > MAX_VOICE_BYTES - 44) throw new Error(`more than ${MAX_VOICE_BYTES} bytes of sound`);
    } else if (event.type === 'error') {
      const said = [event.data['code'], event.data['text']].filter((part) => typeof part === 'string').join(' ');
      throw new Error(`the server says: ${said.slice(0, 200)}`);
    }
    return event.type === 'audio-stop';
  }
}

async function wyoming({ transport, dsp, prefs, text, voice }: Synthesis): Promise<Sound> {
  const stream = await transport.openStream({ id: prefs.source });
  const sound = new Collected();
  const decoder = new WyomingDecoder();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('the time is up')), TIMEOUT_MS);
      stream.onclose = () => reject(new Error('the server closed the connection'));
      stream.onmessage = (data) => {
        if (typeof data === 'string') return;
        try {
          if (decoder.push(new Uint8Array(data)).some((event) => sound.take(event))) resolve();
        } catch (err) {
          reject(err as Error);
        }
      };
      stream.send(encodeWyoming('synthesize', { text, ...(voice ? { voice: { name: voice } } : {}) }));
    });
  } finally {
    clearTimeout(timer);
    stream.onclose = stream.onmessage = null;
    stream.close();
  }
  if (!sound.shape || !sound.chunks.length) throw new Error('no sound came back');
  return { mime: 'audio/wav', audio_b64: await dsp.run({ op: 'wrap', ...sound.shape, chunks: sound.chunks }) };
}

async function oneshotFile({ transport, prefs, text, voice }: Synthesis): Promise<Sound> {
  const result = await transport.request<'exec.run'>({
    type: 'exec.run',
    id: prefs.source,
    stdin_b64: toBase64(new TextEncoder().encode(`${text}\n`)),
    // The bridge takes plain names only, as this becomes part of a command.
    ...(voice && VOICE_NAME.test(voice) ? { placeholders: { voice } } : {}),
    timeout_ms: TIMEOUT_MS,
  });
  if (!result.ok) throw new Error(result.error ?? 'the command failed');
  return checkedSound(result.output_file_b64 ?? '');
}

const BACKENDS: Record<TextToSpeechPrefs['protocol'], (synthesis: Synthesis) => Promise<Sound>> = {
  'openai-http': openaiHttp,
  wyoming,
  'oneshot-file': oneshotFile,
};

/** Every agent's and persona's words pass here, in whichever voice, so this is where they are spelled for it. */
export function synthesize(synthesis: Synthesis): Promise<Sound> {
  return BACKENDS[synthesis.prefs.protocol]({ ...synthesis, text: pronounce(synthesis.text) });
}

interface About {
  agent?: AgentRef;
  convo?: string;
}

interface Said {
  /** The answer these words are of. */
  answer: number;
  words: string;
  about: About;
  /** Instead of the player's usual voice. */
  voice: string | undefined;
  /** Custom per-chunk synthesizer (e.g. a persona's own voice). */
  produce?: SoundProducer | undefined;
  done: () => void;
}

export interface SpeakerOptions extends SpeechCallbacks {
  transport: MinimalTransport;
  dsp: SpeechDsp;
  prefs: () => MinimalBridgePrefs;
}

export interface Speaker {
  /** Resolves once it has been given to the page, or dropped. */
  speak(text: string, about?: About, voice?: string): Promise<void>;
  /** Queues pre-split chunks under one `answer` ID, optionally synthesized by `produce`. */
  speakChunks(answer: number, parts: readonly string[], about?: About, voice?: string, produce?: SoundProducer): Promise<void>;
  /** Of one speaker (`convo`, or else its agent's id), or of all: what waits or is being made is not played. */
  stop(speaker?: string): void;
}

const speakerOf = ({ convo, agent }: About): string => convo ?? agent?.id ?? '';

export const NO_VOICE = 'Not spoken: no voice is chosen. Pick one under All settings, Setup, Services: Voices.';

export function createSpeaker(options: SpeakerOptions): Speaker {
  let waiting: Said[] = [];
  let busy = false;
  /** That no voice is chosen was said: not again for every line, until one is. */
  let toldNone = false;
  /** Grow with a `stop` of all, or of one speaker: what was being made then is not played. */
  let generation = 0;
  const stops = new Map<string, number>();
  const stampOf = (about: About): string => `${generation}:${stops.get(speakerOf(about)) ?? 0}`;
  let wake: (() => void) | null = null;
  /** The sound the page has last: the next of the same answer is made shortly before it ends. */
  let playing: { answer: number; speaker: string; until: number; lastGenMs: number } | null = null;
  let msPerChar = DEFAULT_MS_PER_CHAR;

  /** How many seconds the page was given to play; null when nothing came of it. */
  const say = async (said: Said, mine: string): Promise<number | null> => {
    let sound: Sound | null = null;
    if (said.produce) {
      const produced = await said.produce(said.words);
      if (produced === null) return null;
      if (produced !== 'usual') sound = produced;
    }
    if (!sound) {
      const prefs = options.prefs().tts;
      if (!prefs) {
        if (!toldNone) options.unspoken?.(NO_VOICE, said.about);
        toldNone = true;
        return null;
      }
      if (options.transport.state !== 'connected') return null;
      toldNone = false;
      sound = await synthesize({ transport: options.transport, dsp: options.dsp, prefs, text: said.words, voice: said.voice ?? prefs.voice }).catch((err: unknown) => {
        options.unspoken?.(`Not spoken: the voice “${prefs.source}” failed (${err instanceof Error ? err.message : String(err)}).`.slice(0, 300), said.about);
        throw err;
      });
    }
    if (mine !== stampOf(said.about)) return null;
    const played = await options.play({ ...sound, ...said.about });
    const seconds = played && 'seconds' in played ? played.seconds : undefined;
    return typeof seconds === 'number' && seconds >= 0 && seconds < 600 ? seconds : said.words.length / CHARS_PER_SECOND;
  };

  /** How long until the next chunk of this answer should start synthesizing. */
  const due = (said: Said): number => {
    if (playing?.answer !== said.answer) return 0;
    const estimatedGenMs = Math.max(playing.lastGenMs, said.words.length * msPerChar);
    const lead = Math.min(MAX_LEAD_MS, Math.max(MIN_LEAD_MS, estimatedGenMs * 1.5 + 500));
    return playing.until - lead - Date.now();
  };

  const pause = async (wait: number): Promise<void> => {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, wait);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    wake = null;
  };

  const sayAll = async (): Promise<void> => {
    busy = true;
    for (let first = waiting[0]; first; first = waiting[0]) {
      // It stays among the waiting meanwhile, where it can still be dropped.
      const wait = due(first);
      if (wait > 0) await pause(wait);
      const said = waiting.shift();
      if (!said) break;
      const mine = stampOf(said.about);
      const asked = Date.now();
      try {
        const seconds = await say(said, mine);
        if (seconds !== null && mine === stampOf(said.about)) {
          const now = Date.now();
          const genMs = Math.max(1, now - asked);
          if (said.words.length >= 10) {
            msPerChar = msPerChar * 0.6 + Math.min(200, Math.max(2, genMs / said.words.length)) * 0.4;
          }
          const from = playing?.answer === said.answer ? Math.max(playing.until, now) : now;
          playing = { answer: said.answer, speaker: speakerOf(said.about), until: from + seconds * 1000, lastGenMs: genMs };
        }
      } catch (err) {
        console.warn('[vr-lobby] it could not be spoken', err);
      }
      said.done();
    }
    busy = false;
  };

  const dropAnswer = (answer: number): void => {
    for (const said of waiting) if (said.answer === answer) said.done();
    waiting = waiting.filter((said) => said.answer !== answer);
  };

  const speakChunks: Speaker['speakChunks'] = (answer, parts, about = {}, voice, produce) => {
    if (!parts.length) return Promise.resolve();
    if (!produce && !options.prefs().tts) {
      if (!toldNone) options.unspoken?.(NO_VOICE, about);
      toldNone = true;
      return Promise.resolve();
    }
    if (!produce) toldNone = false;
    const all = parts.map(
      (words) => new Promise<void>((done) => waiting.push({ answer, words, about, voice, produce, done })),
    );
    // An answer too many pushes out the oldest, all of it.
    while (new Set(waiting.map((said) => said.answer)).size > MAX_WAITING) dropAnswer(waiting[0]!.answer);
    if (!busy) void sayAll();
    return Promise.all(all).then(() => {});
  };

  return {
    speak(text, about = {}, voice) {
      const { id, parts } = Sentences.split(text);
      return speakChunks(id, parts, about, voice);
    },
    speakChunks,
    stop(speaker) {
      if (speaker === undefined) generation++;
      else stops.set(speaker, (stops.get(speaker) ?? 0) + 1);
      const goes = (said: Said): boolean => speaker === undefined || speakerOf(said.about) === speaker;
      if (speaker === undefined || playing?.speaker === speaker) playing = null;
      for (const said of waiting) if (goes(said)) said.done();
      waiting = waiting.filter((said) => !goes(said));
      wake?.();
    },
  };
}
