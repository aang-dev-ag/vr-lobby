/**
 * A shared script on the wire: the page whose agent loaded it (its "home") sends the friend's page
 * the script and its first variables, in as many `world_script` messages as it takes to stay under
 * the size of one. Wire format: protocol/world.md §8. Who runs what, and when: rulesHost.ts.
 */
import { assertMessageSize, utf8Length } from '../messages.ts';
import { WORLD_MAX_MESSAGE_BYTES, WORLD_SCRIPT_MAX_PARTS, WorldError, type WorldScriptMessage } from '../types.ts';
import type { Scalar } from './types.ts';

type Part = Extract<WorldScriptMessage, { type: 'world_script' }>;

/** UTF-16 units tried for a part. Halved until the message fits: escapes and other scripts than Latin take more bytes. */
const PART_UNITS = 12_000;

/** The messages that carry a script and its first variables. Throws a `WorldError` if they would be too many. */
export function packScript(name: string, load: number, script: string, vars: Record<string, Scalar>): WorldScriptMessage[] {
  const payload = JSON.stringify({ script, vars });
  const texts: string[] = [];
  for (let at = 0; at < payload.length; ) {
    let units = PART_UNITS;
    let text = payload.slice(at, at + units);
    // Measured with the longest numbers a part can have.
    const fits = (): boolean =>
      utf8Length(JSON.stringify({ type: 'world_script', name, load, part: WORLD_SCRIPT_MAX_PARTS, parts: WORLD_SCRIPT_MAX_PARTS, text } satisfies Part)) <=
      WORLD_MAX_MESSAGE_BYTES;
    while (!fits()) {
      units = Math.floor(units / 2);
      text = payload.slice(at, at + units);
    }
    texts.push(text);
    at += text.length;
  }
  if (texts.length > WORLD_SCRIPT_MAX_PARTS) {
    throw new WorldError('limit', `the script and its vars take ${texts.length} messages to share; at most ${WORLD_SCRIPT_MAX_PARTS} are allowed. Make it shorter, or load it without "shared"`);
  }
  return texts.map((text, part) => {
    const message: Part = { type: 'world_script', name, load, part, parts: texts.length, text };
    assertMessageSize(message);
    return message;
  });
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
