import { describe, expect, it } from 'vitest';
import { MIN_CONTROL } from '../ui/flex.ts';
import type { PanelDoc, PanelNode } from './panelSchema.ts';
import { lay } from './testHelpers.testhelper.ts';

const found = import.meta.glob<{ compose: Array<{ name: string; panel: Omit<PanelDoc, 'revision'> | null }> }>('../../../protocol/agent-ui-vectors.json', { eager: true, import: 'default' });
const composed = Object.values(found)[0]!.compose.flatMap(({ name, panel }) => (panel ? [{ name, panel: { ...panel, revision: 1 } }] : []));

function controls(node: PanelNode): string[] {
  if ('id' in node) return [node.id];
  return 'children' in node ? node.children.flatMap(controls) : [];
}

describe('protocol/agent-ui-vectors.json', () => {
  it.each(composed)('lays out with a region a finger can hit for every control: $name', ({ panel }) => {
    const seen = new Set<string>();
    for (const hit of lay(panel).hits) {
      const named = /^(?:node|slider):\d+:([^:]+)/.exec(hit.key ?? '');
      if (!named) continue;
      seen.add(named[1]!);
      expect(hit.w, hit.key).toBeGreaterThanOrEqual(MIN_CONTROL);
      expect(hit.h, hit.key).toBeGreaterThanOrEqual(MIN_CONTROL);
    }
    expect([...seen].sort()).toEqual(panel.widgets.flatMap((widget) => controls(widget.root).map((id) => `${widget.id}/${id}`)).sort());
  });
});
