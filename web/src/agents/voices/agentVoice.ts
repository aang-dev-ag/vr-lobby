/**
 * An agent's voice: the sound of what it just said, which the bridge made (`--tts-cmd`, `--tts-url`),
 * played from where its body has its head, or in no place if it has no body. The friend's puppets'
 * voices are played here too (voiceShare.ts, docs/EMBODIED-AGENTS.md §5).
 *
 * A voice from a body is heard in full while the player looks towards it, and quietly while they look
 * away (`gazeGain`). Each page works that out from its own head, so nothing of it is sent.
 *
 * One speaker says one thing at a time; what else it says waits. Agents that stand close together take
 * turns. While either player talks the voices go on, quieter, and come back after; only an answer that
 * has not begun waits for them (agents/voices/voiceFloor.ts).
 *
 * A voice that both players hear begins for both at once (agents/voices/voiceCue.ts): one of this side's waits until
 * the friend's page has it, and one of the friend's until their page says that it begins.
 *
 * A player can hold a speaker (the pause button over a puppet, agents/voices/voicePause.ts): its voice stops where
 * it is, what else it says waits behind that, and it goes on from the same place when it is let go.
 */
import { voiceBus } from '../../audio/voiceLimiter.ts';
import { WorldError } from '../../world/types.ts';
import { CUE_LOST_MS, MAX_LEAD_S, type VoiceCue } from './voiceCue.ts';
import { fadeTimeConstant, mayStart, TURN_LINGER_MS, VOICE_FADE, type Turn } from './voiceFloor.ts';

/** As much sound as one thing said may be. The bridge sends no more. */
export const VOICE_MAX_BYTES = 4 * 1024 * 1024;
/**
 * So many things one speaker has said may wait: a long answer's sentences while it is not its turn, and
 * no more sound than a page can hold. One more, and the oldest that waits is dropped.
 */
export const VOICE_MAX_WAITING = 32;
/** And so many while a player holds the speaker, so that what it goes on to say meanwhile is there afterwards. */
export const VOICE_MAX_WAITING_HELD = 96;
/** A voice that is held, or let go, fades out and in over this long: a sound cut in the middle of a wave clicks. */
export const HOLD_FADE_S = 0.04;
/**
 * What a speaker says within this long of its last sound is the same answer going on: it does not wait for a
 * player who talks, and its pause button stays over its head meanwhile.
 */
export const ANSWER_GAP_MS = 4000;
/** How often it is looked whether somebody may go on, where no frames are drawn. */
const TURN_CHECK_MS = 200;
/**
 * A voice at arm's length is as loud as recorded; further off it falls away, as things in the room do (at 3 m it is
 * half as loud). Nearer than this it is not louder: the `inverse` model takes a distance under the reference for the
 * reference. What else could bring it over full scale ends at the limiter (audio/voiceLimiter.ts).
 */
const REF_DISTANCE_M = 1.5;

/** A voice within this angle of where the head points is heard in full. */
export const GAZE_FULL_DEG = 40;
/** From this angle on it is at its quietest. */
export const GAZE_AWAY_DEG = 100;
/** How loud a voice is then: not silent, so that a player notices a puppet behind them and can turn to it. */
export const GAZE_AWAY_GAIN = 0.15;
/** Time constants of the easing: up in about 0.15 s, down in about 0.5 s, so that a glance does not pump the volume. */
export const GAZE_UP_S = 0.05;
export const GAZE_DOWN_S = 0.17;
/** A smaller change of loudness than this is not scheduled anew. */
const GAZE_STEP = 0.005;

type Point = { x: number; y: number; z: number };
/** The player's head: where it is in the room, and which way it points. */
export interface Gaze {
  pos: Point;
  forward: Point;
}

