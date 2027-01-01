/**
 * Who gets the friend's place when somebody dials the lobby. There are two players, and the host's page
 * cannot tell who dials: a friend whose page was reloaded, their second tab, or anything else that has
 * the link. So the one who is in the room keeps their place for as long as their connection is alive,
 * and whoever dials meanwhile waits and is let in the moment it is not.
 *
 * Nothing of this is on the wire: the one who waits has dialled and said hello as always, and is
 * answered later. It works the same with a page of the version before.
 */
import type { SignalingMessage } from '../protocol/signalingMessages.ts';

/**
 * A connection that brought nothing for this long is not alive: no pose, no voice packet, no message.
 * Poses come ten times a second and more while the friend's page draws, voice packets go on while it does
 * not, and the page counts the voice packets once a second: three of those counts in a row without one.
 */
export const LINK_QUIET_MS = 3000;
/** How often the one who waits is looked at again. */
export const NEWCOMER_POLL_MS = 250;
/** What one who waits said is kept for them, up to this many messages: a hello and a few candidates. */
export const NEWCOMER_MAX_QUEUED = 64;

/** The friend's connection is up, and something came over it lately. */
export function linkAlive(link: { linked: boolean; lastHeardMs: number }, nowMs: number): boolean {
  return link.linked && nowMs - link.lastHeardMs < LINK_QUIET_MS;
}

/**
 * How someone who dialled came to be dealt with. `accepted`: nobody was there. `replaced`: they took the
 * place of a connection that was not alive. `held`: the friend is there, they wait. `promoted`: they waited,
 * and are let in. `gone`: they waited and left, or gave way to someone newer.
 */
export type CallerEvent = 'accepted' | 'replaced' | 'held' | 'promoted' | 'gone';

export interface NewcomerGateOptions<Conn> {
  /** The friend's connection as it is now (`linkAlive`). */
  alive: () => boolean;
  /** `conn` is the friend's from now on, with what it said while it waited. */
  accept: (conn: Conn, queued: SignalingMessage[]) => void;
  /** A connection nobody listens to any more. */
  drop: (conn: Conn) => void;
  /** For the page's log: what happened to the caller with that number. Numbers count up from 1 and say nothing of who it is. */
  onCaller?: (event: CallerEvent, caller: number) => void;
  setInterval?: (run: () => void, ms: number) => unknown;
  clearInterval?: (timer: unknown) => void;
}

export class NewcomerGate<Conn> {
  private current: { conn: Conn; caller: number } | null = null;
  private pending: { conn: Conn; caller: number; queued: SignalingMessage[] } | null = null;
  private callers = 0;
  private timer: unknown = null;

  constructor(private readonly opts: NewcomerGateOptions<Conn>) {}

  /** The connection that has the friend's place. */
  get friend(): Conn | null {
    return this.current?.conn ?? null;
  }

  get waiting(): boolean {
    return this.pending !== null;
  }

  /** Somebody dialled. True when they are let in at once. */
  arrive(conn: Conn): boolean {
    if (this.current?.conn === conn || this.pending?.conn === conn) return this.current?.conn === conn;
    const caller = ++this.callers;
    if (this.current === null || !this.opts.alive()) {
      this.take({ conn, caller, queued: [] }, this.current === null ? 'accepted' : 'replaced');
      return true;
    }
    // Of two who wait, the newer is the likelier to still be there.
    if (this.pending) this.dismiss(this.pending);
    this.pending = { conn, caller, queued: [] };
    this.opts.onCaller?.('held', caller);
    this.timer ??= (this.opts.setInterval ?? setInterval)(() => this.review(), NEWCOMER_POLL_MS);
    return false;
  }

  /** A message came over `conn`. True when it is the friend's and is to be handled; one who waits has it kept. */
  message(conn: Conn, msg: SignalingMessage): boolean {
    if (this.current?.conn === conn) return true;
    if (this.pending?.conn === conn && this.pending.queued.length < NEWCOMER_MAX_QUEUED) this.pending.queued.push(msg);
    return false;
  }

  /** `conn` ended. True when it had the friend's place; one who waited takes it then. */
  closed(conn: Conn): boolean {
    if (this.pending?.conn === conn) {
      const { caller } = this.pending;
      this.pending = null;
      this.rest();
      this.opts.onCaller?.('gone', caller);
      return false;
    }
    if (this.current?.conn !== conn) return false;
    this.current = null;
    this.review();
    return true;
  }

  /** Lets the one who waits in if the friend's connection is not alive any more. */
  review(): void {
    if (this.pending && (this.current === null || !this.opts.alive())) {
      const next = this.pending;
      this.pending = null;
      this.rest();
      this.take(next, 'promoted');
    }
  }

  dispose(): void {
    if (this.pending) this.opts.drop(this.pending.conn);
    this.pending = null;
    this.current = null;
    this.rest();
  }

  private take(next: { conn: Conn; caller: number; queued: SignalingMessage[] }, event: CallerEvent): void {
    const before = this.current;
    this.current = { conn: next.conn, caller: next.caller };
    if (before) this.opts.drop(before.conn);
    this.opts.onCaller?.(event, next.caller);
    this.opts.accept(next.conn, next.queued);
  }

  private dismiss(waiting: { conn: Conn; caller: number }): void {
    this.opts.drop(waiting.conn);
    this.opts.onCaller?.('gone', waiting.caller);
  }

  private rest(): void {
    if (this.timer === null) return;
    (this.opts.clearInterval ?? ((timer) => clearInterval(timer as ReturnType<typeof setInterval>)))(this.timer);
    this.timer = null;
  }
}
