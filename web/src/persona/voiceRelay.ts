/**
 * Speaking to the other player's persona (docs/PERSONAS.md §5). The one who speaks needs no bridge:
 * their page records and sends the sound, the owner's page has its own bridge write it down, gives the
 * words to the persona and answers with them. Free of the DOM and of the room.
 *
 * Where the owner's page says that it takes it so, the sound goes while it is spoken, in parts of a quarter of a
 * second, and the owner's bridge writes it down as it comes: letting go leaves only the last part and the writing
 * down. When a part does not get there, or the owner's page takes none, the whole recording goes after the control
 * is let go, as it did before. Either way a recording is given to the persona whole and once, or not at all.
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
export type VoicePartMessage = Extract<PeerMessage, { t: 'voice-part' }>;

/** What goes at once of a recording that is sent while it is spoken: a quarter of a second, a single small message. */
export const PART_SAMPLES = CLIP_RATE / 4;
/** A recording whose parts stopped coming for this long without a word is let go of (paced.ts: stallMs). */
export const PART_IDLE_MS = 20_000;
/** Recordings arriving in parts that are remembered at once, with those that were refused. */
const MAX_LIVE = 4;

/**
 * The way to their page for what is sent while it is made, with its messages in their order and paced
 * (peer.ts: sendLive); null when their page takes no parts, or is not there.
 */
export type LiveWay = (signal: AbortSignal) => { send(message: VoicePartMessage): Promise<void> } | null;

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
  /** Their page is there, or lacks a part: all of it goes again, whole. */
  go: () => void;
}

