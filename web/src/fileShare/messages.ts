/**
 * What the two pages say about the files one offers the other, over the data channel `files` (protocol/files.md):
 * each message described once, as elsewhere (protocol/file-messages.schema.json). The bytes go beside them (chunk.ts).
 * A build without file sharing has no such channel.
 */
import * as z from 'zod/mini';
import { maybe, onlyTrue } from '../protocol/parts.ts';

/** Of this channel alone. Both ends use the lower of the two. */
export const FILES_VERSION = 1;
/** As many files as one offer may have, and as large as each may be. */
export const MAX_FILES = 500;
export const MAX_FILE_BYTES = 500 * 1024 * 1024;
/** Offers of one player that are not settled yet. */
export const MAX_OPEN_OFFERS = 50;

const id = z.string().check(z.regex(/^[\w-]{1,64}$/));
const hash = z.string().check(z.regex(/^[0-9a-f]{64}$/));
const words = (max: number) => z.string().check(z.maxLength(max));
const count = z.number().check(z.int(), z.nonnegative());

const sharedFile = z.object({ path: z.string().check(z.minLength(1), z.maxLength(200)), hash, size: count.check(z.maximum(MAX_FILE_BYTES)) });

/** The first message of each page on a new channel, or of a build that took over an open one. `answer`: to the other's. */
const hello = z.object({ t: z.literal('hello'), v: count, answer: maybe(onlyTrue) });
/** All of the sender's offers that are not settled: what the receiver has besides them was taken back. */
const have = z.object({ t: z.literal('have'), ids: z.array(id).check(z.maxLength(MAX_OPEN_OFFERS)) });
/** `kind`: what the files are for. `key`: of two offers of a kind with the same key, the later replaces the earlier. */
const offer = z.object({
  t: z.literal('offer'),
  id,
  kind: words(40),
  key: words(200),
  name: words(200),
  about: maybe(words(500)),
  files: z.array(sharedFile).check(z.minLength(1), z.maxLength(MAX_FILES)),
});
const withdraw = z.object({ t: z.literal('withdraw'), id });
/** The player's answer. `yes: false` also stops a download that had begun. */
const answer = z.object({ t: z.literal('answer'), id, yes: z.boolean() });
/** Send this file of the offer from `offset` on, in chunks that carry `n`. It takes the place of an earlier one. */
const need = z.object({ t: z.literal('need'), n: count, id, hash, offset: count });
/** Of the file asked for as `n` everything before `offset` is here; of the whole offer, `got` bytes. */
const ack = z.object({ t: z.literal('ack'), n: count, offset: count, got: count });
/** The file asked for as `n` cannot be sent. */
const none = z.object({ t: z.literal('none'), n: count });
/** Everything arrived and was taken in. */
const done = z.object({ t: z.literal('done'), id });
const failed = z.object({ t: z.literal('failed'), id, problem: words(300) });

export const FILE_SCHEMAS = {
  FilesHello: hello,
  FilesHave: have,
  FilesOffer: offer,
  FilesWithdraw: withdraw,
  FilesAnswer: answer,
  FilesNeed: need,
  FilesAck: ack,
  FilesNone: none,
  FilesDone: done,
  FilesFailed: failed,
};

const message = z.discriminatedUnion('t', [hello, have, offer, withdraw, answer, need, ack, none, done, failed]);
export type FileMessage = z.infer<typeof message>;
export type OfferMessage = z.infer<typeof offer>;
export type NeedMessage = z.infer<typeof need>;
export type SharedFile = z.infer<typeof sharedFile>;

/** Null for anything that is no message this build knows. */
export function readFileMessage(text: string): FileMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const read = message.safeParse(value);
  return read.success ? read.data : null;
}
