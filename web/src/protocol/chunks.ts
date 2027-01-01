/**
 * A long message in pieces over the control channel: what the two pages say about personas (`persona`) and about what
 * they keep (`sync`). Each of the two counts its own messages. That a piece is one at all was checked where it came
 * in (controlMessages.ts).
 */
import { PERSONA_CHUNK_CHARS } from './controlMessages.ts';

export interface Chunk {
  id: number;
  part: number;
  parts: number;
  data: string;
}

/** Of one whole message. */
export const MAX_MESSAGE_CHARS = 8 * 1024 * 1024;
const MAX_PARTS = Math.ceil(MAX_MESSAGE_CHARS / PERSONA_CHUNK_CHARS);
/** As many that are not whole yet are kept; with one more, the oldest was given up. */
const MAX_PENDING = 4;

/** `text` cut into pieces of `size`; an empty one is one empty piece. */
export function pieces(text: string, size = PERSONA_CHUNK_CHARS): string[] {
  return Array.from({ length: Math.max(1, Math.ceil(text.length / size)) }, (_, part) => text.slice(part * size, (part + 1) * size));
}

export function createJoiner() {
  const pending = new Map<number, { parts: string[]; got: number }>();
  return {
    /** Whether a message is there in part. */
    get waiting(): boolean {
      return pending.size > 0;
    },
    /** Takes a piece. With the last one it returns what the message says; null before that, and for one that cannot be read. */
    take({ id, part, parts, data }: Chunk): unknown {
      if (parts > MAX_PARTS) return null;
      let message = pending.get(id);
      if (!message) {
        if (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value!);
        pending.set(id, (message = { parts: new Array<string>(parts), got: 0 }));
      }
      if (message.parts.length !== parts || message.parts[part] !== undefined) return null;
      message.parts[part] = data;
      if (++message.got < parts) return null;
      pending.delete(id);
      try {
        return JSON.parse(message.parts.join(''));
      } catch {
        return null;
      }
    },
    clear: (): void => pending.clear(),
  };
}
