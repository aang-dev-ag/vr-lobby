/**
 * A puppet's voice, for both players: the sound the bridge made of what an agent said goes to the
 * friend in pieces over the `world` channel, and the friend's page plays it from that puppet's head
 * (protocol/world.md §8, docs/EMBODIED-AGENTS.md §5).
 *
 * Nobody is sent a voice they would not hear: each page says whether its player listens
 * (`world_voice_hears`), and voices are muted until the player turns them on. It says so again every
 * few seconds: a page that has just updated itself kept the connection, but has forgotten what it
 * was told, and nobody says hello twice.
 *
 * Both players hear a voice at the same moment (agents/voices/voiceCue.ts): the friend's page says when it has it
 * (`world_voice_ready`), and this one when it begins (`world_voice_start`). A friend's page from before that plays
 * it when it is there.
 *
 * The pieces go a few a frame, so that a voice does not hold up the world behind it. The channel
 * drops a message it cannot take; a voice with a piece missing is not played.
 *
 * Each page also says while its own player speaks (`world_speaking`), so that on both no agent begins an
 * answer meanwhile, and passes on which puppets a player holds (`world_voice_pause`, agents/voices/voicePause.ts) and
 * which are speaking (`world_voice_state`, world/puppets/puppetSpeech.ts).
 */
import { parseWorldMessage } from '../../world/messages.ts';
import { WORLD_VOICE_MAX_BYTES, WORLD_VOICE_PART_BYTES, type WorldVoiceMessage } from '../../world/types.ts';
import { fromBase64, toBase64 } from '../../shared/bytes.ts';
import { CUE_WAIT_MS, WordTime, type VoiceCue } from './voiceCue.ts';

/** How many pieces leave in one frame: about a megabyte a second at 60 frames. */
export const VOICE_PARTS_A_FRAME = 2;
/** And at most so many at once, to catch up where no frames are drawn. */
const VOICE_PARTS_AT_ONCE = 24;
/**
 * No piece is handed over while more bytes than this wait to leave: on a slow line the word to begin would wait behind
 * what follows it, and so would the world.
 */
export const VOICE_QUEUE_BYTES = 64 * 1024;
/** Longer since the last frame than this, and frames are not being drawn as they should. */
const FRAME_LATE_MS = 100;
/** So many voices may wait to be sent, as many as wait to be heard here. One more, and the oldest that waits is not sent. */
export const VOICE_SEND_WAITING = 32;
/** A voice whose next piece does not come within this is given up. */
export const VOICE_PART_TIMEOUT_MS = 10_000;
/** Whether this player listens is said again this often, for a friend whose page has forgotten it. */
export const VOICE_HEARS_REPEAT_MS = 5_000;
/** How long a word takes is asked this often at first, until enough is known. */
const WORD_ASK_MS = 250;
/** While this player speaks it is said again this often; a friend of whom nothing more comes is done after the timeout. */
export const SPEAKING_REPEAT_MS = 1_000;
export const SPEAKING_TIMEOUT_MS = 3_000;

const VOICE_MESSAGES: ReadonlySet<string> = new Set<WorldVoiceMessage['type']>([
  'world_voice', 'world_voice_echo', 'world_voice_hears', 'world_voice_ready', 'world_voice_start', 'world_hush', 'world_speaking', 'world_voice_pause', 'world_voice_state',
]);

export interface VoiceShareOptions {
  send: (message: WorldVoiceMessage) => void;
  /** This player listens to puppets' voices. */
  hears: () => boolean;
  /** A voice of the friend's puppet `actor` is here, whole, as loud as its agent set it. `cued`: to be kept until `start` names it. */
  play: (actor: string, bytes: Uint8Array, volume: number, cued?: number) => void;
  /** The friend's voice `say`, kept until now, begins `from` so many seconds into it: at `atMs` by this page's clock, or now. */
  start?: (actor: string, say: number, from: number, atMs?: number) => void;
  /** How many bytes wait to leave by the channel voices go by. */
  queued?: () => number;
  /** The friend has a voice of this side's that may have waited for them. */
  ready?: () => void;
  /** The friend's `world_hush`: a puppet was slapped, this side's (`own`) or the friend's. */
  hushed: (actor: string, own: boolean) => void;
  /** The friend's player began, or stopped, speaking. */
  friendSpoke?: () => void;
  /** The friend's `world_voice_pause`: a player holds what a puppet says, or lets it go on (agents/voices/voicePause.ts). */
  paused?: (message: Extract<WorldVoiceMessage, { type: 'world_voice_pause' }>) => void;
  /** The friend's `world_voice_state`: what the voice of a puppet of theirs is doing (world/puppets/puppetSpeech.ts). */
  voiceState?: (message: Extract<WorldVoiceMessage, { type: 'world_voice_state' }>) => void;
  /** The friend said hello, or this page took the connection over. */
  joined?: () => void;
  /** The friend is gone. */
  closed?: () => void;
  now?: () => number;
}

