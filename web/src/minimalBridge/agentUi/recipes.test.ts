import { describe, expect, it } from 'vitest';
import { compose } from './composer.ts';
import { AGENT_UI_GUIDE, RECIPE_INDEX, RECIPES } from './recipes.ts';
import { UI_TOOLS } from './tools.ts';

const blocks = (text: string) => [...text.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => m[1]!);

describe('the guide and the recipes', () => {
  it('has the six starters, each named in the index', () => {
    expect([...RECIPES.keys()]).toEqual(['countdown', 'counter', 'scoreboard', 'soundboard', 'world-buttons', 'ops-board']);
    for (const name of RECIPES.keys()) expect(RECIPE_INDEX).toContain(name);
  });

  it.each([...RECIPES])('%s is a widget that composes without error or warning, with the node count it says', (_, recipe) => {
    const doc = JSON.parse(blocks(recipe)[0]!) as unknown;
    const result = compose(new Map([['widgets/w.json', doc]]));
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
    const said = /widget has (\d+) nodes|with (\d+) nodes/.exec(recipe);
    if (said) expect(result.nodeCount).toBe(Number(said[1] ?? said[2]));
  });

  it('names only tools there are', () => {
    const names = new Set(UI_TOOLS.map((t) => t.name));
    for (const text of [AGENT_UI_GUIDE, RECIPE_INDEX, ...RECIPES.values()]) {
      for (const [name] of text.matchAll(/\bui_[a-z_]+/g)) expect(names).toContain(name);
    }
  });
});
