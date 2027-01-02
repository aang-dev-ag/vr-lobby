/**
 * What the two pages say when they compare what they keep (docs/STORAGE.md §5), each message described once: its
 * type, its check and its entry in protocol/sync-messages.schema.json come from here. How a field is added is in
 * protocol/README.md.
 */
import * as z from 'zod/mini';
import { maybe, onlyTrue } from '../protocol/parts.ts';
import type { Entry } from './ledger.ts';

const text = z.string();
const version = z.record(text, z.int().check(z.gte(0)));
/** An entry of the ledger, without the other side's values, which it has. What a value may be is for whoever takes it. */
const entry = z.object({
  born: text,
  dead: z.array(text),
  fields: z.record(text, z.object({ value: z.optional(z.unknown()), v: version })),
});

const hello = z.object({
  t: z.literal('hello'),
  v: z.number(),
  kinds: z.array(text),
  /** The answer to a `hello`, which is not answered again. */
  reply: maybe(onlyTrue),
  /** Sent by a build that took over the page while the two were together, which is no new meeting. */
  again: maybe(onlyTrue),
  /** Understands `audio_zone` inside saved room entities. */
  audio_zones: maybe(onlyTrue),
  /** Understands `audio_zone.mute_mic` inside saved room entities. */
  audio_zones_mic: maybe(onlyTrue),
});
/** What the sender holds of `kind`, by its id. `more`: too much for one message, and the next goes on with it. One that cannot be read is null, and left as it is here. */
const state = z.object({ t: z.literal('state'), kind: text, more: maybe(onlyTrue), entries: z.record(text, z.catch(z.nullable(entry), null)) });

/** By the names they have in protocol/sync-messages.schema.json. A message that is not here is dropped. */
export const SYNC_SCHEMAS = { SyncHello: hello, SyncState: state };
export const SYNC_PARTS = { SyncEntry: entry };

export type SyncMessage = z.infer<typeof hello> | { t: 'state'; kind: string; more?: true; entries: Record<string, Entry | null> };

const syncMessage = z.discriminatedUnion('t', [hello, state]);

/** A message of the friend's page, or null for one this page does not know or cannot read. */
export function readSyncMessage(v: unknown): SyncMessage | null {
  const read = syncMessage.safeParse(v);
  return read.success ? (read.data as SyncMessage) : null;
}
