import { expect, it } from 'vitest';
import { schemaFile } from '../protocol/schemaFile.testhelper.ts';
import { PLUGIN_SCHEMAS, readPluginMessage } from './messages.ts';

it('the messages about plugins arrive as they were sent, without what only a newer build knows', () => {
  for (const message of [
    { t: 'here', plugin: 'tv', ask: true },
    { t: 'gone', plugin: 'tv' },
    { t: 'say', plugin: 'tv', data: { channel: 3 } },
    { t: 'here', plugin: 'tv', hash: 'ab' },
  ]) {
    expect(readPluginMessage({ ...message, added_later: 1 })).toEqual(message);
  }
  // A build of 2027-01-01 asks for files with `want`.
  for (const other of [null, { t: 'want', hash: 'ab' }, { t: 'here' }]) expect(readPluginMessage(other)).toBeNull();
});

it('protocol/plugin-messages.schema.json is what the page checks by', async () => {
  const head = {
    id: 'plugin-messages.schema.json',
    title: 'VR Lobby messages about plugins',
    description: 'What the two pages say about the plugins that run on both (docs/PLUGINS.md). Generated from web/src/plugins/messages.ts by `pnpm protocol:schema`.',
  };
  await expect(schemaFile(head, { PluginMessage: PLUGIN_SCHEMAS })).toMatchFileSnapshot('../../../protocol/plugin-messages.schema.json');
});
