/**
 * What the page keeps of each conversation (the `sessions` store): enough to list it, to open it again,
 * and, while its process lives, to go on with it after the page was loaded again.
 */
import type { MinimalStorage, StoredSession } from '../contracts.ts';
import type { LiveState } from './session.ts';

/** A request that waits for a busy agent. */
export interface Waiting {
  text: string;
  context: string;
}

export interface AcpRecord extends StoredSession {
  /** Something was asked in it: only then is it listed. */
  prompted?: boolean;
  paused?: boolean;
  interrupted?: boolean;
  front?: boolean;
  /** The key it was open under, so that the lines of its conversation stay its own. */
  key?: string;
  waiting?: Waiting[];
  live?: LiveState;
}

/** So long after a change the record is written: a running answer changes it with every piece. */
const WRITE_AFTER_MS = 200;
const MAX_KEPT = 500;

export class Records {
  private readonly all = new Map<string, AcpRecord>();
  private readonly dirty = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** One write after the other, in the order asked for. */
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly storage: MinimalStorage) {}

  async load(): Promise<void> {
    for (const record of (await this.storage.list('sessions')) as AcpRecord[]) this.all.set(record.id, record);
    const old = [...this.all.values()].sort((a, b) => b.updated_ms - a.updated_ms).slice(MAX_KEPT);
    for (const record of old) this.delete(record.id);
  }

  get(id: string): AcpRecord | undefined {
    return this.all.get(id);
  }

  /** Those of one agent, the last changed first. */
  of(source: string): AcpRecord[] {
    return [...this.all.values()].filter((r) => r.source === source).sort((a, b) => b.updated_ms - a.updated_ms);
  }

  /** `now`: written at once, for what must not be done twice after a reload. */
  put(record: AcpRecord, now = false): void {
    this.all.set(record.id, record);
    this.dirty.add(record.id);
    if (now) this.flush();
    else this.timer ??= setTimeout(() => this.flush(), WRITE_AFTER_MS);
  }

  delete(id: string): void {
    this.all.delete(id);
    this.dirty.delete(id);
    this.queue(() => this.storage.delete('sessions', id));
  }

  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const id of this.dirty) {
      const record = this.all.get(id);
      if (!record) continue;
      const copy = { ...record };
      this.queue(() => this.storage.put('sessions', id, copy));
    }
    this.dirty.clear();
  }

  /** Resolves when everything asked for so far is written. */
  settled(): Promise<void> {
    return this.chain;
  }

  private queue(write: () => Promise<void>): void {
    // A full or closed database loses the memory of a conversation, not the conversation.
    this.chain = this.chain.then(write).catch((e: unknown) => console.warn('a conversation could not be saved', e));
  }
}
