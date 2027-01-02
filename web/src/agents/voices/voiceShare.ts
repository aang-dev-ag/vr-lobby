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
 * The pieces go a few a frame, so that a voice does not hold up the world behind it. The channel
 * drops a message it cannot take; a voice with a piece missing is not played.
 *
 * Each page also says while its own player speaks (`world_speaking`), so that on both no agent begins an
 * answer meanwhile, and passes on which puppets a player holds (`world_voice_pause`, agents/voices/voicePause.ts) and
 * which are speaking (`world_voice_state`, world/puppets/puppetSpeech.ts).
 */
import { parseWorldMessage } from '../../world/messages.ts';
import { WORLD_VOICE_MAX_BYTES, WORLD_VOICE_PART_BYTES, type WorldVoiceMessage } from '../../world/types.ts';

/** How many pieces leave in one frame: about a megabyte a second at 60 frames. */
export const VOICE_PARTS_A_FRAME = 2;
/** So many voices may wait to be sent. One more, and the oldest that waits is not sent. */
export const VOICE_SEND_WAITING = 3;
/** A voice whose next piece does not come within this is given up. */
export const VOICE_PART_TIMEOUT_MS = 10_000;
/** Whether this player listens is said again this often, for a friend whose page has forgotten it. */
export const VOICE_HEARS_REPEAT_MS = 5_000;
/** While this player speaks it is said again this often; a friend of whom nothing more comes is done after the timeout. */
export const SPEAKING_REPEAT_MS = 1_000;
export const SPEAKING_TIMEOUT_MS = 3_000;

export interface VoiceShareOptions {
  send: (message: WorldVoiceMessage) => void;
  /** This player listens to puppets' voices. */
  hears: () => boolean;
  /** A voice of the friend's puppet `actor` is here, whole, as loud as its agent set it. */
  play: (actor: string, bytes: Uint8Array, volume: number) => void;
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

const toBase64 = (bytes: Uint8Array): string => {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
};

export class VoiceShare {
  private friendHears = false;
  private open = false;
  private said = 0;
  private toldMs = 0;
  /** When the friend was last told that this player speaks. Null: they were told of no speaking. */
  private spokeMs: number | null = null;
  /** When the friend last said that they speak. */
  private friendSpokeMs = -Infinity;
  private readonly outgoing: Array<{ actor: string; say: number; bytes: Uint8Array; part: number; parts: number; volume: number }> = [];
  private incoming: { actor: string; say: number; parts: number; pieces: Uint8Array[]; bytes: number; atMs: number; volume: number } | null = null;
  private readonly now: () => number;

  constructor(private readonly opts: VoiceShareOptions) {
    this.now = opts.now ?? (() => performance.now());
  }

  /**
   * The friend said hello, or this page took the connection over from the build before it, which heard
   * the hello: tell them whether this player listens.
   */
  peerJoined(): void {
    this.open = true;
    this.spokeMs = null;
    this.tell();
    this.opts.joined?.();
  }

  private tell(): void {
    this.toldMs = this.now();
    this.opts.send({ type: 'world_voice_hears', on: this.opts.hears() });
  }

  peerClosed(): void {
    this.open = false;
    this.friendHears = false;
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
    if (!this.friendListens || bytes.length === 0 || bytes.length > WORLD_VOICE_MAX_BYTES) return false;
    // What is being sent is finished; of what waits behind it, the oldest gives way.
    if (this.outgoing.length > VOICE_SEND_WAITING) this.outgoing.splice(1, 1);
    this.outgoing.push({ actor, say: (this.said = (this.said + 1) >>> 0), bytes, part: 0, parts: Math.ceil(bytes.length / WORLD_VOICE_PART_BYTES), volume });
    return true;
  }

  /**
   * That puppet is silent, this side's (`own`) or the friend's: what is on its way of its voice is given up,
   * and the friend is told.
   */
  hush(actor: string, own: boolean): void {
    if (own) {
      for (let i = this.outgoing.length - 1; i >= 0; i--) if (this.outgoing[i].actor === actor) this.outgoing.splice(i, 1);
    } else if (this.incoming?.actor === actor) this.incoming = null;
    if (this.open) this.opts.send({ type: 'world_hush', actor, ...(own ? {} : { yours: true as const }) });
  }

  /** Once a frame. */
  update(): void {
    if (this.open && this.now() - this.toldMs >= VOICE_HEARS_REPEAT_MS) this.tell();
    for (let sent = 0; sent < VOICE_PARTS_A_FRAME && this.outgoing.length > 0; sent++) {
      const voice = this.outgoing[0];
      const from = voice.part * WORLD_VOICE_PART_BYTES;
      this.opts.send({ type: 'world_voice', actor: voice.actor, say: voice.say, part: voice.part, parts: voice.parts, data: toBase64(voice.bytes.subarray(from, from + WORLD_VOICE_PART_BYTES)), ...(voice.volume === 1 ? {} : { volume: voice.volume }) });
      if (++voice.part >= voice.parts) this.outgoing.shift();
    }
    if (this.incoming && this.now() - this.incoming.atMs > VOICE_PART_TIMEOUT_MS) this.incoming = null;
  }

  /** True when the message was about voices and is dealt with. */
  handleMessage(message: unknown): boolean {
    const type = (message as { type?: unknown } | null)?.type;
    if (type !== 'world_voice' && type !== 'world_voice_hears' && type !== 'world_hush' && type !== 'world_speaking' && type !== 'world_voice_pause' && type !== 'world_voice_state') return false;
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
    if (m.part === 0) this.incoming = { actor: m.actor, say: m.say, parts: m.parts, pieces: [], bytes: 0, atMs: this.now(), volume: m.volume ?? 1 };
    const voice = this.incoming;
    if (!voice || voice.say !== m.say || voice.actor !== m.actor || voice.parts !== m.parts || voice.pieces.length !== m.part) {
      this.incoming = null;
      return;
    }
    let piece: Uint8Array;
    try {
      piece = Uint8Array.from(atob(m.data), (c) => c.charCodeAt(0));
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
    this.opts.play(voice.actor, whole, voice.volume);
  }
}
