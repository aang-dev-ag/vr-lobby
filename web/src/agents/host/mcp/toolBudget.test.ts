/**
 * What an agent is sent before it does anything: every tool's name, description and schema, and the room's
 * instructions. It is paid for in each conversation, so `web/tool-budgets.json` holds the most it may be.
 * Lower a number when the text gets shorter. A manual belongs behind a tool that is asked for it, as
 * `help_read` and `panel_help` do, not in a description.
 */
import { describe, expect, it } from 'vitest';
import budget from '../../../../tool-budgets.json';
import { UI_TOOLS } from '../../../agentUi/host/tools.ts';
import { SETTINGS_TOOLS } from '../../../persona/host/assistant/settingsTools.ts';
import type { McpToolDefinition } from '../../../minimalBridge/contracts.ts';
import { THREAD_TOOLS } from '../t3/tools.ts';
import { HOSTED_INSTRUCTIONS, PULLING_INSTRUCTIONS } from './instructions.ts';
import { ROOM_TOOLS } from './tools.ts';
import { DEBUG_TOOL } from './toolsDebug.ts';
import { HISTORY, MEMORY } from './toolsMemory.ts';
import { PERSONA_TOOLS } from './toolsPersonas.ts';
import { WAKE_TOOLS } from './toolsWakes.ts';

const ALL: readonly McpToolDefinition[] = [
  ...ROOM_TOOLS.map(({ run: _run, ...tool }) => tool),
  ...UI_TOOLS,
  ...MEMORY,
  HISTORY,
  ...WAKE_TOOLS,
  ...PERSONA_TOOLS,
  ...THREAD_TOOLS,
  ...SETTINGS_TOOLS,
  DEBUG_TOOL,
];
const chars = ({ name, description, inputSchema }: McpToolDefinition): number => JSON.stringify({ name, description, inputSchema }).length;

describe('the text agents are sent', () => {
  it('has no two tools of one name', () => {
    expect(new Set(ALL.map((t) => t.name)).size).toBe(ALL.length);
  });

  it('stays within the budget for all tools together', () => {
    expect(ALL.reduce((sum, tool) => sum + chars(tool), 0)).toBeLessThanOrEqual(budget.allToolsCharsMax);
  });

  it.each(ALL.map((tool) => [tool.name, tool] as const))('%s stays within the budget for one tool', (_, tool) => {
    expect(chars(tool)).toBeLessThanOrEqual(budget.toolCharsMax);
  });

  it('keeps the instructions within the budget', () => {
    expect(Math.max(HOSTED_INSTRUCTIONS.length, PULLING_INSTRUCTIONS.length)).toBeLessThanOrEqual(budget.instructionsCharsMax);
  });
});