/** How loud a voice at `at` is for a head that looks so: 1 towards it, `GAZE_AWAY_GAIN` away, smooth between. */
export function gazeGain({ pos, forward }: Gaze, at: Point): number {
  const x = at.x - pos.x;
  const y = at.y - pos.y;
  const z = at.z - pos.z;
  const length = Math.hypot(x, y, z) * Math.hypot(forward.x, forward.y, forward.z);
  // A head inside the puppet's, or one that points nowhere: there is no looking away.
  if (length < 1e-6) return 1;
  const deg = (Math.acos(Math.max(-1, Math.min(1, (x * forward.x + y * forward.y + z * forward.z) / length))) * 180) / Math.PI;
  const t = Math.max(0, Math.min(1, (deg - GAZE_FULL_DEG) / (GAZE_AWAY_DEG - GAZE_FULL_DEG)));
  return GAZE_AWAY_GAIN + (1 - GAZE_AWAY_GAIN) * (1 - t * t * (3 - 2 * t));
}

export interface AgentVoiceOptions {
  /** The page's audio, whose listener is where the player's ears are. Null: none yet. */
  context: () => AudioContext | null;
  /** Where the speaker's head is, in the room. Null: it has no body. */
  headOf: (speaker: string) => Point | null;
  /** The player's head. */
  gaze: () => Gaze;
  hrtf: boolean;
  /** Whether this player or the friend is talking, for an answer that has not begun: it waits. */
  talking?: () => boolean;
  /** Whether the voices are low now, under a player's talk (`TalkFade`). */
  low?: () => boolean;
  /** Whether a player holds that speaker: it says nothing until it is let go, and loses nothing. */
  held?: (speaker: string) => boolean;
  /** What this player has that speaker's voice multiplied by (audio/soundLevels.ts). */
  levelOf?: (speaker: string) => number;
  /** A sample was asked for by the player: it takes no turn, and is not held. */
  isSample?: (speaker: string) => boolean;
  now?: () => number;
  /** The cue of a sound the build before this one held (`HeldVoice`). */
  cueOf?: (speaker: string, say: number) => VoiceCue | undefined;
  /** Somebody began or stopped speaking. */
  onChange?: () => void;
}

/** One thing said, and from where in it it begins. */
interface Sound {
  buffer: AudioBuffer;
  from: number;
  /** One of this side's that the friend hears too. */
  cue?: VoiceCue | undefined;
  /** One of the friend's that begins when their page says so: its number, whether it was said and for when, and since when it waits. */
  theirs?: { say: number; go: boolean; sinceMs: number; atMs?: number | undefined } | undefined;
}

interface Speaking extends Sound {
  source: AudioBufferSourceNode;
  /** When it began, by the audio's clock. */
  startedAt: number;
  /** Null: it is heard in no place. */
  panner: PannerNode | null;
  /** How loud it is: by where the player looks, where it has a place, and by what they set. */
  gain: GainNode;
  /** The loudness the gain was last sent towards. */
  level: number;
  /** What makes it quieter under a player's talk, and whether it was last sent there. */
  fade: GainNode;
  low: boolean;
  x: number;
  y: number;
  z: number;
}

interface Speaker {
  now: Speaking | null;
  /** What a player held in the middle, and from where it goes on. */
  paused: Sound | null;
  waiting: Sound[];
  /** When it first had something to say, and when it took the turn it has; null while it waits for one. */
  asked: number;
  took: number | null;
  /** Until when the turn stays its own although nothing of it is heard. */
  lingerUntil: number;
  /** Until when what it says is the answer it was giving, going on. */
  answerUntil: number;
}

/** What a held speaker has still to say, for the build that takes the page over (live/hotUpdate.ts). */
export interface HeldVoice {
  speaker: string;
  /** `say`: its number for both pages, and with `theirs` it is the friend's to begin. */
  sounds: Array<{ buffer: AudioBuffer; from: number; say?: number; theirs?: true }>;
}

const NOBODY: string[] = [];

