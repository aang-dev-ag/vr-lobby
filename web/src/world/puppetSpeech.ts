/**
 * Whether a puppet is speaking, for rule scripts and agents (`world.puppets()`, `puppet_list`, the event
 * `puppet_voice`): from the moment what its agent said is taken to be spoken until its last sound is over and
 * nothing more of it waits. It does not go off in the gap between two sentences, nor while the next one is
 * being made, and a puppet a player holds with the pause button stays `paused`.
 *
 * What it is made of, for a puppet of this page's own agents:
 * - words taken to be spoken that have not all been given to the page as sound yet (`accept`);
 * - sound this page has of it: heard now, waiting for its turn, or held (world/agentVoice.ts);
 * - sound that was made and is not heard here, because this player has voices muted (`unheard`): it lasts as
 *   long as the sound is, so that the friend who does hear it is not walked away from;
 * - where nothing speaks at all (no voice is chosen), the time it takes to read what it said over its head.
 *
 * A puppet of the friend's agents is as their page says (`world_voice_state`, said again while it lasts), and
 * as what is heard of it here. An older page says nothing: its puppets speak here only while they are heard.
 *
 * It never stays on: words that fail or are cut off end it, and so does one that has not moved for
 * `SPEAKING_STALL_MS`.
 */
import type { WorldEvent, WorldVoiceMessage } from './types.ts';

/** `queued`: it has something to say that has not begun (its voice is being made, or it waits for its turn). */
export const PUPPET_VOICES = ['silent', 'queued', 'speaking', 'paused'] as const;
export type PuppetVoice = (typeof PUPPET_VOICES)[number];

/** The event a script or an agent hears when a puppet's voice changes: `data` is `{ puppet, voice, speaking }`. */
export const PUPPET_VOICE_EVENT = 'puppet_voice';

/** The event of a puppet's voice changing: `peer_id` is the player the puppet belongs to. */
export function puppetVoiceEvent(puppet: string, peerId: number, voice: PuppetVoice): WorldEvent {
  return { name: PUPPET_VOICE_EVENT, peer_id: peerId, data: { puppet, voice, speaking: voice !== 'silent' } };
}

/** What a script or an agent is told of a puppet's voice, beside its `state`. */
export function puppetVoiceFields(voice: PuppetVoice): { speaking: boolean; voice: PuppetVoice } {
  return { speaking: voice !== 'silent', voice };
}

/** A puppet is done speaking once it has had nothing to say for this long: what it says next at once is the same speaking. */
export const SPEAKING_SETTLE_MS = 600;
/** One that has neither begun nor ended anything for this long is taken to be done: a sound that never plays must not hold a script for ever. */
export const SPEAKING_STALL_MS = 120_000;
/** How fast what a puppet said is read over its head, where nothing speaks it, and the least and the most time that takes. */
export const READ_CHARS_PER_SECOND = 15;
export const READ_MIN_MS = 1_500;
export const READ_MAX_MS = 8_000;
/** How long a sound that is not heard here is taken to be, where its length cannot be read from it. */
export const UNHEARD_SOUND_S = 4;
/** While one of its puppets speaks, a page says so again this often: a message may be lost, and a friend's page may have forgotten. */
export const VOICE_STATE_REPEAT_MS = 2_000;
/** A friend's puppet of which nothing more is said within this long is taken to be silent. */
export const VOICE_STATE_TIMEOUT_MS = 7_000;

/** How long it takes to read `text`. */
export function readingMs(text: string): number {
  return Math.max(READ_MIN_MS, Math.min(READ_MAX_MS, (text.trim().length / READ_CHARS_PER_SECOND) * 1000));
}

const ascii = (bytes: Uint8Array, at: number): string => String.fromCharCode(bytes[at] ?? 0, bytes[at + 1] ?? 0, bytes[at + 2] ?? 0, bytes[at + 3] ?? 0);
const u32 = (bytes: Uint8Array, at: number): number => ((bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8) | ((bytes[at + 2] ?? 0) << 16) | ((bytes[at + 3] ?? 0) << 24)) >>> 0;