export class VoiceShare {
  private friendHears = false;
  private open = false;
  /** Begins anywhere: a page that took over from another must not use the numbers of that one again. */
  private said = Math.floor(Math.random() * 0xffffffff);
  /** The friend's page begins a voice when it is told. */
  private friendCues = false;
  /** What was sent to be begun together, until it is: whether the friend has it, and since when it waits. */
  private readonly cues = new Map<number, { actor: string; ready: boolean; atMs: number }>();
  /** How long a word to the friend takes. */
  private word = new WordTime();
  private askedMs = 0;
  private updatedMs: number;
  private toldMs = 0;
  /** When the friend was last told that this player speaks. Null: they were told of no speaking. */
  private spokeMs: number | null = null;
  /** When the friend last said that they speak. */
  private friendSpokeMs = -Infinity;
  private readonly outgoing: Array<{ actor: string; say: number; bytes: Uint8Array; part: number; parts: number; volume: number; cued: boolean }> = [];
  private incoming: { actor: string; say: number; parts: number; pieces: Uint8Array[]; bytes: number; atMs: number; volume: number; cued: boolean } | null = null;
  private readonly now: () => number;

  constructor(private readonly opts: VoiceShareOptions) {
    this.now = opts.now ?? (() => performance.now());
    this.updatedMs = this.now();
  }

  /**
   * The friend said hello, or this page took the connection over from the build before it, which heard
   * the hello: tell them whether this player listens.
   */
  peerJoined(): void {
    this.open = true;
    // Their page may be a new one, with another clock.
    this.word = new WordTime();
    this.spokeMs = null;
    this.tell();
    this.opts.joined?.();
  }

  private askWord(): void {
    this.askedMs = this.now();
    this.opts.send({ type: 'world_voice_echo', at: this.askedMs });
  }

  private tell(): void {
    this.toldMs = this.now();
    this.opts.send({ type: 'world_voice_hears', on: this.opts.hears(), cues: true });
    this.askWord();
  }

  peerClosed(): void {
    this.open = false;
    this.friendHears = false;
    this.friendCues = false;
    this.cues.clear();
    this.word = new WordTime();
    this.spokeMs = null;
    this.friendSpokeMs = -Infinity;
    this.outgoing.length = 0;
    this.incoming = null;
    this.opts.closed?.();
  }

  /** The player muted or unmuted voices. */
  hearsChanged(): void {
    if (!this.opts.hears()) this.incoming = null;
    if (this.open) this.tell();
  }

  /** Whether the friend's player is speaking. */
  get friendSpeaks(): boolean {
    return this.now() - this.friendSpokeMs < SPEAKING_TIMEOUT_MS;
  }

  /** Whether this player is speaking now. The friend is told when that changes, and again while it lasts. */
  speaking(on: boolean): void {
    const toldLately = this.spokeMs !== null && this.now() - this.spokeMs < SPEAKING_REPEAT_MS;
    if (!this.open || (on ? toldLately : this.spokeMs === null)) return;
    this.spokeMs = on ? this.now() : null;
    this.opts.send({ type: 'world_speaking', on });
  }

  /** Whether the friend would hear a voice now. */
  get friendListens(): boolean {
    return this.open && this.friendHears;
  }

  /**
   * Sends what this side's puppet `actor` said. False when it is not sent: the friend is not there or does
   * not listen, or it is more sound than is shared.
   */
  share(actor: string, bytes: Uint8Array, volume = 1): boolean {
    return this.queue(actor, bytes, volume, false) !== null;
  }

