/**
 * Text that is too long for one message of the `world` channel, sent as numbered parts: shared scripts
 * (rules/sharedScript.ts) and the behaviors a friend asks for (friendBehaviors.ts). Wire format: protocol/world.md §8.
 */
import { assertMessageSize, utf8Length } from './messages.ts';
import { WORLD_MAX_MESSAGE_BYTES, WORLD_SCRIPT_MAX_PARTS, WorldError, type WorldMessage } from './types.ts';

export interface TextPart {
  /** From 0. */
  part: number;
  parts: number;
  text: string;
}

/** UTF-16 units tried for a part. Halved until the message fits: escapes and other scripts than Latin take more bytes. */
const PART_UNITS = 12_000;

/** The messages that carry `payload`, each made by `messageOf`. Throws a `WorldError` saying `tooMany(count)` if they would be too many. */
export function splitText<M extends WorldMessage>(payload: string, messageOf: (part: TextPart) => M, tooMany: (count: number) => string): M[] {
  const texts: string[] = [];
  for (let at = 0; at < payload.length; ) {
    let units = PART_UNITS;
    let text = payload.slice(at, at + units);
    // Measured with the longest numbers a part can have.
    const fits = (): boolean =>
      utf8Length(JSON.stringify(messageOf({ part: WORLD_SCRIPT_MAX_PARTS, parts: WORLD_SCRIPT_MAX_PARTS, text }))) <= WORLD_MAX_MESSAGE_BYTES;
    while (!fits()) {
      units = Math.floor(units / 2);
      text = payload.slice(at, at + units);
    }
    texts.push(text);
    at += text.length;
  }
  if (texts.length > WORLD_SCRIPT_MAX_PARTS) throw new WorldError('limit', tooMany(texts.length));
  return texts.map((text, part) => {
    const message = messageOf({ part, parts: texts.length, text });
    assertMessageSize(message);
    return message;
  });
}

export interface PartJoiner {
  /** Takes the next part of the sending `load` of `key`. The whole text with the last part, else null. */
  add(key: string, load: number, part: TextPart): string | null;
  drop(key: string): void;
  clear(): void;
}

/** Puts parts together again, of at most `max` keys at a time. */
export function createPartJoiner(max: number): PartJoiner {
  const incoming = new Map<string, { load: number; parts: number; texts: string[] }>();
  return {
    add(key, load, { part, parts, text }) {
      if (part === 0) {
        if (!incoming.has(key) && incoming.size >= max) return null;
        incoming.set(key, { load, parts, texts: [] });
      }
      const known = incoming.get(key);
      if (!known) return null;
      // The channel keeps the order, so anything else is not what this side was promised.
      if (known.load !== load || known.parts !== parts || known.texts.length !== part) {
        incoming.delete(key);
        return null;
      }
      known.texts.push(text);
      if (known.texts.length < parts) return null;
      incoming.delete(key);
      return known.texts.join('');
    },
    drop: (key) => void incoming.delete(key),
    clear: () => incoming.clear(),
  };
}
