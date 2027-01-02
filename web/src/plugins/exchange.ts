/** The line between the two pages' plugins: which run on both, what they say to each other, and files one page lacks. */
import { createJoiner, pieces, type Chunk } from '../protocol/chunks.ts';
import { sendPaced, type Line } from '../persona/paced.ts';
import { readPluginMessage, type PluginMessage } from './messages.ts';

export const MAX_SAY_CHARS = 16_000;
/** With so much waiting to leave, what a plugin says would hold up what the two players do. */
const MAX_WAITING_BYTES = 64 * 1024;
const PIECE_CHARS = 8 * 1024;
const ASK_MS = 60_000;

export interface PluginChunk extends Chunk {
  type: 'plugin';
}

export interface ExchangePage {
  send(chunk: PluginChunk): void;
  line: Line;
  /** The file with this hash, if this page has it. */
  file(hash: string): Promise<string | null>;
  askMs?: number;
}

interface Copy {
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
  /** Those that run on the friend's page. */
  const theirs = new Set<string>();
  const asked = new Map<string, Set<(text: string | null) => void>>();

  const chunks = (message: PluginMessage, size?: number): PluginChunk[] => {
    const id = ++serial;
    const all = pieces(JSON.stringify(message), size);
    return all.map((data, part) => ({ type: 'plugin', id, part, parts: all.length, data }));
  };
  const send = (message: PluginMessage): void => chunks(message).forEach((chunk) => page.send(chunk));

  const tell = (plugin: string, isHere: boolean): void => {
    for (const fn of copies.get(plugin)?.peer ?? []) tryPlugin(plugin, 'onPeer', () => fn(isHere));
  };

  const answer = (hash: string, text: string | null): void => {
    const waiting = asked.get(hash);
    asked.delete(hash);
    for (const resolve of waiting ?? []) resolve(text);
  };

  /** A whole file, without getting in the way of the voices. */
  const sendFile = async (hash: string): Promise<void> => {
    const text = await page.file(hash);
    if (text === null) return send({ t: 'code', hash });
    const all = chunks({ t: 'code', hash, text }, PIECE_CHARS);
    await sendPaced(all.length, (piece) => (page.send(all[piece]!), all[piece]!.data.length), page.line);
  };

  const handle = (message: PluginMessage): void => {
    switch (message.t) {
      case 'here':
        theirs.add(message.plugin);
        if (message.ask && copies.has(message.plugin)) send({ t: 'here', plugin: message.plugin });
        return tell(message.plugin, true);
      case 'gone':
        if (theirs.delete(message.plugin)) tell(message.plugin, false);
        return;
      case 'say':
        for (const fn of copies.get(message.plugin)?.hear ?? []) tryPlugin(message.plugin, 'onMessage', () => fn(message.data));
        return;
      case 'want':
        sendFile(message.hash).catch((err: unknown) => console.warn('[plugins] the friend could not be given a file:', err));
        return;
      case 'code':
        answer(message.hash, message.text ?? null);
    }
  };

  return {
    receive(chunk: Chunk): void {
      const message = readPluginMessage(joiner.take(chunk));
      if (message) handle(message);
    },
    /** The friend's page is there: which of its plugins run is asked anew. */
    peerArrived(): void {
      for (const plugin of copies.keys()) send({ t: 'here', plugin, ask: true });
    },
    peerLeft(): void {
      joiner.clear();
      const gone = [...theirs];
      theirs.clear();
      for (const plugin of gone) tell(plugin, false);
      for (const hash of [...asked.keys()]) answer(hash, null);
    },
    /** A file from the friend's page; null when they have it not or do not answer. */
    ask(hash: string): Promise<string | null> {
      if (page.line.queued() === null) return Promise.resolve(null);
      return new Promise((resolve) => {
        const waiting = asked.get(hash);
        if (waiting) return void waiting.add(resolve);
        asked.set(hash, new Set([resolve]));
        setTimeout(() => answer(hash, null), page.askMs ?? ASK_MS);
        send({ t: 'want', hash });
      });
    },
    /** A plugin is about to start here. */
    open(plugin: string) {
      const copy: Copy = { hear: new Set(), peer: new Set() };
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
        started: (): void => send({ t: 'here', plugin, ask: true }),
        close(): void {
          copies.delete(plugin);
          send({ t: 'gone', plugin });
        },
      };
    },
  };
}

export type Exchange = ReturnType<typeof createExchange>;
