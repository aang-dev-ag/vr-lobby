import { describe, expect, it } from 'vitest';
import { compose } from './composer.ts';
import { OPS_BOARD_RECIPE, OPS_BOARD_WIDGET } from './opsBoardRecipe.ts';
import { UI_TOOLS } from './tools.ts';
import { validateWidget } from './validator.ts';

const blocks = (text: string) => [...text.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => m[1]!);

describe('GUPPI ops board recipe', () => {
  it('validates OPS_BOARD_WIDGET strictly with expected counts and defaults', () => {
    const result = validateWidget('ops', OPS_BOARD_WIDGET);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.value.nodes).toBe(22);
    expect(result.value.actions).toBe(5);
    expect(result.value.timers).toEqual(new Set(['timer']));
    expect(result.value.controls.map((c) => c.id)).toEqual([
      'timer-start',
      'timer-reset',
      'briefing',
      'next-item',
      'clear-done',
    ]);
    expect(Object.fromEntries(result.value.defaults)).toEqual({
      'ops.active': true,
      'ops.todo_count': 0,
      'ops.top': 'No active orders.',
      'timer.total': 300,
      'timer.remaining': 300,
    });
  });

  it('composes cleanly with zero errors and zero warnings', () => {
    const result = compose(new Map([['widgets/ops.json', OPS_BOARD_WIDGET]]));
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.panel).not.toBeNull();
    expect(result.nodeCount).toBe(22);
    expect(result.actions.size).toBe(5);
    expect(result.actions.get('ops/timer-start')?.action).toEqual({
      kind: 'timer.start',
      key: 'timer',
      seconds: 300,
      wake: 'Ops countdown finished. Report status concisely and ask for next orders.',
    });
  });

  it('matches recipe formatting, embeds OPS_BOARD_WIDGET, and names only real panel_* tools', () => {
    for (const heading of ['# Ops board', '## The widget', '## How it works', '## Limits', '## Acceptance checks']) {
      expect(OPS_BOARD_RECIPE).toContain(heading);
    }

    const jsonBlocks = blocks(OPS_BOARD_RECIPE);
    expect(jsonBlocks).toHaveLength(1);
    expect(JSON.parse(jsonBlocks[0]!)).toEqual(OPS_BOARD_WIDGET);

    const said = /widget has (\d+) nodes/.exec(OPS_BOARD_RECIPE);
    expect(Number(said?.[1])).toBe(22);

    const names = new Set(UI_TOOLS.map((t) => t.name));
    for (const [name] of OPS_BOARD_RECIPE.matchAll(/\bui_[a-z_]+/g)) {
      expect(names).toContain(name);
    }
  });
});
