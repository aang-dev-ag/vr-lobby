/**
 * Speaking to the other player's persona (docs/PERSONAS.md §5). The one who speaks needs no bridge:
 * their page records and sends the sound, the owner's page has its own bridge write it down, gives the
 * words to the persona and answers with them. Free of the DOM and of the room.
 */
import { CLIP_RATE } from '../audio/clip.ts';
import type { TalkStream } from '../world/agentTalk.ts';
import type { PeerMessage } from './types.ts';

/** What one message between the pages can carry, with room to spare. It goes in paced pieces (paced.ts). */
export const MAX_VOICE_SEC = 120;
const MAX_SAMPLES = MAX_VOICE_SEC * CLIP_RATE;
/** The owner's bridge writes down two of the friend's recordings at once, no more. */
const MAX_HEARING = 2;
const ANSWER_MS = 90_000;
/** Answers remembered, for a recording that comes a second time. */
const MAX_ANSWERED = 8;
/** Recordings of this page on their way or unanswered at once; the other side hears no more. */
const MAX_SENDING = MAX_HEARING;

export type VoiceMessage = Extract<PeerMessage, { t: 'voice' }>;
export type HeardMessage = Extract<PeerMessage, { t: 'heard' }>;

/** 16 bit mono, low byte first, as base64. */
export function encodeVoice(pieces: readonly Float32Array[]): string {
  let text = '';
  for (const piece of pieces) {
    for (let at = 0; at < piece.length; at += 4096) {
      const part = piece.subarray(at, at + 4096);
      const bytes = new Uint8Array(part.length * 2);
      const view = new DataView(bytes.buffer);
      for (let i = 0; i < part.length; i++) view.setInt16(i * 2, Math.round(Math.max(-1, Math.min(1, part[i])) * 32767), true);
      text += String.fromCharCode(...bytes);
    }
  }
  return btoa(text);
}

/** Null for what is no such sound, or is too long. */
export function decodeVoice(audio: unknown): Float32Array | null {
  if (typeof audio !== 'string' || audio.length === 0 || audio.length > Math.ceil((MAX_SAMPLES * 2) / 3) * 4) return null;
  let text: string;
  try {
    text = atob(audio);
  } catch {
    return null;
  }
  if (text.length % 2 !== 0) return null;
  const samples = new Float32Array(text.length / 2);
  for (let i = 0; i < samples.length; i++) {
    const value = text.charCodeAt(i * 2) | (text.charCodeAt(i * 2 + 1) << 8);
    samples[i] = (value >= 0x8000 ? value - 0x10000 : value) / 32767;
  }
  return samples;
}

/** A recording that did not get to their page waits this long for it to be there again. */
export const HOLD_MS = 180_000;

/** The connection went, or their page was renewed: what `sendPaced` says then (paced.ts). Another try can cure it. */
const notThere = (err: unknown): boolean => (err as { reason?: unknown } | null)?.reason === 'dropped';

interface Sending {
  done: (answer: { text?: string; error?: string }) => void;
  /** It did not get there, or their page forgot it: kept until their page is there again. False when it is not kept. */
  park: (why: string) => boolean;
  /** Their page is there: all of it goes again. */
  go: () => void;
}

