import { describe, expect, it } from 'vitest';
import { schemaFile } from '../protocol/schemaFile.testhelper.ts';
import { readSyncMessage, SYNC_PARTS, SYNC_SCHEMAS } from './messages.ts';

const entry = { born: 'b1', dead: ['b0'], fields: { name: { value: 'Golf', v: { r1: 2 } } } };

describe('the messages about what is kept', () => {
  it('arrive as they were sent, without the fields that only a newer build knows', () => {
    for (const message of [
      { t: 'hello', v: 1, kinds: ['persona'], reply: true, again: true, audio_zones: true, audio_zones_mic: true },
      { t: 'state', kind: 'persona', entries: { guppi: entry } },
    ]) {
      expect(readSyncMessage(message)).toEqual(message);
      expect(readSyncMessage({ ...message, added_later: 1 })).toEqual(message);
    }
  });

  it('drop an entry that cannot be read, and not the others', () => {
    const broken = [7, null, { ...entry, dead: 'b0' }, { ...entry, fields: { name: { value: 1, v: { r1: -1 } } } }, { born: 'b1', dead: [] }];
    for (const one of broken) {
      expect(readSyncMessage({ t: 'state', kind: 'persona', entries: { a: one, b: entry } })).toEqual({ t: 'state', kind: 'persona', entries: { a: null, b: entry } });
    }
    for (const other of [null, { t: 'later' }, { t: 'hello', v: '1', kinds: [] }, { t: 'state', kind: 'persona' }]) expect(readSyncMessage(other)).toBeNull();
  });
});

it('protocol/sync-messages.schema.json is what the page checks by', async () => {
  const head = {
    id: 'sync-messages.schema.json',
    title: 'VR Lobby messages about what the two pages keep',
    description: 'How the two pages compare what they keep (docs/STORAGE.md §5). Generated from web/src/sync/messages.ts by `pnpm protocol:schema`.',
  };
  await expect(schemaFile(head, { SyncMessage: SYNC_SCHEMAS }, SYNC_PARTS)).toMatchFileSnapshot('../../../protocol/sync-messages.schema.json');
});
