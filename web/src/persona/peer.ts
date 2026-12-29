/**
 * The two pages' talk about personas (docs/PERSONAS.md §5): JSON messages in chunks over the one
 * control message `persona`, and nothing of the other side's is taken before it proved its key.
 */
import { PERSONA_CHUNK_CHARS } from '../protocol/packets.ts';
import { proofText, personId, verifyProof, base64url, type PersonKey } from './identity.ts';
import { isObject, type PeerMessage } from './types.ts';

export const PERSONA_PROTOCOL = 2;
const MIN_PERSONA_PROTOCOL = PERSONA_PROTOCOL - 1;
export const CHUNK_CHARS = PERSONA_CHUNK_CHARS;
const MAX_MESSAGE_CHARS = 8 * 1024 * 1024;
const MAX_PARTS = Math.ceil(MAX_MESSAGE_CHARS / CHUNK_CHARS);
const MAX_PENDING = 4;

export interface PersonaChunk {
  type: 'persona';
  id: number;
  part: number;
  parts: number;
  data: string;
}

export interface Friend {
  /** Their person key id. */
  key: string;
  /** The negotiated persona protocol version (1 or 2). */
  version: number;
}

export interface PersonaPeerOptions {
  key: PersonKey;
  send: (chunk: PersonaChunk) => void;
  /** Both DTLS fingerprints of the connection; empty until it has them. */
  fingerprints: () => string[];
  /** They proved who they are. */
  onProven: (friend: Friend) => void;
  onMessage: (message: PeerMessage) => void;
}

export function createPersonaPeer(opts: PersonaPeerOptions) {
  let serial = 0;
  const nonce = base64url(crypto.getRandomValues(new Uint8Array(32)));
  let theirs: { key: string; nonce: string; version: number } | null = null;
  let version = PERSONA_PROTOCOL;
  let proven = false;
  let greeted = false;
  const pending = new Map<number, { parts: string[]; got: number; size: number }>();
  /** One at a time, in the order they came: checking a proof takes a while. */
  let queue: Promise<void> = Promise.resolve();

  const send = (message: PeerMessage): void => {
    const text = JSON.stringify(message);
    if (text.length > MAX_MESSAGE_CHARS) return;
    const id = ++serial;
    const parts = Math.max(1, Math.ceil(text.length / CHUNK_CHARS));
    for (let part = 0; part < parts; part++) {
      opts.send({ type: 'persona', id, part, parts, data: text.slice(part * CHUNK_CHARS, (part + 1) * CHUNK_CHARS) });
    }
  };

  const hello = (): void => {
    greeted = true;
    send({ t: 'hello', v: PERSONA_PROTOCOL, key: opts.key.publicKey, nonce });
  };

  const prove = async (): Promise<void> => {
    if (!theirs) return;
    const sig = await opts.key.sign(proofText(theirs.nonce, opts.fingerprints(), opts.key.publicKey));
    send({ t: 'proof', sig });
  };

  const take = async (message: PeerMessage): Promise<void> => {
    if (message.t === 'hello') {
      if (typeof message.key !== 'string' || typeof message.nonce !== 'string' || typeof message.v !== 'number' || !Number.isFinite(message.v) || message.v < MIN_PERSONA_PROTOCOL) return;
      // Once per connection: a second key is not believed.
      if (theirs && theirs.key !== message.key) return;
      // A new nonce: their page was renewed and knows nothing any more, so both prove themselves again.
      if (theirs && theirs.nonce !== message.nonce) greeted = proven = false;
      const peerVersion = Math.floor(message.v);
      version = Math.min(PERSONA_PROTOCOL, peerVersion);
      theirs = { key: message.key, nonce: message.nonce, version: peerVersion };
      if (!greeted) hello();
      await prove();
      return;
    }
    if (message.t === 'proof') {
      const prints = opts.fingerprints();
      if (proven || !theirs || prints.length === 0 || typeof message.sig !== 'string') return;
      if (!(await verifyProof(theirs.key, proofText(nonce, prints, theirs.key), message.sig))) return;
      proven = true;
      opts.onProven({ key: await personId(theirs.key), version });
      return;
    }
    if (proven) opts.onMessage(message);
  };

  return {
    get proven(): boolean {
      return proven;
    },
    get version(): number {
      return version;
    },
    /** Starts, or starts again after this page was renewed. */
    hello,
    send: (message: PeerMessage): void => {
      if (proven) send(message);
    },
    receive(chunk: PersonaChunk): Promise<void> {
      const { id, part, parts, data } = chunk;
      if (!(parts >= 1 && parts <= MAX_PARTS && part >= 0 && part < parts) || data.length > CHUNK_CHARS) return queue;
      let message = pending.get(id);
      if (!message) {
        if (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value!);
        pending.set(id, (message = { parts: new Array<string>(parts), got: 0, size: 0 }));
      }
      if (message.parts.length !== parts || message.parts[part] !== undefined) return queue;
      message.parts[part] = data;
      message.got++;
      if (message.got < parts) return queue;
      pending.delete(id);
      let parsed: unknown;
      try {
        parsed = JSON.parse(message.parts.join(''));
      } catch {
        return queue;
      }
      if (!isObject(parsed) || typeof parsed.t !== 'string') return queue;
      queue = queue.then(() => take(parsed as unknown as PeerMessage)).catch((err: unknown) => console.warn('[vr-lobby] a persona message failed:', err));
      return queue;
    },
  };
}
export type PersonaPeer = ReturnType<typeof createPersonaPeer>;