/** The speaker's side. */
export function createVoiceSender(send: (message: VoiceMessage, signal: AbortSignal) => Promise<void> | void) {
  let serial = 0;
  /** Tells this page's recordings from those of the page before it, which their page may still remember. */
  const page = Math.random().toString(36).slice(2, 8);
  const waiting = new Map<string, Sending>();

  return {
    /**
     * A recording for the persona `id`, spoken to its body `body`. It ends with what the owner's bridge wrote down.
     * `held`: when it does not get there, it is sent again once their page is there again, for HOLD_MS at most.
     */
    stream(id: string, body: string, held = false): TalkStream {
      const req = `v${page}-${++serial}`;
      const pieces: Float32Array[] = [];
      let length = 0;
      return {
        push(samples) {
          // The pieces are views into the recorder's buffers, which it goes on using.
          if (length <= MAX_SAMPLES) pieces.push(samples.slice());
          length += samples.length;
        },
        finish: () =>
          new Promise<string>((resolve, reject) => {
            if (length > MAX_SAMPLES) return reject(new Error(`That was too long: say it in under ${MAX_VOICE_SEC / 60} minutes.`));
            if (waiting.size >= MAX_SENDING) return reject(new Error('What you said before is still on its way.'));
            let gone = new AbortController();
            let timer: ReturnType<typeof setTimeout> | undefined;
            let parked: ReturnType<typeof setTimeout> | undefined;
            const done = (answer: { text?: string; error?: string }): void => {
              clearTimeout(timer);
              clearTimeout(parked);
              waiting.delete(req);
              // Whatever has not left by now is not wanted any more.
              gone.abort();
              if (answer.error !== undefined) reject(new Error(answer.error));
              else resolve(answer.text ?? '');
            };
            const park = (why: string): boolean => {
              if (!held) return false;
              clearTimeout(timer);
              gone.abort();
              parked ??= setTimeout(() => done({ error: `${why} What you said was kept for ${HOLD_MS / 60_000} minutes, and could not be given to them.` }), HOLD_MS);
              return true;
            };
            const go = (): void => {
              gone.abort();
              const mine = (gone = new AbortController());
              clearTimeout(timer);
              const sending = async (): Promise<void> => send({ t: 'voice', req, id, body, audio: encodeVoice(pieces) }, mine.signal);
              void sending().then(
                () => {
                  if (mine.signal.aborted) return;
                  clearTimeout(parked);
                  parked = undefined;
                  // Their time to answer runs from when they have it, however long that took.
                  timer = setTimeout(() => done({ error: 'Their page did not answer.' }), ANSWER_MS);
                },
                (err: unknown) => {
                  if (mine.signal.aborted) return;
                  const why = err instanceof Error ? err.message : String(err);
                  if (!(notThere(err) && park(why))) done({ error: why });
                },
              );
            };
            waiting.set(req, { done, park, go });
            go();
          }),
        cancel: () => waiting.get(req)?.done({ error: 'It was cancelled.' }),
      };
    },
    answered(message: HeardMessage): void {
      waiting.get(message.req)?.done({
        ...(typeof message.text === 'string' ? { text: message.text } : {}),
        ...(typeof message.error === 'string' ? { error: message.error.slice(0, 200) } : {}),
      });
    },
    /** Their page is there, new or again: it has nothing of what was on its way, so that goes again. */
    again(): void {
      for (const sending of [...waiting.values()]) sending.go();
    },
    /** The other player is gone. What is kept for them waits for their return. */
    drop(): void {
      for (const sending of [...waiting.values()]) if (!sending.park('They left.')) sending.done({ error: 'They left.' });
    },
  };
}

export interface VoiceHearerOptions {
  /** Whether it is there to hear the friend. */
  allowed: (id: string) => boolean;
  /** The owner's bridge, writing down; null when it cannot. */
  /** For the persona `id`, or for the speech to text it names (services/store.ts). */
  listen: (id: string) => TalkStream | null;
  say: (id: string, body: string, text: string) => void;
  answer: (message: HeardMessage) => void;
}

/** The owner's side. */
export function createVoiceHearer(opts: VoiceHearerOptions) {
  const hearing = new Set<TalkStream>();
  /** What was answered last, by request: one that is sent again is not given to the persona twice. */
  const answered = new Map<string, HeardMessage>();
  const answer = (message: HeardMessage): void => {
    answered.set(message.req, message);
    if (answered.size > MAX_ANSWERED) answered.delete(answered.keys().next().value!);
    opts.answer(message);
  };
  return {
    /** A recording of the friend's is being written down: a swap of the page now would lose it. */
    get busy(): boolean {
      return hearing.size > 0;
    },
    async hear({ req, id, body, audio }: VoiceMessage): Promise<void> {
      if (typeof req !== 'string' || typeof id !== 'string' || typeof body !== 'string') return;
      const before = answered.get(req);
      if (before?.text !== undefined) return opts.answer(before);
      const refuse = (error: string): void => opts.answer({ t: 'heard', req, error });
      if (!opts.allowed(id)) return refuse('It is not there to hear you any more.');
      const samples = decodeVoice(audio);
      if (!samples) return refuse('The recording did not arrive whole.');
      if (hearing.size >= MAX_HEARING) return refuse('It is still hearing what you said before.');
      const stream = opts.listen(id);
      if (!stream) return refuse('Their lobby bridge cannot write down speech.');
      hearing.add(stream);
      try {
        stream.push(samples);
        const text = (await stream.finish()).trim();
        // Dropped, revoked or stopped while it was written down.
        if (!hearing.has(stream)) return;
        if (!opts.allowed(id)) return refuse('It is not there to hear you any more.');
        if (text !== '') opts.say(id, body, text);
        answer({ t: 'heard', req, text });
      } catch {
        if (hearing.has(stream)) refuse('Their lobby bridge could not write it down.');
      } finally {
        stream.cancel();
        hearing.delete(stream);
      }
    },
    drop(): void {
      for (const stream of hearing) stream.cancel();
      hearing.clear();
    },
  };
}