/** How long a WAV sound is, from its header. Null: it is no WAV, or one that does not say. */
export function wavSeconds(bytes: Uint8Array): number | null {
  if (bytes.length < 44 || ascii(bytes, 0) !== 'RIFF' || ascii(bytes, 8) !== 'WAVE') return null;
  let rate = 0;
  for (let at = 12; at + 8 <= bytes.length; ) {
    const name = ascii(bytes, at);
    const size = u32(bytes, at + 4);
    if (name === 'fmt ') rate = u32(bytes, at + 16);
    // A sound that was streamed says a length it did not know: what follows is the sound.
    else if (name === 'data') return rate > 0 ? Math.min(size, bytes.length - at - 8) / rate : null;
    at += 8 + size + (size & 1);
  }
  return null;
}

/** What this page's sound has of a speaker: heard now, or waiting to be (for its turn, for a player, or held). */
export type Sounding = 'playing' | 'waiting' | null;

export interface PuppetSpeechOptions {
  now: () => number;
  /** What the page's sound has of one of this side's agents, by its key, or of the friend's puppet `their`. */
  soundOf: (who: { agent: string } | { their: string }) => Sounding;
  /** The agents of this side that the page's sound has something of, and the friend's puppets. */
  sounding: () => { agents: readonly string[]; theirs: readonly string[] };
  /** The puppet that is the body of this side's agent `key`, if it stands in the room. */
  bodyOf: (key: string) => string | undefined;
  /** Whether a player holds that puppet with the pause button. */
  isHeld: (puppet: string, own: boolean) => boolean;
  /** To the friend, if they are there. */
  send: (message: WorldVoiceMessage) => void;
  /** A puppet's voice changed: this side's (`own`) or the friend's. */
  changed?: (puppet: string, own: boolean, voice: PuppetVoice) => void;
}

/** What one of this side's agents has to say. */
interface Answer {
  /** What was taken to be spoken and is not all given to the page yet. */
  pending: number;
  /** Grows when it is cut off: what was taken before that no longer counts. */
  cuts: number;
  /** How much is left of sound that is not heard here, and of the time to read what nothing speaks. */
  unheardMs: number;
  /** Something of it was heard, or would have been. */
  begun: boolean;
  /** When it last had something to say. */
  activeMs: number;
  /** When it last began or ended anything, and what it looked like then. */
  stirredMs: number;
  looked: string;
  voice: PuppetVoice;
}

/** What is known of a puppet of the friend's. */
interface Theirs {
  /** What their page last said, and when. */
  said: PuppetVoice;
  atMs: number;
  begun: boolean;
  /** When it was last said or heard to have something to say, and whether it was heard here then. */
  activeMs: number;
  heard: boolean;
  voice: PuppetVoice;
}

const RANK: Record<PuppetVoice, number> = { silent: 0, queued: 1, speaking: 2, paused: 3 };

type State = Extract<WorldVoiceMessage, { type: 'world_voice_state' }>;

export class PuppetSpeech {
  private readonly answers = new Map<string, Answer>();
  private readonly theirs = new Map<string, Theirs>();
  /** What each puppet of this side's is doing now, and when the friend was last told. Only those that are not silent. */
  private readonly own = new Map<string, { voice: PuppetVoice; toldMs: number }>();
  /** The same of the friend's puppets, as scripts and agents are told. */
  private readonly theirVoices = new Map<string, PuppetVoice>();
  /** Reused every frame. */
  private readonly next = new Map<string, PuppetVoice>();
  private lastMs: number;

  constructor(private readonly opts: PuppetSpeechOptions) {
    this.lastMs = opts.now();
  }