  /**
   * The same, for a voice that is heard here too: with `cue`, it is to begin here when that says so, which begins
   * it for the friend. Without one, the friend's page plays it by itself.
   */
  shareTogether(actor: string, bytes: Uint8Array, volume = 1): { shared: boolean; cue?: VoiceCue } {
    const say = this.queue(actor, bytes, volume, this.friendCues);
    if (say === null) return { shared: false };
    if (!this.friendCues) return { shared: true };
    this.cues.set(say, { actor, ready: false, atMs: this.now() });
    return { shared: true, cue: this.cueOf(actor, say) };
  }

  /** The cue of a voice the friend was sent, also of one that the build before this one sent. */
  cueOf(actor: string, say: number): VoiceCue {
    return {
      say,
      ready: () => {
        const waits = this.cues.get(say);
        if (!waits || waits.ready || !this.friendListens || this.now() - waits.atMs >= CUE_WAIT_MS) return true;
        // No frames are drawn here: it would never get there.
        if (this.now() - this.updatedMs > FRAME_LATE_MS) this.update();
        return false;
      },
      started: (from) => {
        const together = this.friendListens && this.cues.get(say)?.ready !== false;
        this.cues.delete(say);
        const lead = together ? this.word.seconds : 0;
        const ahead = together ? this.word.aheadMs : null;
        const at = ahead === null ? null : Math.max(0, this.now() + lead * 1000 + ahead);
        if (this.open) this.opts.send({ type: 'world_voice_start', actor, say, ...(from > 0 ? { from } : {}), ...(at === null ? {} : { at }) });
        return lead;
      },
    };
  }

  /** The friend's voice `say` can begin here, or cannot be played at all. */
  isReady(actor: string, say: number): void {
    if (this.open) this.opts.send({ type: 'world_voice_ready', actor, say });
  }

  private queue(actor: string, bytes: Uint8Array, volume: number, cued: boolean): number | null {
    if (!this.friendListens || bytes.length === 0 || bytes.length > WORLD_VOICE_MAX_BYTES) return null;
    // What is being sent is finished; of what waits behind it, the oldest gives way.
    if (this.outgoing.length > VOICE_SEND_WAITING) for (const { say } of this.outgoing.splice(1, 1)) this.cues.delete(say);
    this.said = (this.said + 1) >>> 0;
    this.outgoing.push({ actor, say: this.said, bytes, cued, part: 0, parts: Math.ceil(bytes.length / WORLD_VOICE_PART_BYTES), volume });
    return this.said;
  }

  /**
   * That puppet is silent, this side's (`own`) or the friend's: what is on its way of its voice is given up,
   * and the friend is told.
   */
  hush(actor: string, own: boolean): void {
    if (own) {
      for (const [say, cue] of this.cues) if (cue.actor === actor) this.cues.delete(say);
      for (let i = this.outgoing.length - 1; i >= 0; i--) if (this.outgoing[i].actor === actor) this.outgoing.splice(i, 1);
    } else if (this.incoming?.actor === actor) this.incoming = null;
    if (this.open) this.opts.send({ type: 'world_hush', actor, ...(own ? {} : { yours: true as const }) });
  }

  /** Once a frame. */
  update(): void {
    const since = this.now() - this.updatedMs;
    this.updatedMs = this.now();
    const most = since > FRAME_LATE_MS ? Math.min(VOICE_PARTS_AT_ONCE, VOICE_PARTS_A_FRAME * Math.floor(since / 16)) : VOICE_PARTS_A_FRAME;
    if (this.open && this.now() - this.toldMs >= VOICE_HEARS_REPEAT_MS) this.tell();
    else if (this.open && this.word.fresh && this.now() - this.askedMs >= WORD_ASK_MS) this.askWord();
    for (let sent = 0; sent < most && this.outgoing.length > 0 && (this.opts.queued?.() ?? 0) <= VOICE_QUEUE_BYTES; sent++) {
      const voice = this.outgoing[0];
      const from = voice.part * WORLD_VOICE_PART_BYTES;
      this.opts.send({ type: 'world_voice', actor: voice.actor, say: voice.say, part: voice.part, parts: voice.parts, data: toBase64(voice.bytes.subarray(from, from + WORLD_VOICE_PART_BYTES)), ...(voice.volume === 1 ? {} : { volume: voice.volume }), ...(voice.cued ? { cued: true as const } : {}) });
      if (++voice.part >= voice.parts) this.outgoing.shift();
    }
    if (this.incoming && this.now() - this.incoming.atMs > VOICE_PART_TIMEOUT_MS) this.incoming = null;
  }

