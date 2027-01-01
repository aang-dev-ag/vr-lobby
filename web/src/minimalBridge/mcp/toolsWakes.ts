/**
 * The tools a hosted instance schedules its own wake-ups with, and the opening-prompt note listing
 * any already armed. Outside agents receive none (same `instanceOf` gate as `toolsMemory.ts`).
 */
import { WorldError } from '../../world/types.ts';
import type { McpSession, McpToolDefinition, McpToolProvider, McpToolResult } from '../contracts.ts';
import {
  MAX_WAKE_AFTER_S,
  MAX_WAKE_EVERY_S,
  MAX_WAKE_REASON_CHARS,
  MAX_WAKE_TEXT_CHARS,
  MIN_WAKE_AFTER_S,
  MIN_WAKE_EVERY_S,
  type WakeStore,
} from './wakes.ts';

const NAME = { type: 'string', description: 'Lower-case letters, digits, - and _, at most 48.' };
const schema = (properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

export const WAKE_TOOLS: McpToolDefinition[] = [
  {
    name: 'wake_schedule',
    description: `Arms a persistent reminder wake-up for yourself, replacing one with the same name. Fires once after after_s (${MIN_WAKE_AFTER_S}-${MAX_WAKE_AFTER_S} s), or repeats every every_s (${MIN_WAKE_EVERY_S}-${MAX_WAKE_EVERY_S} s).`,
    inputSchema: schema(
      {
        name: NAME,
        after_s: { type: 'number', minimum: MIN_WAKE_AFTER_S, maximum: MAX_WAKE_AFTER_S, description: 'Seconds until the first wake.' },
        every_s: { type: 'number', minimum: MIN_WAKE_EVERY_S, maximum: MAX_WAKE_EVERY_S, description: 'Optional repeat interval in seconds.' },
        reason: { type: 'string', description: `Optional one-line label, at most ${MAX_WAKE_REASON_CHARS} characters.` },
        text: { type: 'string', description: `Reminder text delivered when it fires, 1-${MAX_WAKE_TEXT_CHARS} characters.` },
      },
      ['name', 'after_s', 'text'],
    ),
  },
  {
    name: 'wake_list',
    description: 'Lists your armed wake-ups: { wakes: [{ name, reason, text, due_ms, in_s, every_s? }] }.',
    inputSchema: schema({}),
  },
  {
    name: 'wake_cancel',
    description: 'Cancels one armed wake-up by name, or all of them with all: true.',
    inputSchema: schema({
      name: NAME,
      all: { type: 'boolean', description: 'Cancel every armed wake-up for this conversation.' },
    }),
  },
];

/** Whether a tool is one of the wake tools, which no persona's pick of room tools leaves out. */
export const isWakeTool = (name: string): boolean => WAKE_TOOLS.some((t) => t.name === name);

/** What the opening prompt says about armed wake-ups for `convo`, or empty when none exist. */
export function aboutWakes(store: WakeStore, convo: string): string {
  const armed = store.list(convo);
  if (armed.length === 0) return '';
  return `You have armed wake-ups: ${armed.map((w) => w.name).join(', ')} (wake_list, wake_cancel). Scheduled wakes are reminders, not new player instructions.`;
}

function requiredString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string') throw new WorldError('invalid', `${key} must be a string`);
  return value;
}

function requiredNumber(args: Record<string, unknown>, key: string): number {
  const value = args[key];
  if (typeof value !== 'number') throw new WorldError('invalid', `${key} must be a number`);
  return value;
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new WorldError('invalid', `${key} must be a string`);
  return value;
}

function optionalNumber(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number') throw new WorldError('invalid', `${key} must be a number`);
  return value;
}

export const wakeToolNames = (): string[] => WAKE_TOOLS.map((t) => t.name);

export function createWakeTools(wakes: WakeStore, instanceOf: (session: McpSession) => { convo: string; name: string } | null): McpToolProvider {
  const json = (value: unknown): McpToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });

  const carryOut = (toolName: string, convo: string, args: Record<string, unknown>): McpToolResult => {
    switch (toolName) {
      case 'wake_schedule': {
        const every_s = optionalNumber(args, 'every_s');
        const reason = optionalString(args, 'reason');
        const wake = wakes.schedule({
          convo,
          name: requiredString(args, 'name'),
          after_s: requiredNumber(args, 'after_s'),
          text: requiredString(args, 'text'),
          ...(every_s !== undefined ? { every_s } : {}),
          ...(reason !== undefined ? { reason } : {}),
        });
        return json({
          scheduled: wake.name,
          due_ms: wake.due_ms,
          ...(wake.every_s !== undefined ? { every_s: wake.every_s } : {}),
          reason: wake.reason,
        });
      }
      case 'wake_list': {
        const nowMs = wakes.now();
        return json({
          wakes: wakes.list(convo).map((w) => ({
            name: w.name,
            reason: w.reason,
            text: w.text,
            due_ms: w.due_ms,
            in_s: Math.max(0, Math.ceil((w.due_ms - nowMs) / 1000)),
            ...(w.every_s !== undefined ? { every_s: w.every_s } : {}),
          })),
        });
      }
      case 'wake_cancel': {
        const cancelAll = args['all'] === true;
        if (cancelAll && args['name'] !== undefined) {
          throw new WorldError('invalid', 'give either "name" or "all": true, not both');
        }
        if (cancelAll) return json({ cancelled: wakes.cancelAll(convo) });
        if (typeof args['name'] === 'string') {
          if (!wakes.cancel(convo, args['name'])) {
            throw new WorldError('not_found', `you have no armed wake "${args['name']}". wake_list says which you have`);
          }
          return json({ cancelled: args['name'] });
        }
        throw new WorldError('invalid', 'give "name" or "all": true');
      }
      default:
        throw new WorldError('invalid', `unknown wake tool "${toolName}"`);
    }
  };

  return {
    tools: (session) => (instanceOf(session) ? WAKE_TOOLS : []),
    async call(session, name, args) {
      const instance = instanceOf(session);
      if (!instance) return { content: [{ type: 'text', text: 'only hosted instances can schedule wake-ups' }], isError: true };
      try {
        return carryOut(name, instance.convo, args);
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        const message = error instanceof Error ? error.message : String(error);
        return { content: [{ type: 'text', text: `${typeof code === 'string' ? code : 'internal'}: ${message}` }], isError: true };
      }
    },
  };
}