  private answerOf(key: string): Answer {
    let answer = this.answers.get(key);
    if (!answer) this.answers.set(key, (answer = { pending: 0, cuts: 0, unheardMs: 0, begun: false, activeMs: this.opts.now(), stirredMs: this.opts.now(), looked: '', voice: 'silent' }));
    return answer;
  }

  /**
   * What the agent `key` said is taken to be spoken. The function it gives back is to be called once, when all of
   * it has been given to the page as sound, was dropped or failed; with `voiced` false where nothing speaks here,
   * and it only stands over the puppet's head to be read.
   */
  accept(key: string, text: string): (voiced: boolean) => void {
    const answer = this.answerOf(key);
    const { cuts } = answer;
    answer.pending++;
    let open = true;
    return (voiced) => {
      if (!open) return;
      open = false;
      if (this.answers.get(key) !== answer || answer.cuts !== cuts) return;
      answer.pending = Math.max(0, answer.pending - 1);
      if (!voiced) answer.unheardMs = Math.max(answer.unheardMs, readingMs(text));
    };
  }

  /** A sound of the agent `key` was made and is not heard on this page: it lasts `seconds`, where that is known. */
  unheard(key: string, seconds: number | null): void {
    const answer = this.answerOf(key);
    answer.unheardMs += (seconds !== null && seconds >= 0 && seconds < 600 ? seconds : UNHEARD_SOUND_S) * 1000;
  }

  /** The agents that match were cut off (a slap, voices muted): they are silent at once. */
  cut(matches: (key: string) => boolean): void {
    for (const [key, answer] of this.answers) {
      if (!matches(key)) continue;
      answer.cuts++;
      answer.pending = 0;
      answer.unheardMs = 0;
      answer.begun = false;
      answer.activeMs = -Infinity;
    }
  }

  /** The friend's `world_voice_state`: what a puppet of theirs is doing. */
  handle(m: State): void {
    const their = this.theirs.get(m.actor);
    if (their) {
      their.said = m.voice;
      their.atMs = this.opts.now();
    } else if (m.voice !== 'silent') this.theirs.set(m.actor, { said: m.voice, atMs: this.opts.now(), begun: false, activeMs: this.opts.now(), heard: false, voice: 'silent' });
  }

  /** The friend left: their puppets go with them. */
  peerClosed(): void {
    for (const their of this.theirs.values()) their.said = 'silent';
    for (const told of this.own.values()) told.toldMs = -Infinity;
  }

  /** The friend is there, or their page is a new one: they are told again what speaks. */
  peerJoined(): void {
    for (const told of this.own.values()) told.toldMs = -Infinity;
  }

  /** What a puppet's voice is doing: this side's (`own`) or the friend's. */
  voiceOf(puppet: string, own: boolean): PuppetVoice {
    return (own ? this.own.get(puppet)?.voice : this.theirVoices.get(puppet)) ?? 'silent';
  }

  /** Once a frame, and at once when something was said, held or cut off. */
  update(): void {
    const now = this.opts.now();
    const passed = Math.max(0, now - this.lastMs);
    this.lastMs = now;
    const { agents, theirs } = this.opts.sounding();
    if (this.answers.size + this.theirs.size + this.own.size + this.theirVoices.size + agents.length + theirs.length === 0) return;
    // What was held through a live update is here as sound alone, and so is what was said before the page knew.
    for (const key of agents) this.answerOf(key);
    for (const puppet of theirs) if (!this.theirs.has(puppet)) this.theirs.set(puppet, { said: 'silent', atMs: now, begun: false, activeMs: now, heard: false, voice: 'silent' });
    this.updateOwn(now, passed);
    this.updateTheirs(now);
  }

