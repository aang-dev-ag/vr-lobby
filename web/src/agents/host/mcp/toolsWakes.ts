/**
 * The tools a hosted instance schedules its own wake-ups and event hooks with, and the opening-prompt note listing
 * any already armed. Outside agents receive none (same `instanceOf` gate as `toolsMemory.ts`).
 */
import { WorldError } from '../../../world/types.ts';
import type { McpSession, McpToolDefinition, McpToolProvider, McpToolResult } from '../../../minimalBridge/contracts.ts';
import {
  MAX_WAKE_AFTER_S,
  MAX_WAKE_EVERY_S,
  MAX_WAKE_REASON_CHARS,
  MAX_WAKE_TEXT_CHARS,
  MIN_WAKE_AFTER_S,
  MIN_WAKE_EVERY_S,
  WAKE_EVENTS,
  type WakeStore,
} from './wakes.ts';

const NAME = { type: 'string' };
const schema = (properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> => ({
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
});

export const WAKE_TOOLS: McpToolDefinition[] = [
  {
    name: 'wake_schedule',
    description: 'Wakes you with text after after_s seconds (repeating every every_s), or on a hook event (on: "page_refresh"; repeat: true for every one). Replaces name (lower-case letters, digits, - and _).',
    inputSchema: schema(
      {
        name: NAME,
        after_s: { type: 'number', minimum: MIN_WAKE_AFTER_S, maximum: MAX_WAKE_AFTER_S },
        every_s: { type: 'number', minimum: MIN_WAKE_EVERY_S, maximum: MAX_WAKE_EVERY_S },
        on: { type: 'string', enum: [...WAKE_EVENTS] },
        repeat: { type: 'boolean' },
        reason: { type: 'string', description: `A label, at most ${MAX_WAKE_REASON_CHARS} characters` },
        text: { type: 'string', description: `At most ${MAX_WAKE_TEXT_CHARS} characters` },
      },
      ['name', 'text'],
    ),
  },
  {
    name: 'wake_list',
    description: 'Your armed wake-ups and event hooks.',
    inputSchema: schema({}),
  },
  {
    name: 'wake_cancel',
    description: 'Cancels one wake-up or hook, or with all: true every one.',
    inputSchema: schema({
      name: NAME,
      all: { type: 'boolean' },
    }),
  },
];

/** Whether a tool is one of the wake tools, which no persona's pick of room tools leaves out. */
export const isWakeTool = (name: string): boolean => WAKE_TOOLS.some((t) => t.name === name);

/** What the opening prompt says about armed wake-ups for `convo`, or empty when none exist. */
export function aboutWakes(store: WakeStore, convo: string): string {
  const armed = store.list(convo);
  if (armed.length === 0) return '';
  const labels = armed.map((w) => (w.on ? `${w.name} (on ${w.on})` : w.name));
  return `You have armed wake-ups: ${labels.join(', ')} (wake_list, wake_cancel). Scheduled wakes are reminders, not new player instructions.`;
}

function requiredString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string') throw new WorldError('invalid', `${key} must be a string`);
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

function optionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new WorldError('invalid', `${key} must be a boolean`);
  return value;
}

export const wakeToolNames = (): string[] => WAKE_TOOLS.map((t) => t.name);

export function createWakeTools(wakes: WakeStore, instanceOf: (session: McpSession) => { convo: string; name: string } | null): McpToolProvider {
  const json = (value: unknown): McpToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });

  const carryOut = async (toolName: string, convo: string, args: Record<string, unknown>): Promise<McpToolResult> => {
    switch (toolName) {
      case 'wake_schedule': {
        const after_s = optionalNumber(args, 'after_s');
        const every_s = optionalNumber(args, 'every_s');
        const on = optionalString(args, 'on');
        const repeat = optionalBoolean(args, 'repeat');
        const reason = optionalString(args, 'reason');
        const base = {
          convo,
          name: requiredString(args, 'name'),
          text: requiredString(args, 'text'),
          ...(reason !== undefined ? { reason } : {}),
        };
        if ((after_s !== undefined) === (on !== undefined)) {
          throw new WorldError('invalid', 'give either after_s or on, not both');
        }
        if (on !== undefined && every_s !== undefined) {
          throw new WorldError('invalid', 'every_s only applies with after_s; use repeat with on');
        }
        if (after_s !== undefined && repeat !== undefined) {
          throw new WorldError('invalid', 'repeat only applies with on; use every_s with after_s');
        }
        const wake =
          on !== undefined
            ? wakes.schedule({
                ...base,
                on: on as (typeof WAKE_EVENTS)[number],
                ...(repeat !== undefined ? { repeat } : {}),
              })
            : wakes.schedule({
                ...base,
                after_s: after_s!,
                ...(every_s !== undefined ? { every_s } : {}),
              });
        await wakes.flush();
        if (wake.on !== undefined) {
          return json({
            scheduled: wake.name,
            on: wake.on,
            ...(wake.repeat ? { repeat: true } : {}),
            reason: wake.reason,
          });
        }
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
          wakes: wakes.list(convo).map((w) =>
            w.on !== undefined
              ? {
                  name: w.name,
                  reason: w.reason,
                  text: w.text,
                  on: w.on,
                  ...(w.repeat ? { repeat: true } : {}),
                }
              : {
                  name: w.name,
                  reason: w.reason,
                  text: w.text,
                  due_ms: w.due_ms,
                  in_s: Math.max(0, Math.ceil((w.due_ms! - nowMs) / 1000)),
                  ...(w.every_s !== undefined ? { every_s: w.every_s } : {}),
                },
          ),
        });
      }
      case 'wake_cancel': {
        const cancelAll = args['all'] === true;
        if (cancelAll && args['name'] !== undefined) {
          throw new WorldError('invalid', 'give either "name" or "all": true, not both');
        }
        if (cancelAll) {
          const cancelled = wakes.cancelAll(convo);
          await wakes.flush();
          return json({ cancelled });
        }
        if (typeof args['name'] === 'string') {
          if (!wakes.cancel(convo, args['name'])) {
            throw new WorldError('not_found', `you have no armed wake "${args['name']}". wake_list says which you have`);
          }
          await wakes.flush();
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
        return await carryOut(name, instance.convo, args);
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        const message = error instanceof Error ? error.message : String(error);
        return { content: [{ type: 'text', text: `${typeof code === 'string' ? code : 'internal'}: ${message}` }], isError: true };
      }
    },
  };
}
