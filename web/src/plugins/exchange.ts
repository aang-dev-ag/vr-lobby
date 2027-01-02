/** The line between the two pages' plugins: which run on both, and what they say to each other. */
import { createJoiner, pieces, type Chunk } from '../protocol/chunks.ts';
import type { Line } from '../persona/paced.ts';
import { readPluginMessage, type PluginMessage } from './messages.ts';

export const MAX_SAY_CHARS = 16_000;
/** With so much waiting to leave, what a plugin says would hold up what the two players do. */
const MAX_WAITING_BYTES = 64 * 1024;

export interface PluginChunk extends Chunk {
  type: 'plugin';
}

export interface ExchangePage {
  send(chunk: PluginChunk): void;
  line: Line;
}

interface Copy {
  hash: string;
  hear: Set<(data: unknown) => void>;
  peer: Set<(here: boolean) => void>;
}

/** A plugin's own fault is the plugin's: it must not stop what called it. */
export function tryPlugin(id: string, what: string, run: () => void): boolean {
  try {
    run();
    return true;
  } catch (err) {
    console.error(`[plugin:${id}] ${what}:`, err);
    return false;
  }
}

export function createExchange(page: ExchangePage) {
  const joiner = createJoiner();
  let serial = 0;
  /** Those that run here. */
  const copies = new Map<string, Copy>();
  /** Those that run on the friend's page, with the hash of their files; empty where that page does not say. */
  const theirs = new Map<string, string>();

  const send = (message: PluginMessage): void => {
    const id = ++serial;
    const all = pieces(JSON.stringify(message));
    all.forEach((data, part) => page.send({ type: 'plugin', id, part, parts: all.length, data }));
  };
  const sendHere = (plugin: string, ask?: true): void => send({ t: 'here', plugin, hash: copies.get(plugin)!.hash, ...(ask ? { ask } : {}) });

  const tell = (plugin: string, isHere: boolean): void => {
    for (const fn of copies.get(plugin)?.peer ?? []) tryPlugin(plugin, 'onPeer', () => fn(isHere));
  };

  const handle = (message: PluginMessage): void => {
    switch (message.t) {
      case 'here':
        theirs.set(message.plugin, message.hash ?? '');
        if (message.ask && copies.has(message.plugin)) sendHere(message.plugin);
        return tell(message.plugin, true);
      case 'gone':
        if (theirs.delete(message.plugin)) tell(message.plugin, false);
        return;
      case 'say':
        for (const fn of copies.get(message.plugin)?.hear ?? []) tryPlugin(message.plugin, 'onMessage', () => fn(message.data));
    }
  };

  return {
    receive(chunk: Chunk): void {
      const message = readPluginMessage(joiner.take(chunk));
      if (message) handle(message);
    },
    /** The friend's page is there: which of its plugins run is asked anew. */
    peerArrived(): void {
      for (const plugin of copies.keys()) sendHere(plugin, true);
    },
    peerLeft(): void {
      joiner.clear();
      const gone = [...theirs.keys()];
      theirs.clear();
      for (const plugin of gone) tell(plugin, false);
    },
    /** Of this plugin's files on the friend's page; null when it does not run there, empty when that page does not say. */
    theirHash: (plugin: string): string | null => theirs.get(plugin) ?? null,
    /** A plugin is about to start here. */
    open(plugin: string, hash: string) {
      const copy: Copy = { hash, hear: new Set(), peer: new Set() };
      const listen = <T>(to: Set<T>, fn: T): (() => void) => {
        to.add(fn);
        return () => void to.delete(fn);
      };
      copies.set(plugin, copy);
      return {
        say(data: unknown): boolean {
          const text = JSON.stringify(data) as string | undefined;
          const waiting = page.line.queued();
          if (text === undefined || text.length > MAX_SAY_CHARS || waiting === null || waiting > MAX_WAITING_BYTES) return false;
          send({ t: 'say', plugin, data });
          return true;
        },
        onMessage: (fn: (data: unknown) => void) => listen(copy.hear, fn),
        onPeer(fn: (here: boolean) => void): () => void {
          if (theirs.has(plugin)) tryPlugin(plugin, 'onPeer', () => fn(true));
          return listen(copy.peer, fn);
        },
        /** It has started, and hears what is said to it. */
        started: (): void => sendHere(plugin, true),
        close(): void {
          copies.delete(plugin);
          send({ t: 'gone', plugin });
        },
      };
    },
  };
}

export type Exchange = ReturnType<typeof createExchange>;