  private updateOwn(now: number, passed: number): void {
    const { next } = this;
    next.clear();
    for (const [key, answer] of this.answers) {
      const body = this.opts.bodyOf(key);
      const voice = this.look(key, answer, body, now, passed);
      if (voice === 'silent' && now - answer.activeMs >= SPEAKING_SETTLE_MS) this.answers.delete(key);
      // One without a body has nobody to be seen speaking.
      if (body !== undefined && RANK[voice] > RANK[next.get(body) ?? 'silent']) next.set(body, voice);
    }
    for (const [puppet, told] of this.own) {
      const voice = next.get(puppet) ?? 'silent';
      next.delete(puppet);
      if (voice !== told.voice) this.tell(puppet, voice, now);
      else if (now - told.toldMs >= VOICE_STATE_REPEAT_MS) {
        told.toldMs = now;
        this.opts.send({ type: 'world_voice_state', actor: puppet, voice });
      }
    }
    for (const [puppet, voice] of next) this.tell(puppet, voice, now);
  }

  private tell(puppet: string, voice: PuppetVoice, now: number): void {
    if (voice === 'silent') this.own.delete(puppet);
    else this.own.set(puppet, { voice, toldMs: now });
    this.opts.send({ type: 'world_voice_state', actor: puppet, voice });
    this.opts.changed?.(puppet, true, voice);
  }

  /** What one agent's voice is doing now. */
  private look(key: string, answer: Answer, body: string | undefined, now: number, passed: number): PuppetVoice {
    const sound = this.opts.soundOf({ agent: key });
    const held = body !== undefined && this.opts.isHeld(body, true);
    // What is not heard here goes on by the clock, and stands still while the puppet is held.
    let unheard = answer.unheardMs > 0;
    if (unheard && !held) {
      answer.begun = true;
      const left = answer.unheardMs - passed;
      answer.unheardMs = Math.max(0, left);
      // It ran out since the last look: that is when it was last heard, not now.
      if (left <= 0) {
        unheard = false;
        answer.activeMs = Math.max(answer.activeMs, now + left);
      }
    }
    const active = answer.pending > 0 || sound !== null || unheard;
    if (!active) {
      // Between two things it says at once, it is still what it was.
      if (now - answer.activeMs < SPEAKING_SETTLE_MS) return answer.voice;
      answer.begun = false;
      return (answer.voice = 'silent');
    }
    answer.activeMs = now;
    if (sound === 'playing' || unheard) answer.begun = true;
    const looks = `${answer.pending}:${sound}:${unheard}`;
    if (looks !== answer.looked || held || unheard) {
      answer.looked = looks;
      answer.stirredMs = now;
    }
    if (now - answer.stirredMs >= SPEAKING_STALL_MS) return (answer.voice = 'silent');
    return (answer.voice = held ? 'paused' : answer.begun ? 'speaking' : 'queued');
  }

  private updateTheirs(now: number): void {
    for (const [puppet, their] of this.theirs) {
      const said = now - their.atMs < VOICE_STATE_TIMEOUT_MS ? their.said : 'silent';
      const sound = this.opts.soundOf({ their: puppet });
      let voice: PuppetVoice;
      if (said === 'silent' && sound === null) {
        // Their page has waited already before it said so: only what was heard here last settles here.
        voice = their.voice !== 'silent' && their.heard && now - their.activeMs < SPEAKING_SETTLE_MS ? their.voice : 'silent';
        if (voice === 'silent') their.begun = false;
      } else {
        their.activeMs = now;
        their.heard = sound !== null;
        if (said === 'speaking' || sound === 'playing') their.begun = true;
        voice = said === 'paused' || this.opts.isHeld(puppet, false) ? 'paused' : their.begun ? 'speaking' : 'queued';
      }
      if (voice !== their.voice) {
        their.voice = voice;
        if (voice === 'silent') this.theirVoices.delete(puppet);
        else this.theirVoices.set(puppet, voice);
        this.opts.changed?.(puppet, false, voice);
      }
      if (voice === 'silent' && said === 'silent' && sound === null) this.theirs.delete(puppet);
    }
  }
}
