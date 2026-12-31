/**
 * The conversation between the player and their agents, which the legacy bridge kept in memory: here
 * it is in IndexedDB (the `chat` store), so it is still there after a reload. There is one for each
 * provider of the hosted agent (`bucket`), for what is of no conversation, and one for each conversation
 * of its own (`keep`), each of at most `MAX_CHAT_MESSAGES` lines. All of them together hold at most
 * `MAX_STORED_LINES`: the oldest go first.
 */
import { MAX_CHAT_MESSAGES, ofAnotherAgent, readChatMessage, type AgentRef, type ChatMessage } from '../../world/agentChat.ts';
import type { MinimalStorage } from '../contracts.ts';

export type NewChatLine = Omit<ChatMessage, 'id' | 'at_ms'>;

/** As it is kept: the store holds more than the line itself. */
type Kept = ChatMessage & { bucket?: string };

export interface ChatStore {
  /** Of the bucket in front and of the kept conversations, oldest first. */
  history(): readonly ChatMessage[];
  /**
   * Gives the id of the line. Without `convo` it is of the conversation in front, unless another agent than the
   * hosted one said it or was told it.
   */
  add(line: NewChatLine): number;
  /** The highest number of an agent that is not the hosted one (`a3`) any stored line names, or 0. */
  readonly highestGuest: number;
  /** Changes a line that is still kept. */
  amend(id: number, change: (message: ChatMessage) => ChatMessage): void;
  /** Goes over to another provider's conversation. */
  switchBucket(bucket: string): void;
  /** The hosted agent's conversation in front; `''` when there is none. */
  setFront(key: string): void;
  /** The conversations that are open: their lines are their own, not a provider's. */
  keep(convos: readonly string[]): void;
  /** Whether there is a line of this conversation. */
  has(convo: string): boolean;
  /**
   * For a successor: the last lines of `from`, told again as `to`'s own, above a line that says where they
   * end. Gives the lines carried.
   */
  carry(from: string, to: string, agent: AgentRef): ChatMessage[];
  /** Deletes the lines of a conversation, or without one all lines there are. */
  forget(convo?: string): void;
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

export const MAX_STORED_LINES = 5 * MAX_CHAT_MESSAGES;
/** Of an instance that is refreshed with its history. */
export const CARRIED_LINES = 100;
export const CARRIED_END = 'Refreshed: what stands above was said with the earlier version.';
const keyOf = (id: number): string => String(id).padStart(12, '0');
/** The bucket of a conversation that has its own. No provider's id has a colon. */
const own = (convo: string): string => `instance:${convo}`;

export async function openChatStore(options: ChatStoreOptions): Promise<ChatStore> {
  const { storage, now = Date.now } = options;
  const buckets = new Map<string, ChatMessage[]>();
  let bucket = '';
  let front = '';
  let kept: readonly string[] = [];
  let serial = 0;
  let highestGuest = 0;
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

  const everything = (await storage.list('chat')) as Kept[];
  // In the order of their ids, which is the order of their keys.
  for (const gone of everything.splice(0, Math.max(0, everything.length - MAX_STORED_LINES))) write(() => storage.delete('chat', keyOf(gone.id)));
  for (const stored of everything) {
    const message = readChatMessage(stored);
    if (!message) continue;
    serial = Math.max(serial, message.id);
    for (const named of [message.agent, message.taken_by]) highestGuest = Math.max(highestGuest, Number(/^a(\d+)$/.exec(named?.id ?? '')?.[1] ?? 0));
    linesOf(typeof stored.bucket === 'string' ? stored.bucket : '').push(message);
  }
  for (const lines of buckets.values()) {
    lines.sort((a, b) => a.id - b.id);
    trim(lines);
  }

  const history = (): ChatMessage[] => [bucket, ...kept.map(own)].flatMap(linesOf).sort((a, b) => a.id - b.id);
  const shown = (name: string): boolean => name === bucket || kept.some((convo) => own(convo) === name);

  return {
    history,
    highestGuest,
    add(line) {
      const convo = line.convo ?? (ofAnotherAgent(line) ? undefined : front || undefined);
      const message: ChatMessage = { ...line, ...(convo !== undefined ? { convo } : {}), id: ++serial, at_ms: now() };
      // A line that was one of the conversation's before it was opened again stays where it is.
      const name = convo !== undefined && (kept.includes(convo) || buckets.has(own(convo))) ? own(convo) : bucket;
      const lines = linesOf(name);
      lines.push(message);
      put(name, message);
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
        if (shown(name)) options.onMessage?.(message);
        return;
      }
    },
    switchBucket(name) {
      bucket = name;
      options.onHistory?.(history());
    },
    setFront(key) {
      front = key;
    },
    keep(convos) {
      if (convos.join() === kept.join()) return;
      kept = [...convos];
      options.onHistory?.(history());
    },
    has: (convo) => [...buckets.values()].some((lines) => lines.some((m) => m.convo === convo)),
    carry(from, to, agent) {
      const lines = [...buckets.values()].flat().filter((m) => m.convo === from).sort((a, b) => a.id - b.id).slice(-CARRIED_LINES);
      if (lines.length === 0) return [];
      const name = own(to);
      const target = linesOf(name);
      const tell = (from: ChatMessage['from'], text: string): void => {
        const message: ChatMessage = { from, text, convo: to, past: true, ...(from === 'agent' ? { agent } : {}), id: ++serial, at_ms: now() };
        target.push(message);
        put(name, message);
      };
      for (const line of lines) tell(line.from, line.text);
      tell('agent', CARRIED_END);
      trim(target);
      if (shown(name)) options.onHistory?.(history());
      return lines;
    },
    forget(convo) {
      for (const [name, lines] of buckets) {
        const stay = convo === undefined ? [] : lines.filter((m) => m.convo !== convo);
        if (stay.length === lines.length) continue;
        for (const gone of lines.filter((m) => !stay.includes(m))) write(() => storage.delete('chat', keyOf(gone.id)));
        buckets.set(name, stay);
      }
      if (convo !== undefined) buckets.delete(own(convo));
      options.onHistory?.(history());
    },
    flush: () => writing,
  };
}
