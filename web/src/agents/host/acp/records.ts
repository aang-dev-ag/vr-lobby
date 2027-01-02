/**
 * What the page keeps of each conversation (the `sessions` store): enough to list it, to open it again,
 * and, while its process lives, to go on with it after the page was loaded again. Each is an instance
 * (docs/AGENT-LAYERS.md): of the persona it names, or else of the plain persona of its agent.
 */
import type { Persona } from '../../../persona/messages.ts';
import type { MinimalStorage, StoredSession } from '../../../minimalBridge/contracts.ts';
import type { LiveState } from './session.ts';
import type { PlayerSide } from '../../../ui/guest.ts';

/** A request that waits for a busy agent. */
export interface Waiting {
  text: string;
  context: string;
  /** Who of the two it is from, for when its turn comes (`Slot.player`). */
  player?: PlayerSide;
  /** A player's own words, in which case `context` is made when its turn comes. */
  said?: {
    by?: PlayerSide;
    notes: string[];
    /** The turn that was stopped for them, by what was asked in it. */
    stopped?: string;
    /** They were said during a turn that went on, as the agent was waiting for an OK. */
    meanwhile?: true;
  };
}

export interface AcpRecord extends StoredSession {
  /** Something was asked in it: only then is it listed. */
  prompted?: boolean;
  paused?: boolean;
  interrupted?: boolean;
  front?: boolean;
  /** Who the last turn was from (`Slot.player`). */
  player?: PlayerSide;
  /** Its own for good: its lines, panel, pictures and place are filed under it. */
  key?: string;
  /** It stands in the room, or did when the page was left: then it stands there again. */
  standing?: boolean;
  /** The persona it is an instance of, and as which version; without one, the plain persona of `source`. */
  persona?: { id: string; version: string; recipe?: Persona };
  /** Its number among its persona's instances: "Scout 2". */
  nth?: number;
  /** The name the player gave it. */
  label?: string;
  /** What its body's place is filed under, where that is not its own key: a successor takes its predecessor's. */
  place?: string;
  waiting?: Waiting[];
  live?: LiveState;
  /** Deleted by the player. Only this mark is left, so the agent's own list does not bring it back. */
  forgotten?: true;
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

  /** Every record that was not deleted. */
  kept(): AcpRecord[] {
    return this.newestFirst(() => true);
  }

  forget(id: string): void {
    const source = this.all.get(id)?.source;
    if (source !== undefined) this.put({ id, source, archived: true, updated_ms: Date.now(), forgotten: true }, true);
  }

  /** The conversations of one agent's plain persona, the last changed first. */
  of(source: string): AcpRecord[] {
    return this.plain().filter((r) => r.source === source);
  }

  /** The conversations of the plain persona of every agent. */
  plain(): AcpRecord[] {
    return this.newestFirst((r) => !r.persona);
  }

  /** The instances of every persona that was set up. */
  personas(): AcpRecord[] {
    return this.newestFirst((r) => r.persona !== undefined);
  }

  /** The instances of a persona that was set up, the last changed first. */
  ofPersona(id: string): AcpRecord[] {
    return this.newestFirst((r) => r.persona?.id === id);
  }

  /**
   * The highest number of a conversation's key. Pages before this one numbered from 1 each time: of
   * records with the same key, only the last changed keeps it.
   */
  claimKeys(): number {
    const claimed = new Set<string>();
    let highest = 0;
    for (const record of this.newestFirst((r) => r.key !== undefined)) {
      const { key = '', ...rest } = record;
      highest = Math.max(highest, Number(key.slice(1)) || 0);
      if (claimed.has(key)) this.put(rest);
      else claimed.add(key);
    }
    return highest;
  }

  private newestFirst(which: (record: AcpRecord) => boolean): AcpRecord[] {
    return [...this.all.values()].filter((r) => !r.forgotten && which(r)).sort((a, b) => b.updated_ms - a.updated_ms);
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

  /**
   * The write is asked of the storage at once, not after those before it: a page that is being reloaded has no time
   * for one after the other, and the database keeps the order they were asked in.
   */
  private queue(write: () => Promise<void>): void {
    // A full or closed database loses the memory of a conversation, not the conversation.
    const written = new Promise<void>((done) => done(write())).catch((e: unknown) => console.warn('a conversation could not be saved', e));
    this.chain = Promise.all([this.chain, written]).then(() => undefined);
  }
}
