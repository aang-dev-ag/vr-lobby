/**
 * Files one player offers the other (protocol/files.md). An offer is kept until the friend has answered it, also while
 * they are away; what they accept is fetched by their page (receiver.ts) and handed to whoever the kind of offer is
 * for. Knows nothing of windows, nor of what the files are.
 */
import type { FileStore } from '../files/store.ts';
import { utf8Length } from '../world/messages.ts';
import type { Collection } from '../store/store.ts';
import { isOpen, prune, sizeOf, type Share } from './kept.ts';
import { FILES_VERSION, MAX_FILES, MAX_FILE_BYTES, MAX_OPEN_OFFERS, readFileMessage, type FileMessage, type OfferMessage, type SharedFile } from './messages.ts';
import type { Parts } from './parts.ts';
import { createReceiver } from './receiver.ts';
import { createSender } from './sender.ts';

/** The owner of the files of open offers in the store. */
const OWNER = 'share';
/** Browsers pass on at least 256 KiB in one message. */
const MAX_MESSAGE_BYTES = 200_000;
/** Progress is told at most this often. */
const TELL_MS = 250;

export interface Offer {
  kind: string;
  key: string;
  name: string;
  about?: string;
  files: readonly SharedFile[];
}

/** An offer of either player as it stands. */
export interface ShareView extends Required<Offer> {
  id: string;
  direction: 'out' | 'in';
  state: 'offered' | 'downloading' | 'declined' | 'done' | 'failed';
  problem: string;
  /** Bytes. */
  received: number;
  total: number;
}

export interface Receiver {
  /** What the player is asked, in full. */
  question(offer: ShareView): string;
  /**
   * The player said yes and every file is in the store, checked. What is to stay must be kept there (`keep`) before
   * this resolves. Called again after a reload when it had not resolved.
   */
  received(offer: ShareView): void | Promise<void>;
}

/** The part of a data channel that is used here. */
export type Channel = Pick<RTCDataChannel, 'readyState' | 'send' | 'binaryType' | 'onmessage'>;

export interface FileShareDeps {
  friendName: () => string;
  /** The channel `files` of the connection as it is now; null when there is none, or the friend's page has no such thing. */
  channel: () => Channel | null;
  /** A line for the player, wherever they are. */
  say: (text: string) => void;
  /** The player is to answer an offer: shows it to them. */
  asks: () => void;
  store: FileStore;
  parts: Parts;
  kept: Collection<Share>;
  /** Free room in this browser, in bytes. */
  room?: () => Promise<number>;
  newId?: () => string;
}

const words = (err: unknown): string => (err instanceof Error ? err.message : String(err));
/** What a path of a shared file may look like: below the folder that is shared, on any system. */
export const isPath = (path: string): boolean => path !== '' && !/[\\:\0]/.test(path) && path.split('/').every((part) => part !== '' && part !== '.' && part !== '..');

export async function browserRoom(): Promise<number> {
  const { quota = Infinity, usage = 0 } = (await navigator.storage?.estimate?.()) ?? {};
  return quota - usage;
}