/** The speaker's side. `live`: for sending while it is spoken; without it every recording goes whole. */
export function createVoiceSender(send: (message: VoiceMessage, signal: AbortSignal) => Promise<void> | void, live?: LiveWay) {
  let serial = 0;
  /** Tells this page's recordings from those of the page before it, which their page may still remember. */
  const page = Math.random().toString(36).slice(2, 8);
  const waiting = new Map<string, Sending>();

  return {
    /**
     * A recording for the persona `id`, spoken to its body `body`. It ends with what the owner's bridge wrote down.
     * `held`: when it does not get there, it is sent again once their page is there again, for HOLD_MS at most.
     * `whole`: it goes only after it has ended, also where their page takes parts.
     */
    stream(id: string, body: string, held = false, whole = false): TalkStream {
      const req = `v${page}-${++serial}`;
      const pieces: Float32Array[] = [];
      let length = 0;
      /** Stops what is leaving now: the parts, or the whole. */
      let gone = new AbortController();
      /** Where the parts go; null when none do, and once one did not get away. */
      let lane = whole ? null : (live?.(gone.signal) ?? null);
      let parts = 0;
      /** Their page was told that the parts end here, or has answered. */
      let told = false;
      const fill = new Float32Array(PART_SAMPLES);
      let filled = 0;
      const part = (end?: 'said'): Promise<void> | null => {
        const to = lane;
        if (!to) return null;
        const sent = to.send({ t: 'voice-part', req, id, body, n: parts++, audio: encodeVoice([fill.subarray(0, filled)]), ...(end ? { end } : {}) });
        filled = 0;
        sent.catch(() => {
          if (lane === to) lane = null;
        });
        return sent;
      };
      /** No more parts go, and their page lets go of those it has. */
      const quit = (): void => {
        lane = null;
        if (parts === 0 || told) return;
        told = true;
        // On a way of its own, since the parts' way has ended; when it does not get there either, their page lets go by itself.
        void live?.(new AbortController().signal)?.send({ t: 'voice-part', req, id, body, n: parts, audio: '', end: 'dropped' }).catch(() => undefined);
      };
      return {
        push(samples) {
          // The pieces are views into the recorder's buffers, which it goes on using.
          if (length <= MAX_SAMPLES) pieces.push(samples.slice());
          length += samples.length;
          if (!lane) return;
          if (length > MAX_SAMPLES) {
            gone.abort();
            return quit();
          }
          for (let at = 0; at < samples.length && lane; ) {
            const take = Math.min(PART_SAMPLES - filled, samples.length - at);
            fill.set(samples.subarray(at, at + take), filled);
            filled += take;
            at += take;
            if (filled === PART_SAMPLES) void part();
          }
        },
        finish: () =>
          new Promise<string>((resolve, reject) => {
            const never = length > MAX_SAMPLES ? `That was too long: say it in under ${MAX_VOICE_SEC / 60} minutes.` : waiting.size >= MAX_SENDING ? 'What you said before is still on its way.' : null;
            if (never !== null) {
              gone.abort();
              quit();
              return reject(new Error(never));
            }
            let timer: ReturnType<typeof setTimeout> | undefined;
            let parked: ReturnType<typeof setTimeout> | undefined;
            const done = (answer: { text?: string; error?: string }): void => {
              clearTimeout(timer);
              clearTimeout(parked);
              waiting.delete(req);
              // Whatever has not left by now is not wanted any more.
              gone.abort();
              if (answer.error !== undefined) reject(new Error(answer.error));
              else {
                told = true;
                resolve(answer.text ?? '');
              }
            };
            const park = (why: string): boolean => {
              if (!held) return false;
              clearTimeout(timer);
              gone.abort();
              parked ??= setTimeout(() => done({ error: `${why} What you said was kept for ${HOLD_MS / 60_000} minutes, and could not be given to them.` }), HOLD_MS);
              return true;
            };
            /** Their time to answer runs from when they have it, however long that took. */
            const arrived = (): void => {
              clearTimeout(parked);
              parked = undefined;
              timer = setTimeout(() => done({ error: 'Their page did not answer.' }), ANSWER_MS);
            };
            /** All of it, whole: the way of a page that takes no parts, and of a recording whose parts did not all arrive. */
            const go = (): void => {
              gone.abort();
              quit();
              const mine = (gone = new AbortController());
              clearTimeout(timer);
              const sending = async (): Promise<void> => send({ t: 'voice', req, id, body, audio: encodeVoice(pieces) }, mine.signal);
              void sending().then(
                () => {
                  if (!mine.signal.aborted) arrived();
                },
                (err: unknown) => {
                  if (mine.signal.aborted) return;
                  const why = err instanceof Error ? err.message : String(err);
                  if (!(notThere(err) && park(why))) done({ error: why });
                },
              );
            };
            waiting.set(req, { done, park, go });
            // Most of it is there already: what is left of it goes as the last part.
            const mine = gone;
            const last = part('said');
            lane = null;
            if (!last) return go();
            last.then(
              () => {
                if (!mine.signal.aborted) arrived();
              },
              () => {
                if (!mine.signal.aborted) go();
              },
            );
          }),
        cancel: () => {
          gone.abort();
          quit();
          waiting.get(req)?.done({ error: 'It was cancelled.' });
        },
      };
    },
    answered(message: HeardMessage): void {
      // Its parts did not all get there: the whole of it goes.
      if (message.again === true) return waiting.get(message.req)?.go();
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

/** A recording that arrives in parts while it is spoken. */
interface Live {
  id: string;
  body: string;
  /** Written down as it comes; null when it was refused (`why`), or a part was missing or unreadable. */
  stream: TalkStream | null;
  why: string | null;
  next: number;
  samples: number;
  idle: ReturnType<typeof setTimeout> | undefined;
}

const NOT_THERE = 'It is not there to hear you any more.';
const NOT_WHOLE = 'The recording did not arrive whole.';

/** The owner's side. */
export function createVoiceHearer(opts: VoiceHearerOptions) {
  const hearing = new Set<TalkStream>();
  /** Those that are still being spoken, by request. */
  const lives = new Map<string, Live>();
  /** Those that have ended and are being written down, by request. */
  const writing = new Map<string, TalkStream>();
  /** The body that is being spoken to now. */
  let spoken: string | null = null;
  /** What was answered last, by request: one that is sent again is not given to the persona twice. */
  const answered = new Map<string, HeardMessage>();
  const answer = (message: HeardMessage): void => {
    answered.set(message.req, message);
    if (answered.size > MAX_ANSWERED) answered.delete(answered.keys().next().value!);
    opts.answer(message);
  };
  const refuse = (req: string, error: string): void => opts.answer({ t: 'heard', req, error });
  const look = (): void => {
    spoken = null;
    for (const live of lives.values()) if (live.stream && live.body !== '') spoken = live.body;
  };
  const letGo = (stream: TalkStream): void => {
    hearing.delete(stream);
    stream.cancel();
  };
  /** Lets go of one that is still being spoken, without a word. */
  const close = (req: string): void => {
    const live = lives.get(req);
    if (!live) return;
    lives.delete(req);
    clearTimeout(live.idle);
    if (live.stream) letGo(live.stream);
    look();
  };
  /** And of one that is being written down. */
  const unwrite = (req: string): void => {
    const stream = writing.get(req);
    if (!stream) return;
    writing.delete(req);
    letGo(stream);
  };
  /** The recording is all in `stream`: its text goes to the persona, and to the speaker. */
  const write = async (req: string, id: string, body: string, stream: TalkStream): Promise<void> => {
    writing.set(req, stream);
    try {
      const text = (await stream.finish()).trim();
      // Dropped, revoked or stopped while it was written down.
      if (!hearing.has(stream)) return;
      if (!opts.allowed(id)) return refuse(req, NOT_THERE);
      if (text !== '') opts.say(id, body, text);
      answer({ t: 'heard', req, text });
    } catch {
      if (hearing.has(stream)) refuse(req, 'Their lobby bridge could not write it down.');
    } finally {
      stream.cancel();
      hearing.delete(stream);
      if (writing.get(req) === stream) writing.delete(req);
    }
  };
  const open = (req: string, id: string, body: string): Live => {
    if (lives.size >= MAX_LIVE) close(lives.keys().next().value!);
    const no = !opts.allowed(id) ? NOT_THERE : hearing.size >= MAX_HEARING ? 'It is still hearing what you said before.' : null;
    const stream = no === null ? opts.listen(id) : null;
    const live: Live = { id, body, stream, why: no ?? (stream ? null : 'Their lobby bridge cannot write down speech.'), next: 0, samples: 0, idle: undefined };
    if (stream) hearing.add(stream);
    lives.set(req, live);
    return live;
  };
  return {
    /** A recording of the friend's is arriving in parts or being written down: a swap of the page now would lose it. */
    get busy(): boolean {
      return hearing.size > 0;
    },
    /** The body the friend is speaking to at this moment, for it to show that it hears; null when to none. */
    get spokenTo(): string | null {
      return spoken;
    },
    async hear({ req, id, body, audio }: VoiceMessage): Promise<void> {
      if (typeof req !== 'string' || typeof id !== 'string' || typeof body !== 'string') return;
      const before = answered.get(req);
      if (before?.text !== undefined) return opts.answer(before);
      // The whole of one that came in parts: the parts are not needed, and it is written down once.
      close(req);
      unwrite(req);
      if (!opts.allowed(id)) return refuse(req, NOT_THERE);
      const samples = decodeVoice(audio);
      if (!samples) return refuse(req, NOT_WHOLE);
      if (hearing.size >= MAX_HEARING) return refuse(req, 'It is still hearing what you said before.');
      const stream = opts.listen(id);
      if (!stream) return refuse(req, 'Their lobby bridge cannot write down speech.');
      hearing.add(stream);
      stream.push(samples);
      return write(req, id, body, stream);
    },
    /** A part of one that is being spoken. Nothing is given to the persona before the last, and only if none was missing. */
    part({ req, id, body, n, audio, end }: VoicePartMessage): void {
      if (typeof req !== 'string' || typeof id !== 'string' || typeof body !== 'string' || !Number.isInteger(n) || n < 0) return;
      if (end === 'dropped') {
        close(req);
        return unwrite(req);
      }
      const before = answered.get(req);
      if (before?.text !== undefined) return end === 'said' ? opts.answer(before) : undefined;
      if (writing.has(req)) return;
      let live = lives.get(req);
      if (!live) {
        // Its beginning is not here: this page is new, or let go of it. The speaker has all of it.
        if (n !== 0) return end === 'said' ? opts.answer({ t: 'heard', req, error: NOT_WHOLE, again: true }) : undefined;
        live = open(req, id, body);
      }
      clearTimeout(live.idle);
      if (live.stream) {
        const samples = audio === '' ? new Float32Array(0) : decodeVoice(audio);
        if (n !== live.next++ || !samples || samples.length > CLIP_RATE || (live.samples += samples.length) > MAX_SAMPLES) {
          letGo(live.stream);
          live.stream = null;
        } else if (samples.length > 0) live.stream.push(samples);
      }
      if (end !== 'said') {
        live.idle = setTimeout(() => close(req), PART_IDLE_MS);
        return look();
      }
      lives.delete(req);
      look();
      if (live.why !== null) return refuse(req, live.why);
      if (!live.stream) return opts.answer({ t: 'heard', req, error: NOT_WHOLE, again: true });
      void write(req, live.id, live.body, live.stream);
    },
    /** The speaker's page is new: what its old one was in the middle of saying will not be ended. */
    renewed(): void {
      for (const req of [...lives.keys()]) close(req);
    },
    drop(): void {
      for (const live of lives.values()) clearTimeout(live.idle);
      lives.clear();
      writing.clear();
      spoken = null;
      for (const stream of hearing) stream.cancel();
      hearing.clear();
    },
  };
}