  /** True when the message was about voices and is dealt with. */
  handleMessage(message: unknown): boolean {
    const type = (message as { type?: unknown } | null)?.type;
    if (typeof type !== 'string' || !VOICE_MESSAGES.has(type)) return false;
    let m: WorldVoiceMessage;
    try {
      m = parseWorldMessage(message) as WorldVoiceMessage;
    } catch {
      // A piece that makes no sense spoils the voice it belongs to.
      if (type === 'world_voice') this.incoming = null;
      return true;
    }
    if (m.type === 'world_hush') {
      // `yours` is this side's. The sender's own is the friend's puppet here.
      if (!m.yours && this.incoming?.actor === m.actor) this.incoming = null;
      this.opts.hushed(m.actor, m.yours === true);
      return true;
    }
    if (m.type === 'world_voice_pause') {
      this.opts.paused?.(m);
      return true;
    }
    if (m.type === 'world_voice_echo') {
      if (m.back) this.word.took(m.at, m.here, this.now());
      else this.opts.send({ type: 'world_voice_echo', at: m.at, back: true, here: this.now() });
      return true;
    }
    if (m.type === 'world_voice_ready') {
      const waits = this.cues.get(m.say);
      if (waits?.actor !== m.actor) return true;
      waits.ready = true;
      this.opts.ready?.();
      return true;
    }
    if (m.type === 'world_voice_start') {
      if (this.opts.hears()) this.opts.start?.(m.actor, m.say, m.from ?? 0, m.at);
      return true;
    }
    if (m.type === 'world_voice_state') {
      this.opts.voiceState?.(m);
      return true;
    }
    if (m.type === 'world_speaking') {
      const before = this.friendSpeaks;
      this.friendSpokeMs = m.on ? this.now() : -Infinity;
      if (m.on !== before) this.opts.friendSpoke?.();
      return true;
    }
    if (m.type === 'world_voice_hears') {
      this.friendHears = m.on;
      this.friendCues = m.cues === true;
      if (!m.on) this.outgoing.length = 0;
      return true;
    }
    this.takePart(m);
    return true;
  }

  /** A piece of a voice: kept until the last has come, and then played. */
  private takePart(m: Extract<WorldVoiceMessage, { type: 'world_voice' }>): void {
    // Not listening: nothing is kept. The friend was told, and what was under way when it was is let pass.
    if (!this.opts.hears()) return;
    if (m.part === 0) this.incoming = { actor: m.actor, say: m.say, parts: m.parts, pieces: [], bytes: 0, atMs: this.now(), volume: m.volume ?? 1, cued: m.cued === true };
    const voice = this.incoming;
    if (!voice || voice.say !== m.say || voice.actor !== m.actor || voice.parts !== m.parts || voice.pieces.length !== m.part) {
      this.incoming = null;
      return;
    }
    let piece: Uint8Array;
    try {
      piece = fromBase64(m.data);
    } catch {
      this.incoming = null;
      return;
    }
    voice.bytes += piece.length;
    if (piece.length === 0 || piece.length > WORLD_VOICE_PART_BYTES || voice.bytes > WORLD_VOICE_MAX_BYTES) {
      this.incoming = null;
      return;
    }
    voice.pieces.push(piece);
    voice.atMs = this.now();
    if (voice.pieces.length < voice.parts) return;
    this.incoming = null;
    const whole = new Uint8Array(voice.bytes);
    let at = 0;
    for (const p of voice.pieces) {
      whole.set(p, at);
      at += p.length;
    }
    this.opts.play(voice.actor, whole, voice.volume, ...(voice.cued ? [voice.say] : []));
  }
}
