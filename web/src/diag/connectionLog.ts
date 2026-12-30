/**
 * What happened to the connection with the friend, in the order it happened, for the player and for
 * whoever looks into a session that went wrong afterwards. Kept in the browser's storage, so that it is
 * still there after a reload, and short.
 *
 * It holds no names, addresses, links or keys: an entry is one of the page's own sentences, and whoever
 * dialled is a number that counts up.
 */

export interface ConnectionEvent {
  /** Milliseconds since 1970. */
  at: number;
  what: string;
}

/** The newest so many are kept. */
export const CONNECTION_LOG_MAX = 200;
/** An entry is cut to this. */
export const CONNECTION_EVENT_MAX_CHARS = 160;

export interface ConnectionLogStorage {
  read: () => string | null;
  write: (value: string) => void;
}

function parse(raw: string | null): ConnectionEvent[] {
  if (!raw) return [];
  try {
    const list: unknown = JSON.parse(raw);
    if (!Array.isArray(list)) return [];
    return list
      .filter((e): e is ConnectionEvent => typeof (e as ConnectionEvent | null)?.at === 'number' && typeof (e as ConnectionEvent).what === 'string')
      .map((e) => ({ at: e.at, what: e.what.slice(0, CONNECTION_EVENT_MAX_CHARS) }))
      .slice(-CONNECTION_LOG_MAX);
  } catch {
    return [];
  }
}

const clock = (at: number): string => {
  const d = new Date(at);
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
};

/** "3 s", "4 min", for how long ago something was. */
export function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 120 ? `${s} s` : s < 7200 ? `${Math.round(s / 60)} min` : `${Math.round(s / 3600)} h`;
}

export class ConnectionLog {
  private entries: ConnectionEvent[];

  constructor(
    private readonly storage: ConnectionLogStorage,
    private readonly now: () => number = Date.now,
  ) {
    this.entries = parse(storage.read());
  }

  /** Oldest first. */
  get events(): readonly ConnectionEvent[] {
    return this.entries;
  }

  add(what: string): void {
    this.entries.push({ at: this.now(), what: what.slice(0, CONNECTION_EVENT_MAX_CHARS) });
    if (this.entries.length > CONNECTION_LOG_MAX) this.entries = this.entries.slice(-CONNECTION_LOG_MAX);
    try {
      this.storage.write(JSON.stringify(this.entries));
    } catch {
      // Storage that is full or forbidden costs the log its life across a reload, nothing else.
    }
  }

  /** The newest `count`, newest first, as "12 s ago: what". */
  recent(count: number): string[] {
    const now = this.now();
    return this.entries.slice(-count).reverse().map((e) => `${ago(now - e.at)} ago: ${e.what}`);
  }

  /** All of it as text, newest first, under `head`. */
  text(head: readonly string[] = []): string {
    return [...head, ...(head.length ? [''] : []), ...[...this.entries].reverse().map((e) => `${clock(e.at)}  ${e.what}`)].join('\n');
  }
}
