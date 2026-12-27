/** For this long after a question appears its buttons do nothing. */
export const ASK_GUARD_MS = 400;

/**
 * Keeps a press that was already under way from landing on "Allow": a permission question comes up
 * by itself, over whatever the player was about to press. What counts is when the press began.
 */
export class AskGuard {
  private readonly now: () => number;
  private askId: string | null = null;
  private since = -Infinity;
  private refused = false;

  constructor(now: () => number = () => performance.now()) {
    this.now = now;
  }

  /** The question that is open now, or null. The same one again changes nothing. */
  ask(id: string | null): void {
    if (id === this.askId) return;
    this.askId = id;
    this.appeared();
  }

  /** The open question came into view only now, as with a panel that was closed. */
  appeared(): void {
    this.since = this.now();
  }

  /** Whether a press that begins now is to be ignored. */
  get closed(): boolean {
    return this.askId !== null && this.now() - this.since < ASK_GUARD_MS;
  }

  /** For DOM buttons: the pointer went down on one. */
  down(): void {
    this.refused = this.closed;
  }

  /** For DOM buttons: whether this click counts. A key makes a click without `down()`. */
  click(): boolean {
    const refused = this.refused;
    this.refused = false;
    return !refused && !this.closed;
  }
}
