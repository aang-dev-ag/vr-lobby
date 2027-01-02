/**
 * The pause button over a puppet's head: either player holds what that puppet's agent is saying, and lets it go
 * on. Both see the same button and hear the same, so the page a puppet belongs to keeps whether it is held and
 * tells the friend (`world_voice_pause`, protocol/world.md §8); each page stops and goes on with its own sound
 * (agents/voices/agentVoice.ts).
 *
 * A puppet stays held until a player lets it go, it is slapped, or it leaves the room.
 */
import type { WorldVoiceMessage } from '../../world/types.ts';

/** While one of its puppets is held, a page says so again this often: a message may be lost, and a friend's page may have forgotten. */
export const PAUSE_REPEAT_MS = 2_000;
/** A friend's puppet of which that is not said again within this long is taken to go on. */
export const PAUSE_TIMEOUT_MS = 7_000;
/** A held puppet that has not been in the room for this long is gone, not just late (a live update brings bodies back a frame later). */
export const PAUSE_GONE_MS = 3_000;

/** What the button over a puppet shows. Null: there is none. */
export type PauseButton = 'pause' | 'resume' | null;

/** The button is there while the puppet's agent gives an answer or is held: to hold it, or to let it go on. */
export function pauseButton(state: { answering: boolean; held: boolean }): PauseButton {
  return state.held ? 'resume' : state.answering ? 'pause' : null;
}

export interface VoicePausesOptions {
  /** To the friend, if they are there. */
  send: (message: WorldVoiceMessage) => void;
  /** Whether that puppet, this side's (`own`) or the friend's, is in the room. */
  hasPuppet: (puppet: string, own: boolean) => boolean;
  /** A held puppet left the room: what it had still to say is dropped. */
  gone: (puppet: string, own: boolean) => void;
  now: () => number;
}

interface Held {
  /** Own: when the friend was last told. The friend's: when their page last said so. */
  atMs: number;
  /** Since when the puppet is missing from the room. */
  missingMs: number | null;
}

const NONE: Array<{ puppet: string; own: boolean }> = [];

type Pause = Extract<WorldVoiceMessage, { type: 'world_voice_pause' }>;

export class VoicePauses {
  private readonly own = new Map<string, Held>();
  private readonly theirs = new Map<string, Held>();

  constructor(private readonly opts: VoicePausesOptions) {}

  isHeld(puppet: string, own: boolean): boolean {
    return (own ? this.own : this.theirs).has(puppet);
  }

  /** Every puppet that is held, of both sides. */
  held(): Array<{ puppet: string; own: boolean }> {
    if (this.own.size + this.theirs.size === 0) return NONE;
    return [...[...this.own.keys()].map((puppet) => ({ puppet, own: true })), ...[...this.theirs.keys()].map((puppet) => ({ puppet, own: false }))];
  }

  /** A player pressed the button over that puppet here. The new state. */
  press(puppet: string, own: boolean): boolean {
    const on = !this.isHeld(puppet, own);
    this.set(puppet, own, on);
    // The friend's puppet is the friend's page's to keep: it is asked, and says what became of it.
    this.opts.send({ type: 'world_voice_pause', actor: puppet, on, ...(own ? {} : { yours: true as const }) });
    return on;
  }

  /** Without a word to the friend: their page does the same by itself (a slap), or said it. */
  set(puppet: string, own: boolean, on: boolean): void {
    const held = own ? this.own : this.theirs;
    if (on) held.set(puppet, { atMs: this.opts.now(), missingMs: null });
    else held.delete(puppet);
  }

  /** The friend's `world_voice_pause`. */
  handle(m: Pause): void {
    // `yours` is this side's puppet, pressed over there: it is held here, and both are told what holds.
    if (m.yours) {
      this.set(m.actor, true, m.on);
      this.opts.send({ type: 'world_voice_pause', actor: m.actor, on: m.on });
    } else this.set(m.actor, false, m.on);
  }

  /** Once a frame. */
  update(): void {
    const now = this.opts.now();
    for (const own of [true, false]) {
      for (const [puppet, held] of own ? this.own : this.theirs) {
        if (this.left(puppet, own, held, now)) continue;
        if (own && now - held.atMs >= PAUSE_REPEAT_MS) {
          held.atMs = now;
          this.opts.send({ type: 'world_voice_pause', actor: puppet, on: true });
        } else if (!own && now - held.atMs >= PAUSE_TIMEOUT_MS) this.theirs.delete(puppet);
      }
    }
  }

  private left(puppet: string, own: boolean, held: Held, now: number): boolean {
    if (this.opts.hasPuppet(puppet, own)) {
      held.missingMs = null;
      return false;
    }
    held.missingMs ??= now;
    if (now - held.missingMs < PAUSE_GONE_MS) return false;
    this.set(puppet, own, false);
    this.opts.gone(puppet, own);
    return true;
  }

  /** The friend left: their puppets go with them. */
  peerClosed(): void {
    this.theirs.clear();
  }

  /** This side's held puppets, for the build that takes the page over; the friend's are said again by their page. */
  snapshot(): string[] {
    return [...this.own.keys()];
  }

  restore(puppets: readonly string[]): void {
    // The friend is told at the next frame: they may have missed nothing, and it costs one message.
    for (const puppet of puppets) this.own.set(puppet, { atMs: -Infinity, missingMs: null });
  }
}