export class AgentVoice {
  private readonly speakers = new Map<string, Speaker>();
  /** What is being understood now, to be said or queued once it is. A silence drops these too. */
  private readonly coming = new Set<{ speaker: string; dropped: boolean; cue?: VoiceCue | undefined }>();
  /** The friend's page said that these begin, and they are not here yet: they begin as soon as they are. */
  private readonly early = new Map<string, { say: number; atMs: number | undefined }>();
  /** Counts what was asked for and which turns were taken, so that the earlier goes first. */
  private order = 0;
  private check: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly opts: AgentVoiceOptions) {}

  /**
   * Says it: now, or once it is that speaker's turn. Resolves once the sound is understood,
   * with how long it is and whether it comes from a body. Rejects when it is no sound.
   * `shared`: the cue of one of this side's that the friend hears too, or the number of one of theirs.
   */
  async speak(speaker: string, bytes: Uint8Array, shared?: VoiceCue | number): Promise<{ seconds: number; from: 'body' | 'nowhere'; waiting: number }> {
    if (bytes.length === 0 || bytes.length > VOICE_MAX_BYTES) throw new WorldError('invalid', `a voice is 1 to ${VOICE_MAX_BYTES} bytes of sound`);
    const ctx = this.opts.context();
    if (!ctx) throw new WorldError('unavailable', 'this page has no sound yet: the player has not started it');
    let buffer: AudioBuffer;
    const cue = typeof shared === 'object' ? shared : undefined;
    const coming = { speaker, dropped: false, cue };
    this.coming.add(coming);
    try {
      buffer = await ctx.decodeAudioData(bytes.slice().buffer);
    } catch {
      throw new WorldError('invalid', 'the browser cannot play this sound');
    } finally {
      this.coming.delete(coming);
    }
    const seconds = Math.round(buffer.duration * 100) / 100;
    const from = this.opts.headOf(speaker) ? 'body' : 'nowhere';
    if (coming.dropped) return { seconds, from, waiting: 0 };
    const entry = this.entryOf(speaker);
    const theirs = typeof shared === 'number' ? { say: shared, go: false, sinceMs: this.now() } : undefined;
    entry.waiting.push({ buffer, from: 0, cue, theirs });
    const early = this.early.get(speaker);
    if (theirs && early?.say === theirs.say) this.cued(speaker, theirs.say, 0, early.atMs);
    else this.takeTurns();
    if (entry.waiting.length > (this.held(speaker) ? VOICE_MAX_WAITING_HELD : VOICE_MAX_WAITING)) entry.waiting.shift();
    return { seconds, from, waiting: entry.waiting.length };
  }

  /** The friend's page says that its voice `say` begins now, or goes on, `from` so many seconds into it: at `atMs` by this page's clock, or now. */
  cued(speaker: string, say: number, from: number, atMs?: number): void {
    const entry = this.speakers.get(speaker);
    const sounds = entry ? [...(entry.paused ? [entry.paused] : []), ...entry.waiting] : [];
    const at = sounds.findIndex((sound) => sound.theirs?.say === say);
    if (!entry || at < 0) {
      if (entry?.now?.theirs?.say !== say) this.early.set(speaker, { say, atMs });
      return;
    }
    this.early.delete(speaker);
    // What came before it and was never begun is not said over there either.
    const left = sounds.filter((sound, i) => i >= at || !sound.theirs || sound.theirs.go);
    const sound = sounds[at];
    sound.from = Math.min(from, Math.max(0, sound.buffer.duration - 0.05));
    sound.theirs!.go = true;
    sound.theirs!.atMs = atMs;
    entry.paused = entry.paused && left[0] === entry.paused ? entry.paused : null;
    entry.waiting = entry.paused ? left.slice(1) : left;
    this.takeTurns();
  }

  /** This player will not hear what waits here (voices were muted): the friend, who has it, does. */
  leaveToFriend(): void {
    for (const { paused, waiting } of this.speakers.values()) {
      for (const sound of [...(paused ? [paused] : []), ...waiting]) sound.cue?.started(sound.from);
    }
    for (const { cue, dropped } of this.coming) if (!dropped) cue?.started(0);
  }

  /** Whether what that speaker says next waits for the friend's page: to have it, or to begin it. */
  private waitsForFriend(entry: Speaker): boolean {
    const next = entry.paused ?? entry.waiting[0];
    return next?.theirs ? !next.theirs.go : next?.cue ? !next.cue.ready() : false;
  }

  /** Forgets what the friend's page never began. */
  private forgetLost(key: string, entry: Speaker, now: number): void {
    const held = this.held(key);
    const lost = ({ theirs }: Sound): boolean => {
      if (!theirs || theirs.go) return false;
      if (held) theirs.sinceMs = now;
      return now - theirs.sinceMs >= CUE_LOST_MS;
    };
    if (entry.paused && lost(entry.paused)) entry.paused = null;
    if (entry.waiting.some(lost)) entry.waiting = entry.waiting.filter((sound) => !lost(sound));
  }

  private entryOf(speaker: string): Speaker {
    let entry = this.speakers.get(speaker);
    if (!entry) this.speakers.set(speaker, (entry = { now: null, paused: null, waiting: [], asked: this.order++, took: null, lingerUntil: 0, answerUntil: 0 }));
    return entry;
  }

  private held(speaker: string): boolean {
    return this.opts.held?.(speaker) ?? false;
  }

  private now(): number {
    return this.opts.now?.() ?? performance.now();
  }

  private isSample(speaker: string): boolean {
    return this.opts.isSample?.(speaker) ?? false;
  }

  private levelOf(speaker: string): number {
    return this.opts.levelOf?.(speaker) ?? 1;
  }

  /** Stops who a player holds, ends the turns that are over, and lets in who may speak now. */
  private takeTurns(): void {
    const ctx = this.opts.context();
    if (!ctx || this.speakers.size === 0) return;
    const now = this.now();
    const talking = this.opts.talking?.() ?? false;
    let changed = false;
    for (const [key, entry] of this.speakers) {
      if (entry.now && this.held(key)) {
        this.hold(entry, ctx);
        changed = true;
      }
      this.forgetLost(key, entry, now);
      if (!entry.now && !entry.paused && entry.waiting.length === 0 && now >= Math.max(entry.lingerUntil, entry.answerUntil)) this.speakers.delete(key);
    }
    // Who is in the middle of a turn goes on first, then who asked first.
    const inTurn = [...this.speakers].sort(([, a], [, b]) => (a.took ?? Infinity) - (b.took ?? Infinity) || a.asked - b.asked);
    for (const [key, entry] of inTurn) {
      if (entry.now || (!entry.paused && entry.waiting.length === 0)) continue;
      if (this.held(key) || this.waitsForFriend(entry)) continue;
      // The friend's page has looked at the turns already, and its player hears it now.
      const told = (entry.paused ?? entry.waiting[0])?.theirs !== undefined;
      const sample = told || this.isSample(key);
      // An answer does not begin on top of a player who is talking. One that is under way goes on, quieter.
      if (talking && !sample && !entry.paused && now >= entry.answerUntil) continue;
      if (!sample && !mayStart(this.turnOf(key, entry), this.othersThan(key))) continue;
      this.begin(key, entry, ctx);
      changed = true;
    }
    this.checkLater();
    if (changed) this.opts.onChange?.();
  }

  private turnOf(speaker: string, entry: Speaker): Turn {
    // Who is held by a player has no turn: those beside it need not wait for it.
    const holds = !this.held(speaker) && (entry.now !== null || entry.paused !== null || entry.lingerUntil > this.now());
    return { at: this.opts.headOf(speaker), playing: entry.now !== null, took: holds ? entry.took : null };
  }

  private othersThan(speaker: string): Turn[] {
    return [...this.speakers].filter(([key]) => key !== speaker && !this.isSample(key)).map(([key, entry]) => this.turnOf(key, entry));
  }

  /** While somebody is quiet who has more to say, or holds a turn: looked at again, also where no frames are drawn. */
  private checkLater(): void {
    if (this.check !== undefined || ![...this.speakers.values()].some((entry) => !entry.now)) return;
    this.check = setTimeout(() => {
      this.check = undefined;
      this.takeTurns();
    }, TURN_CHECK_MS);
  }

  /** A player holds it: its sound fades out at once, and where it had got to is kept to go on from. */
  private hold(entry: Speaker, ctx: AudioContext): void {
    const said = entry.now;
    if (!said) return;
    entry.now = null;
    const t = ctx.currentTime;
    const at = said.from + t - said.startedAt;
    entry.answerUntil = this.now() + ANSWER_GAP_MS;
    // All but over: there is nothing left to go on with.
    if (at < said.buffer.duration - 0.1) {
      entry.paused = { buffer: said.buffer, from: Math.max(said.from, at), cue: said.cue, theirs: said.theirs && { ...said.theirs, go: false, sinceMs: this.now(), atMs: undefined } };
    }
    said.source.onended = () => this.unplug(said);
    said.gain.gain.setTargetAtTime(0, t, fadeTimeConstant(HOLD_FADE_S));
    try {
      said.source.stop(t + HOLD_FADE_S);
    } catch {
      // It had ended already.
      this.unplug(said);
    }
  }

  private begin(speaker: string, entry: Speaker, ctx: AudioContext): void {
    const next = entry.paused ?? (entry.waiting.shift() as Sound);
    entry.paused = null;
    entry.took ??= this.order++;
    const lead = next.theirs?.atMs === undefined ? (next.cue?.started(next.from) ?? 0) : Math.min(MAX_LEAD_S, Math.max(0, next.theirs.atMs - this.now()) / 1000);
    const startsAt = ctx.currentTime + lead;
    const source = ctx.createBufferSource();
    source.buffer = next.buffer;
    const head = this.opts.headOf(speaker);
    const gain = ctx.createGain();
    const fade = ctx.createGain();
    // What begins under a player's talk begins low. A sample was asked for by the player, and is not lowered.
    const low = !this.isSample(speaker) && (this.opts.low?.() ?? false);
    fade.gain.value = low ? VOICE_FADE.lowGain : 1;
    const said: Speaking = { source, ...next, startedAt: startsAt, panner: null, gain, fade, low, level: this.levelOf(speaker), x: head?.x ?? 0, y: head?.y ?? 0, z: head?.z ?? 0 };
    if (head) {
      const panner = ctx.createPanner();
      panner.panningModel = this.opts.hrtf ? 'HRTF' : 'equalpower';
      panner.distanceModel = 'inverse';
      panner.refDistance = REF_DISTANCE_M;
      panner.rolloffFactor = 1;
      panner.positionX.value = head.x;
      panner.positionY.value = head.y;
      panner.positionZ.value = head.z;
      // What begins while the player looks elsewhere begins quietly.
      said.level *= gazeGain(this.opts.gaze(), head);
      source.connect(gain).connect(fade).connect(panner).connect(voiceBus(ctx));
      said.panner = panner;
    } else {
      source.connect(gain).connect(fade).connect(voiceBus(ctx));
    }
    if (said.from > 0) {
      // It goes on in the middle of a sound: it comes in over a moment, so that nothing clicks.
      gain.gain.value = 0;
      gain.gain.setTargetAtTime(said.level, startsAt, fadeTimeConstant(HOLD_FADE_S));
    } else gain.gain.value = said.level;
    source.onended = () => {
      this.unplug(said);
      if (entry.now !== said) return;
      entry.now = null;
      // A sample keeps no turn.
      entry.lingerUntil = this.isSample(speaker) ? 0 : this.now() + TURN_LINGER_MS;
      entry.answerUntil = this.isSample(speaker) ? 0 : this.now() + ANSWER_GAP_MS;
      this.takeTurns();
      this.opts.onChange?.();
    };
    entry.now = said;
    source.start(lead > 0 ? startsAt : 0, said.from);
  }

  /** Stops a sound before its end. */
  private end(said: Speaking): void {
    said.source.onended = null;
    try {
      said.source.stop();
    } catch {
      // It had ended already.
    }
    this.unplug(said);
  }

  private unplug({ source, gain, fade, panner }: Speaking): void {
    source.disconnect();
    gain.disconnect();
    fade.disconnect();
    panner?.disconnect();
  }

  /**
   * Once per frame, after the poses: a voice goes along with its body, is as loud as the player's gaze makes it,
   * and goes down under a player's talk and comes back after it.
   */
  update(): void {
    this.takeTurns();
    const talk = this.opts.low?.() ?? false;
    for (const [speaker, { now }] of this.speakers) {
      if (!now) continue;
      const t = now.gain.context.currentTime;
      const low = talk && !this.isSample(speaker);
      if (low !== now.low) {
        now.low = low;
        // From wherever it has got to, also when the talk begins again before the voice is back.
        now.fade.gain.setTargetAtTime(low ? VOICE_FADE.lowGain : 1, t, fadeTimeConstant(low ? VOICE_FADE.downS : VOICE_FADE.upS));
      }
      // A body that is gone leaves its voice where it last was.
      const head = now.panner && this.opts.headOf(speaker);
      if (now.panner && head && (head.x !== now.x || head.y !== now.y || head.z !== now.z)) {
        now.x = head.x;
        now.y = head.y;
        now.z = head.z;
        now.panner.positionX.setTargetAtTime(head.x, t, 0.015);
        now.panner.positionY.setTargetAtTime(head.y, t, 0.015);
        now.panner.positionZ.setTargetAtTime(head.z, t, 0.015);
      }
      const level = this.levelOf(speaker) * (now.panner ? gazeGain(this.opts.gaze(), now) : 1);
      if (Math.abs(level - now.level) < GAZE_STEP) continue;
      // The gain eases from wherever it has got to: no step is heard.
      now.gain.gain.setTargetAtTime(level, t, level > now.level ? GAZE_UP_S : GAZE_DOWN_S);
      now.level = level;
    }
  }

  /** Who is speaking now. */
  get speaking(): string[] {
    return [...this.speakers].filter(([, s]) => s.now).map(([speaker]) => speaker);
  }

  /** Who is giving an answer: heard now, with more to say, held in the middle of it, or only just done with a sentence. */
  get answering(): string[] {
    return this.speakers.size === 0 ? NOBODY : [...this.speakers.keys()].filter((speaker) => !this.isSample(speaker));
  }

  /**
   * What there is of that speaker's sound: heard now, or waiting to be (for its turn, for a player who talks or
   * holds it, or to be understood). Null once its last sound is over, although its turn lingers.
   */
  soundOf(speaker: string): 'playing' | 'waiting' | null {
    const entry = this.speakers.get(speaker);
    if (entry?.now) return 'playing';
    if (entry && (entry.paused || entry.waiting.length > 0)) return 'waiting';
    for (const coming of this.coming) if (coming.speaker === speaker && !coming.dropped) return 'waiting';
    return null;
  }

  /** What the held speakers have still to say, in order, for the build that takes the page over. */
  handOver(): HeldVoice[] {
    const ctx = this.opts.context();
    return [...this.speakers].flatMap(([speaker, entry]) => {
      if (!this.held(speaker)) return [];
      // What is still fading out as this is asked.
      const { now } = entry;
      const first = entry.paused ?? (now && ctx ? { ...now, from: now.from + Math.max(0, ctx.currentTime - now.startedAt) } : null);
      const sounds = [...(first ? [first] : []), ...entry.waiting].map(({ buffer, from, cue, theirs }) => ({
        buffer,
        from,
        ...(theirs ? { say: theirs.say, theirs: true as const } : cue ? { say: cue.say } : {}),
      }));
      return sounds.length > 0 ? [{ speaker, sounds }] : [];
    });
  }

  /** Takes over what the build before held. Nothing of it is heard until its speaker is let go. */
  adopt(handed: readonly HeldVoice[]): void {
    for (const { speaker, sounds } of handed) {
      const entry = this.entryOf(speaker);
      const [first, ...rest] = sounds.map(({ buffer, from, say, theirs }): Sound => ({
        buffer,
        from,
        ...(say === undefined ? {} : theirs ? { theirs: { say, go: false, sinceMs: this.now() } } : { cue: this.opts.cueOf?.(speaker, say) }),
      }));
      if (!first) continue;
      if (first.from > 0) entry.paused = first;
      else entry.waiting.push(first);
      entry.waiting.push(...rest);
    }
    this.checkLater();
  }

  /** Silence: of one speaker, of those that match, or of all. What waited is not said either, nor what is coming. */
  stop(speaker?: string | ((speaker: string) => boolean)): void {
    const matches = typeof speaker === 'function' ? speaker : (key: string): boolean => speaker === undefined || key === speaker;
    for (const coming of this.coming) if (matches(coming.speaker)) coming.dropped = true;
    for (const [key, entry] of [...this.speakers]) {
      if (!matches(key)) continue;
      entry.waiting = [];
      entry.paused = null;
      const { now } = entry;
      entry.now = null;
      this.speakers.delete(key);
      if (now) this.end(now);
    }
    if (this.speakers.size === 0) {
      clearTimeout(this.check);
      this.check = undefined;
    }
    // Somebody may have waited for one of these.
    this.takeTurns();
    this.opts.onChange?.();
  }
}
