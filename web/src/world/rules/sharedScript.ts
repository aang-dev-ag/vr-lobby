/**
 * A shared script on the wire: the page whose agent loaded it (its "home") sends the friend's page
 * the script and its first variables, in as many `world_script` messages as it takes to stay under
 * the size of one. Wire format: protocol/world.md §8. Who runs what, and when: rulesHost.ts.
 */
import { splitText } from '../parts.ts';
import { WORLD_SCRIPT_MAX_PARTS, WorldError, type WorldScriptMessage } from '../types.ts';
import type { Scalar } from './types.ts';

type Part = Extract<WorldScriptMessage, { type: 'world_script' }>;

/** The messages that carry a script and its first variables. Throws a `WorldError` if they would be too many. */
export function packScript(name: string, load: number, script: string, vars: Record<string, Scalar>): WorldScriptMessage[] {
  return splitText(
    JSON.stringify({ script, vars }),
    (part): Part => ({ type: 'world_script', name, load, ...part }),
    (count) => `the script and its vars take ${count} messages to share; at most ${WORLD_SCRIPT_MAX_PARTS} are allowed. Make it shorter, or load it without "shared"`,
  );
}

/** What the joined parts say. Nothing in it is checked yet. Throws a `WorldError`. */
export function unpackScript(payload: string): { script: unknown; vars: unknown } {
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    throw new WorldError('invalid', 'the parts of the shared script do not make JSON');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new WorldError('invalid', 'a shared script must be an object with "script" and "vars"');
  }
  const { script, vars } = value as { script?: unknown; vars?: unknown };
  return { script, vars };
}
