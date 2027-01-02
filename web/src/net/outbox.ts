/**
 * What waits to go out on a reliable channel. The browser holds only so much of it (16 MB in Chromium) and refuses the
 * rest, which would be lost: a full room is more than that at worst. So what does not fit waits here, in order.
 */

/** No more than this is left to the browser at a time. */
export const OUTBOX_HIGH_WATER_BYTES = 4 * 1024 * 1024;

export class Outbox {
  private waiting: string[] = [];
  private chars = 0;

  constructor(private readonly channel: () => RTCDataChannel | null) {}

  send(text: string): void {
    const dc = this.channel();
    if (!dc || dc.readyState !== 'open') return;
    if (this.waiting.length > 0 || dc.bufferedAmount > OUTBOX_HIGH_WATER_BYTES) {
      this.waiting.push(text);
      this.chars += text.length;
      return;
    }
    this.hand(dc, text);
  }

  /** The browser has sent most of what it had. */
  drained(): void {
    const dc = this.channel();
    if (!dc || dc.readyState !== 'open') return;
    let next = 0;
    while (next < this.waiting.length && dc.bufferedAmount <= OUTBOX_HIGH_WATER_BYTES) {
      const text = this.waiting[next++]!;
      this.chars -= text.length;
      this.hand(dc, text);
    }
    this.waiting.splice(0, next);
  }

  /** Bytes that are still to leave, here and in the browser. */
  get queued(): number {
    return this.chars + (this.channel()?.bufferedAmount ?? 0);
  }

  /** Takes out what waits here, for the build that goes on with the channel, or to forget it. */
  take(): string[] {
    const { waiting } = this;
    this.waiting = [];
    this.chars = 0;
    return waiting;
  }

  /** Goes on with what the build before left. */
  adopt(texts: readonly string[] | undefined): void {
    for (const text of texts ?? []) {
      this.waiting.push(text);
      this.chars += text.length;
    }
    this.drained();
  }

  private hand(dc: RTCDataChannel, text: string): void {
    try {
      dc.send(text);
    } catch {
      // ignore send failure during teardown
    }
  }
}
