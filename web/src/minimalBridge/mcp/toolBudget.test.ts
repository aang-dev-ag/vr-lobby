/**
 * What an agent is sent before it does anything: every tool's name, description and schema, and the room's
 * instructions. It is paid for in each conversation, so `web/tool-budgets.json` holds the most it may be.
 * Lower a number when the text gets shorter. A manual belongs behind a tool that is asked for it, as
 * `window_help` and `ui_recipes` do, not in a description.
 */
import { describe, expect, it } from 'vitest';
import budget from '../../../tool-budgets.json';
import { UI_TOOLS } from '../agentUi/tools.ts';
import { SETTINGS_TOOLS } from '../assistant/settingsTools.ts';
import type { McpToolDefinition } from '../contracts.ts';
import { THREAD_TOOLS } from '../t3/tools.ts';
import { HOSTED_INSTRUCTIONS, PULLING_INSTRUCTIONS } from './instructions.ts';
import { ROOM_TOOLS } from './tools.ts';
import { DEBUG_TOOL } from './toolsDebug.ts';
import { HISTORY, MEMORY } from './toolsMemory.ts';
import { WAKE_TOOLS } from './toolsWakes.ts';

const ALL: readonly McpToolDefinition[] = [
  ...ROOM_TOOLS.map(({ run: _run, ...tool }) => tool),
  ...UI_TOOLS,
  ...MEMORY,
  HISTORY,
  ...WAKE_TOOLS,
  ...THREAD_TOOLS,
  ...SETTINGS_TOOLS,
  DEBUG_TOOL,
];
const chars = (tool: McpToolDefinition): number => JSON.stringify(tool).length;
const over: Record<string, number> = budget.overToolMax;

describe('the text agents are sent', () => {
  it('has no two tools of one name', () => {
    expect(new Set(ALL.map((t) => t.name)).size).toBe(ALL.length);
  });

  it('stays within the budget for all tools together', () => {
    expect(ALL.reduce((sum, tool) => sum + chars(tool), 0)).toBeLessThanOrEqual(budget.allToolsCharsMax);
  });

  it.each(ALL.map((tool) => [tool.name, tool] as const))('%s stays within the budget for one tool', (name, tool) => {
    expect(chars(tool)).toBeLessThanOrEqual(over[name] ?? budget.toolCharsMax);
  });

  it('lists as over the limit only tools that are', () => {
    for (const name of Object.keys(over)) {
      const tool = ALL.find((t) => t.name === name);
      expect(tool && chars(tool) > budget.toolCharsMax, name).toBe(true);
    }
  });

  it('keeps the instructions within the budget', () => {
    expect(Math.max(HOSTED_INSTRUCTIONS.length, PULLING_INSTRUCTIONS.length)).toBeLessThanOrEqual(budget.instructionsCharsMax);
  });
});
