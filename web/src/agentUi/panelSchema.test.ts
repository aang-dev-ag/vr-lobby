import { expect, it } from 'vitest';
import { schemaFile } from '../protocol/schemaFile.testhelper.ts';
import { action, layoutFile, node, widgetFile } from './panelSchema.ts';

it('has its description as JSON Schema in protocol/ (pnpm protocol:schema writes it)', async () => {
  const file = schemaFile(
    {
      id: 'agent-ui.schema.json',
      title: 'The panel an agent writes for its player',
      description: 'Generated from web/src/agentUi/panelSchema.ts; do not edit. See agent-ui.md, which also has what goes for all nodes of a widget together.',
    },
    { file: { widget: widgetFile, layout: layoutFile } },
    { node, action },
  );
  await expect(file).toMatchFileSnapshot('../../../protocol/agent-ui.schema.json');
});
