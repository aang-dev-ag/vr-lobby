/**
 * When the friend joined and left, kept in the browser so that it can still be read after a reload.
 * A connection that drops and heals by itself is not counted as leaving.
 */

/** `closed` is this page ending the connection; the other two are the friend's doing. */
export type FriendEventKind = 'joined' | 'left' | 'closed';

export interface FriendEvent {
  /** Milliseconds since 1970. */
  at: number;
  kind: FriendEventKind;
  name: string;
}

export interface LogStorage {
  read: () => string;
  write: (value: string) => void;
}

export const FRIEND_LOG_LIMIT = 50;

const KINDS: readonly string[] = ['joined', 'left', 'closed'] satisfies FriendEventKind[];

function parse(stored: string): FriendEvent[] {
  try {
    const value: unknown = JSON.parse(stored);
    if (!Array.isArray(value)) return [];
    return value.filter((e): e is FriendEvent => {
      const event = e as Partial<FriendEvent> | null;
      return typeof event?.at === 'number' && typeof event.name === 'string' && KINDS.includes(event.kind ?? '');
    });
  } catch {
    return [];
  }
}

export class FriendLog {
  private entries: FriendEvent[];
  private present: string | null;
  /** When the connection went quiet, while it may still come back. */
  private droppedAt: number | null = null;

  /** `connected` when this build takes over a live connection from the one before it. */
  constructor(
    private readonly storage: LogStorage,
    connected = false,
    private readonly now: () => number = Date.now,
  ) {
    this.entries = parse(storage.read());
    const last = this.entries.at(-1);
    this.present = connected && last?.kind === 'joined' ? last.name : null;
  }

  /** Oldest first. */
  get events(): readonly FriendEvent[] {
    return this.entries;
  }

  connected(name: string): void {
    this.droppedAt = null;
    if (this.present !== null) return;
    this.present = name;
    this.add('joined', name, this.now());
  }

  /** The connection stopped answering; `left` or `connected` says how that ended. */
  dropped(): void {
    if (this.present !== null) this.droppedAt ??= this.now();
  }

  /** The friend is gone, as of when the connection went quiet if it did. */
  left(): void {
    this.end('left', this.droppedAt ?? this.now());
  }

  closed(): void {
    // A friend who had already gone quiet left; this page only gave up on them.
    if (this.droppedAt !== null) this.left();
    else this.end('closed', this.now());
  }

  private end(kind: FriendEventKind, at: number): void {
    const name = this.present;
    this.present = null;
    this.droppedAt = null;
    if (name !== null) this.add(kind, name, at);
  }

  private add(kind: FriendEventKind, name: string, at: number): void {
    this.entries = [...this.entries, { at, kind, name }].slice(-FRIEND_LOG_LIMIT);
    this.storage.write(JSON.stringify(this.entries));
  }
}
