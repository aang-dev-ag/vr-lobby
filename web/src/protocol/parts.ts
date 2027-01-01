/**
 * What the messages between the two players' pages are described with. Each message is described once, as a
 * schema: its type, its check and its entry in protocol/schema.json come from that (protocol/README.md says how
 * a field is added). A field that a schema does not name is ignored, never refused: the newer side may send it.
 */
import * as z from 'zod/mini';

/** May be left out, and is then not there at all. */
export const maybe = z.exactOptional;
export const within = (lo: number, hi: number) => z.number().check(z.gte(lo), z.lte(hi));
export const wholeWithin = (lo: number, hi: number) => z.int().check(z.gte(lo), z.lte(hi));
export const textUpTo = (chars: number) => z.string().check(z.maxLength(chars));
export const matching = (pattern: RegExp) => z.string().check(z.regex(pattern));
/** Three coordinates, each at most `far` metres from the middle of the room. */
export const pointWithin = (far: number) => z.tuple([within(-far, far), within(-far, far), within(-far, far)]);

export const peerId = wholeWithin(0, 255);
export const platform = z.enum(['web', 'steam-frame']);
export const screenId = matching(/^[A-Za-z0-9_-]{1,40}$/);

export type Platform = z.infer<typeof platform>;
