import { expect, it } from 'vitest';
import { schemaFile } from '../protocol/schemaFile.testhelper.ts';
import { CHUNK_BYTES, decodeChunk, encodeChunk } from './chunk.ts';
import { FILE_SCHEMAS, readFileMessage } from './messages.ts';

const hash = 'a'.repeat(64);

it('the messages about shared files arrive as they were sent, without what only a newer build knows', () => {
  for (const message of [
    { t: 'hello', v: 1 },
    { t: 'hello', v: 1, answer: true },
    { t: 'have', ids: ['x-1'] },
    { t: 'offer', id: 'x-1', kind: 'file', key: 'k', name: 'A film', about: 'Of us', files: [{ path: 'a/film.mp4', hash, size: 12 }] },
    { t: 'withdraw', id: 'x-1' },
    { t: 'answer', id: 'x-1', yes: false },
    { t: 'need', n: 3, id: 'x-1', hash, offset: 16384 },
    { t: 'ack', n: 3, offset: 32768, got: 40000 },
    { t: 'none', n: 3 },
    { t: 'done', id: 'x-1' },
    { t: 'failed', id: 'x-1', problem: 'no room' },
  ]) {
    expect(readFileMessage(JSON.stringify({ ...message, added_later: 1 }))).toEqual(message);
  }
  for (const other of ['{', 'null', '{"t":"later"}', JSON.stringify({ t: 'offer', id: 'x', kind: 'file', key: 'k', name: 'n', files: [] })]) expect(readFileMessage(other)).toBeNull();
});

it('protocol/file-messages.schema.json is what the page checks by', async () => {
  const head = {
    id: 'file-messages.schema.json',
    title: 'VR Lobby messages about shared files',
    description: 'What the two pages say on the data channel `files` (protocol/files.md). Generated from web/src/fileShare/messages.ts by `pnpm protocol:schema`.',
  };
  await expect(schemaFile(head, { FileMessage: FILE_SCHEMAS })).toMatchFileSnapshot('../../../protocol/file-messages.schema.json');
});

it('a part of a file arrives with its place, and anything else is no part', () => {
  const sent = encodeChunk(7, 5_000_000_000, new Uint8Array([1, 2, 3]));
  expect(decodeChunk(sent)).toEqual({ n: 7, offset: 5_000_000_000, payload: new Uint8Array([1, 2, 3]) });
  expect(decodeChunk(sent.subarray(0, 16))).toBeNull();
  expect(decodeChunk(encodeChunk(1, 0, new Uint8Array(CHUNK_BYTES + 1)))).toBeNull();
  expect(decodeChunk(new Uint8Array(40))).toBeNull();
});
