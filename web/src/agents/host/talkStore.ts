/** The conversations between personas that are kept in the browser: all of their lines, the latest few conversations. */
import type { MinimalStorage, StoredTalk } from '../../minimalBridge/contracts.ts';

export const MAX_TALKS = 30;
/** Of one conversation, the last lines. */
export const MAX_TALK_LINES = 200;

export interface TalkStore {
  newId(): string;
  get(id: string): StoredTalk | undefined;
  put(talk: StoredTalk): void;
  /** The latest first. */
  list(): StoredTalk[];
}

export async function openTalkStore(storage: MinimalStorage, onError: (error: unknown) => void): Promise<TalkStore> {
  const all = new Map<string, StoredTalk>();
  for (const talk of await storage.list('talks')) all.set(talk.id, talk);
  let writing = Promise.resolve();
  const write = (run: () => Promise<void>): void => void (writing = writing.then(run).catch(onError));
  const list = (): StoredTalk[] => [...all.values()].sort((a, b) => b.started_ms - a.started_ms);
  return {
    newId: () => `talk-${crypto.randomUUID().slice(0, 8)}`,
    get: (id) => all.get(id),
    put(talk) {
      const kept = { ...talk, lines: talk.lines.slice(-MAX_TALK_LINES) };
      all.set(kept.id, kept);
      write(() => storage.put('talks', kept.id, kept));
      for (const gone of list().slice(MAX_TALKS)) {
        all.delete(gone.id);
        write(() => storage.delete('talks', gone.id));
      }
    },
    list,
  };
}
