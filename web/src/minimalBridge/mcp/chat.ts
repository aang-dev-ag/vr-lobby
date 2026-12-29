/**
 * The conversation between the player and their agents, which the legacy bridge kept in memory: here
 * it is in IndexedDB (the `chat` store), so it is still there after a reload. There is one for each
 * provider of the hosted agent (`bucket`), each of at most `MAX_CHAT_MESSAGES` lines.
 */
import { MAX_CHAT_MESSAGES, readChatMessage, type ChatMessage } from '../../world/agentChat.ts';
import type { MinimalStorage } from '../contracts.ts';

export type NewChatLine = Omit<ChatMessage, 'id' | 'at_ms'>;

/** As it is kept: the store holds more than the line itself. */
type Kept = ChatMessage & { bucket?: string };

export interface ChatStore {
  /** Of the bucket in front, oldest first. */
  history(): readonly ChatMessage[];
  /** Gives the id of the line. Without `convo` it is of the conversation in front. */
  add(line: NewChatLine): number;
  /** Changes a line that is still kept. */
  amend(id: number, change: (message: ChatMessage) => ChatMessage): void;
  /** Goes over to another provider's conversation. */
  switchBucket(bucket: string): void;
  /** The hosted agent's conversation in front; `''` when there is none. */
  setFront(key: string): void;
  /** Settles when all that was changed is written. */
  flush(): Promise<void>;
}

export interface ChatStoreOptions {
  storage: MinimalStorage;
  now?: () => number;
  /** A line of the bucket in front was added or changed. */
  onMessage?: (message: ChatMessage) => void;
  /** Another bucket came to the front. */
  onHistory?: (history: readonly ChatMessage[]) => void;
  /** A line could not be written; it stays in memory. */
  onError?: (error: unknown) => void;
}

const keyOf = (id: number): string => String(id).padStart(12, '0');

export async function openChatStore(options: ChatStoreOptions): Promise<ChatStore> {
  const { storage, now = Date.now } = options;
  const buckets = new Map<string, ChatMessage[]>();
  let bucket = '';
  let front = '';
  let serial = 0;
  let writing: Promise<void> = Promise.resolve();

  const write = (run: () => Promise<void>): void => {
    writing = writing.then(run).catch((error: unknown) => options.onError?.(error));
  };
  const linesOf = (name: string): ChatMessage[] => {
    let lines = buckets.get(name);
    if (!lines) buckets.set(name, (lines = []));
    return lines;
  };
  const put = (name: string, message: ChatMessage): void => {
    const kept: Kept = name ? { ...message, bucket: name } : { ...message };
    write(() => storage.put('chat', keyOf(message.id), kept));
  };
  const trim = (lines: ChatMessage[]): void => {
    for (const gone of lines.splice(0, Math.max(0, lines.length - MAX_CHAT_MESSAGES))) {
      write(() => storage.delete('chat', keyOf(gone.id)));
    }
  };

  for (const stored of (await storage.list('chat')) as Kept[]) {
    const message = readChatMessage(stored);
    if (!message) continue;
    serial = Math.max(serial, message.id);
    linesOf(typeof stored.bucket === 'string' ? stored.bucket : '').push(message);
  }
  for (const lines of buckets.values()) {
    lines.sort((a, b) => a.id - b.id);
    trim(lines);
  }

  return {
    history: () => [...linesOf(bucket)],
    add(line) {
      const convo = line.convo ?? (front || undefined);
      const message: ChatMessage = { ...line, ...(convo !== undefined ? { convo } : {}), id: ++serial, at_ms: now() };
      const lines = linesOf(bucket);
      lines.push(message);
      put(bucket, message);
      trim(lines);
      options.onMessage?.(message);
      return message.id;
    },
    amend(id, change) {
      for (const [name, lines] of buckets) {
        const at = lines.findIndex((m) => m.id === id);
        if (at < 0) continue;
        const message = change(lines[at]);
        lines[at] = message;
        put(name, message);
        if (name === bucket) options.onMessage?.(message);
        return;
      }
    },
    switchBucket(name) {
      bucket = name;
      options.onHistory?.([...linesOf(bucket)]);
    },
    setFront(key) {
      front = key;
    },
    flush: () => writing,
  };
}