export function createFileShare(deps: FileShareDeps) {
  const { kept, store, parts, friendName, room = browserRoom, newId = () => crypto.randomUUID() } = deps;
  const receivers = new Map<string, Receiver>();
  const listeners = new Set<() => void>();
  /** Bytes of an offer that are with the receiver. */
  const progress = new Map<string, number>();
  const asked = new Set<string>();
  let line: Channel | null = null;
  /** The friend's page has heard what is open here since the channel came. */
  let met = false;
  let telling: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const tell = (): void => listeners.forEach((fn) => fn());
  const tellSoon = (): void => {
    telling ??= setTimeout(() => {
      telling = undefined;
      tell();
    }, TELL_MS);
  };

  const say = (message: FileMessage): boolean => {
    if (line?.readyState !== 'open') return false;
    try {
      line.send(JSON.stringify(message));
      return true;
    } catch {
      return false; // closing
    }
  };

  const all = (direction: Share['direction']): Array<[string, Share]> => kept.all().filter(([, share]) => share.direction === direction);
  const open = (direction: Share['direction']): Array<[string, Share]> => all(direction).filter(([, share]) => isOpen(share));
  const get = (id: string, direction: Share['direction']): Share | null => {
    const share = kept.get(id);
    return share?.direction === direction ? share : null;
  };

  const keepFiles = (): Promise<void> => {
    const shares = kept.all().filter(([, share]) => isOpen(share) || (share.direction === 'in' && share.kind === 'file' && share.state === 'done' && !share.hidden));
    return store.keep(OWNER, shares.flatMap(([, { files }]) => files.map(({ hash }) => hash)));
  };
  /** Writes down where an offer stands. */
  const put = (id: string, now: Share, trouble = ''): void => {
    const share = { ...now };
    delete share.problem;
    kept.put(id, trouble ? { ...share, problem: trouble } : share);
    if (!isOpen(share)) {
      progress.delete(id);
      prune(kept);
      void keepFiles().catch((err: unknown) => console.warn('[files] what is kept could not be written down:', err));
    }
    tell();
  };

  const view = (id: string, share: Share): ShareView => {
    const { direction, kind, key, name, about, files, state, problem = '' } = share;
    const total = sizeOf(share);
    return {
      id,
      direction,
      kind,
      key,
      name,
      about,
      files,
      state: problem ? 'failed' : state === 'accepted' ? 'downloading' : state,
      problem,
      total,
      received: state === 'done' ? total : (progress.get(id) ?? 0),
    };
  };

  const sender = createSender({
    wire: { say: (message) => void say(message), bytes: (chunk) => line!.send(chunk) },
    async file({ id, hash }) {
      const share = get(id, 'out');
      return share && isOpen(share) && share.files.some((file) => file.hash === hash) ? store.get(hash) : null;
    },
  });

  const receiver = createReceiver({
    store,
    parts,
    say: (message) => void say(message),
    met: () => met,
    progress(id, got) {
      progress.set(id, got);
      tellSoon();
    },
    finished: (id) => void takeIn(id),
    failed,
  });

  function failed(id: string, problem: string): void {
    const share = get(id, 'in');
    if (disposed || share?.state !== 'accepted') return;
    put(id, share, problem);
    say({ t: 'failed', id, problem: problem.slice(0, 300) });
    deps.say(`${share.name} could not be downloaded: ${problem}`);
  }

  async function takeIn(id: string): Promise<void> {
    const share = get(id, 'in');
    const to = share && receivers.get(share.kind);
    if (!to) return;
    try {
      await to.received(view(id, share));
    } catch (err) {
      return failed(id, words(err));
    }
    const now = get(id, 'in');
    if (disposed || now?.state !== 'accepted') return;
    put(id, { ...now, state: 'done' });
    say({ t: 'done', id });
  }

  const fetchIt = (id: string, share: Share): void => {
    if (receivers.has(share.kind)) receiver.start({ id, files: share.files });
  };

  function ask(): void {
    const fresh = open('in').filter(([id, share]) => share.state === 'offered' && receivers.has(share.kind) && !asked.has(id));
    if (fresh.length === 0) return;
    for (const [id] of fresh) asked.add(id);
    deps.asks();
  }

  const offerMessage = (id: string, { kind, key, name, about, files }: Share): OfferMessage => ({ t: 'offer', id, kind, key, name, ...(about ? { about } : {}), files });

  /** Tells the friend's page all that is open here, and asks on for what was being fetched. */
  function meet(): void {
    met = true;
    const mine = open('out');
    say({ t: 'have', ids: mine.map(([id]) => id) });
    for (const [id, share] of mine) say(offerMessage(id, share));
    receiver.opened();
  }

  function offered(offer: OfferMessage): void {
    const { id, kind, key, name, about = '', files } = offer;
    const before = get(id, 'in');
    if (before) {
      // It has not heard how this ended, or not that it was accepted.
      if (before.state === 'done') say({ t: 'done', id });
      else if (before.state === 'declined') say({ t: 'answer', id, yes: false });
      else if (before.state === 'accepted') say(before.problem ? { t: 'failed', id, problem: before.problem.slice(0, 300) } : { t: 'answer', id, yes: true });
      return;
    }
    if (!files.every(({ path }) => isPath(path)) || open('in').length >= MAX_OPEN_OFFERS) return void say({ t: 'answer', id, yes: false });
    for (const [other, share] of open('in')) if (share.kind === kind && share.key === key) takenBack(other);
    put(id, { direction: 'in', kind, key, name, about, files, state: 'offered' });
    ask();
  }

  /** The friend does not offer it any more. */
  function takenBack(id: string): void {
    const share = get(id, 'in');
    if (!share || !isOpen(share)) return;
    receiver.stop(id);
    kept.remove(id);
    progress.delete(id);
    void keepFiles().catch(() => undefined);
    tell();
  }

  function answered(id: string, yes: boolean): void {
    const share = get(id, 'out');
    if (!share || !isOpen(share)) return;
    if (!yes) {
      sender.stop(id);
      deps.say(share.state === 'offered' ? `${friendName()} does not want ${share.name}` : `${friendName()} stopped the download of ${share.name}`);
      put(id, { ...share, state: 'declined' });
    } else if (share.state === 'offered' || share.problem) put(id, { ...share, state: 'accepted' });
  }

  function heard(message: FileMessage): void {
    switch (message.t) {
      case 'hello':
        if (!message.answer) say({ t: 'hello', v: FILES_VERSION, answer: true });
        // Both greet a new channel: the answer then says nothing new.
        if (!message.answer || !met) meet();
        break;
      case 'have': {
        const ids = new Set(message.ids);
        for (const [id] of open('in')) if (!ids.has(id)) takenBack(id);
        break;
      }
      case 'offer':
        offered(message);
        break;
      case 'withdraw':
        takenBack(message.id);
        break;
      case 'answer':
        answered(message.id, message.yes);
        break;
      case 'need':
        answered(message.id, true);
        sender.need(message);
        break;
      case 'ack': {
        const id = sender.ack(message.n, message.offset);
        if (id === null) break;
        progress.set(id, message.got);
        tellSoon();
        break;
      }
      case 'none':
        receiver.none(message.n);
        break;
      case 'done': {
        const share = get(message.id, 'out');
        if (!share || !isOpen(share)) break;
        deps.say(`${friendName()} has ${share.name} now`);
        put(message.id, { ...share, state: 'done' });
        break;
      }
      case 'failed': {
        const share = get(message.id, 'out');
        if (share && isOpen(share)) put(message.id, { ...share, state: 'accepted' }, message.problem || 'it went wrong there');
        break;
      }
    }
  }

  const leave = (): void => {
    if (line) line.onmessage = null;
    line = null;
    met = false;
    sender.stop();
  };

  /** Takes the channel there is now. Called often, since a connection comes and goes without this part being told. */
  function look(): void {
    const now = deps.channel();
    if (line && (line !== now || line.readyState !== 'open')) {
      leave();
      tell();
    }
    if (!line && now?.readyState === 'open') {
      line = now;
      line.binaryType = 'arraybuffer';
      line.onmessage = ({ data }: MessageEvent<unknown>) => {
        if (data instanceof ArrayBuffer) return receiver.bytes(new Uint8Array(data));
        const message = typeof data === 'string' ? readFileMessage(data) : null;
        if (message) heard(message);
      };
      say({ t: 'hello', v: FILES_VERSION });
      tell();
    }
    receiver.look();
  }

  function takeBack(id: string): void {
    const share = get(id, 'out');
    if (!share) return;
    sender.stop(id);
    if (isOpen(share)) say({ t: 'withdraw', id });
    kept.remove(id);
    progress.delete(id);
    void keepFiles().catch(() => undefined);
    tell();
  }

  const ofKey = (kind: string, key: string): Array<[string, Share]> => all('out').filter(([, share]) => share.kind === kind && share.key === key);

  // What is left of downloads that nobody waits for.
  void parts.only(new Set(open('in').flatMap(([, { files }]) => files.map(({ hash }) => hash)))).catch(() => undefined);
  void keepFiles().catch(() => undefined);

  return {
    /** The friend's page is there and can take files. */
    get reachable(): boolean {
      return line !== null && met;
    },
    look,
    /** Offers files that are in the store. Resolves with the offer's id; throws with words for the player. */
    async offer({ kind, key, name, about = '', files }: Offer): Promise<string> {
      if (files.length === 0) throw new Error('There is no file in it.');
      if (files.length > MAX_FILES) throw new Error(`Those are ${files.length} files; ${MAX_FILES} can go at once.`);
      const large = files.find(({ size }) => size > MAX_FILE_BYTES);
      if (large) throw new Error(`${large.path} is too large: up to ${MAX_FILE_BYTES / 1024 / 1024} MB can be shared.`);
      const wrong = files.find(({ path }) => !isPath(path) || path.length > 200);
      if (wrong) throw new Error(`The name ${wrong.path.slice(0, 80)} cannot be used.`);
      const share: Share = { direction: 'out', kind, key: key.slice(0, 200), name: name.slice(0, 200), about: about.slice(0, 500), files: files.map(({ path, hash, size }) => ({ path, hash, size })), state: 'offered' };
      const id = newId();
      if (utf8Length(JSON.stringify(offerMessage(id, share))) > MAX_MESSAGE_BYTES) throw new Error('Those are too many files with names this long.');
      const before = ofKey(kind, share.key);
      if (open('out').length - before.filter(([, old]) => isOpen(old)).length >= MAX_OPEN_OFFERS) throw new Error(`${MAX_OPEN_OFFERS} things wait for an answer already.`);
      kept.put(id, share);
      for (const [old] of before) takeBack(old);
      await keepFiles();
      // Otherwise the greeting tells it.
      if (met) say(offerMessage(id, share));
      tell();
      return id;
    },
    /** Takes back what was offered under this key, if anything was. */
    withdraw(kind: string, key: string): void {
      for (const [id] of ofKey(kind, key)) takeBack(id);
    },
    takeBack,
    /** Who takes what is offered as `kind`; until there is one, the player is not asked. */
    receiver(kind: string, to: Receiver): () => void {
      receivers.set(kind, to);
      for (const [id, share] of open('in')) if (share.kind === kind && share.state === 'accepted' && !share.problem) fetchIt(id, share);
      ask();
      tell();
      return () => {
        if (receivers.get(kind) === to) receivers.delete(kind);
      };
    },
    question: (offer: ShareView): string => receivers.get(offer.kind)?.question(offer) ?? '',
    /** The player's yes, also after it failed. */
    async accept(id: string): Promise<void> {
      const share = get(id, 'in');
      if (!share || !isOpen(share)) return;
      put(id, { ...share, state: 'accepted' });
      await keepFiles();
      const free = await room().catch(() => Infinity);
      const now = get(id, 'in');
      if (now?.state !== 'accepted') return;
      // While it is put together there are two of the largest file.
      if (free < sizeOf(now) + Math.max(...now.files.map(({ size }) => size))) return failed(id, 'there is not enough room in this browser');
      say({ t: 'answer', id, yes: true });
      fetchIt(id, now);
    },
    /** The player's no, also in the middle of a download. */
    decline(id: string): void {
      const share = get(id, 'in');
      if (!share || !isOpen(share)) return;
      receiver.stop(id);
      for (const { hash } of share.files) void parts.drop(hash).catch(() => undefined);
      put(id, { ...share, state: 'declined', hidden: true });
      say({ t: 'answer', id, yes: false });
    },
    /** Takes what has arrived off the list, and with it the copy in this browser. */
    forget(id: string): void {
      const share = get(id, 'in');
      if (share && !isOpen(share)) put(id, { ...share, hidden: true });
    },
    /** All there is to show, in the order it came. */
    list: (): ShareView[] => kept.all().flatMap(([id, share]) => (share.hidden || (share.direction === 'in' && !receivers.has(share.kind)) ? [] : [view(id, share)])),
    /** What this player offers under this key; null when nothing. */
    stateOf(kind: string, key: string): ShareView | null {
      const found = ofKey(kind, key).at(-1);
      return found ? view(...found) : null;
    },
    subscribe(fn: () => void): () => void {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    dispose(): void {
      disposed = true;
      clearTimeout(telling);
      leave();
      receiver.dispose();
      listeners.clear();
    },
  };
}

export type FileShare = ReturnType<typeof createFileShare>;
