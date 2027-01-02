import { expect, it } from 'vitest';
import { schemaFile } from '../protocol/schemaFile.testhelper.ts';
import { PLUGIN_SCHEMAS, readPluginMessage } from './messages.ts';

it('the messages about plugins arrive as they were sent, without what only a newer build knows', () => {
  for (const message of [
    { t: 'here', plugin: 'tv', ask: true },
    { t: 'gone', plugin: 'tv' },
    { t: 'say', plugin: 'tv', data: { channel: 3 } },
    { t: 'want', hash: 'ab' },
    { t: 'code', hash: 'ab', text: 'export default {}' },
    { t: 'code', hash: 'ab' },
  ]) {
    expect(readPluginMessage({ ...message, added_later: 1 })).toEqual(message);
  }
  for (const other of [null, { t: 'later' }, { t: 'here' }, { t: 'code', text: 'x' }]) expect(readPluginMessage(other)).toBeNull();
});

it('protocol/plugin-messages.schema.json is what the page checks by', async () => {
  const head = {
    id: 'plugin-messages.schema.json',
    title: 'VR Lobby messages about plugins',
    description: 'What the two pages say about the plugins that run on both (docs/PLUGINS.md). Generated from web/src/plugins/messages.ts by `pnpm protocol:schema`.',
  };
  await expect(schemaFile(head, { PluginMessage: PLUGIN_SCHEMAS })).toMatchFileSnapshot('../../../protocol/plugin-messages.schema.json');
});
