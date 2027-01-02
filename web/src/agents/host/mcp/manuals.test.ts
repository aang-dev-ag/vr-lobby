/** The manuals and the tools' fields say what the room takes. A field added to a schema has to be told to agents too. */
import { describe, expect, it } from 'vitest';
import * as z from 'zod/mini';
import { validateEntitySpec } from '../../../world/messages.ts';
import { RULE_ACTIONS } from '../../../world/rules/tableRules.ts';
import { entityPatch, entitySpec } from '../../../world/wire/entity.ts';
import { HELP } from './help.ts';
import { ROOM_TOOLS } from './tools.ts';

type Schema = z.core.$ZodType;

/** The names an object may have; none for anything else. What may be left out is looked into. */
function fieldsOf(schema: Schema): string[] {
  if (schema instanceof z.ZodMiniExactOptional) return fieldsOf(schema.def.innerType);
  return schema instanceof z.ZodMiniObject ? Object.keys(schema.def.shape) : [];
}

const SPEC: Record<string, Schema> = entitySpec.def.shape;
const LINES = HELP.things.text.split('\n');

describe('the manual of things', () => {
  it.each(Object.entries(SPEC).filter(([, schema]) => fieldsOf(schema).length > 0))('names every field of %s, and no other', (name, schema) => {
    const listed = LINES.map((line) => new RegExp(`^${name} \\{(.*?)\\}`).exec(line)?.[1]).find((fields) => fields !== undefined);
    expect(listed?.split(', ').sort()).toEqual(fieldsOf(schema).sort());
  });

  it('names every plain field of an entity and of a change', () => {
    for (const name of [...Object.keys(SPEC), ...Object.keys(entityPatch.def.shape)]) expect(HELP.things.text).toMatch(new RegExp(`\\b${name}\\b`));
  });

  it('has an example that the room takes', () => {
    const example = LINES.find((line) => line.startsWith('{'))!;
    expect(() => validateEntitySpec(JSON.parse(example))).not.toThrow();
  });
});

describe('world_spawn', () => {
  it('takes the fields of an entity', () => {
    const { properties } = ROOM_TOOLS.find((tool) => tool.name === 'world_spawn')!.inputSchema as { properties: object };
    expect(Object.keys(properties).sort()).toEqual(Object.keys(SPEC).sort());
  });
});

describe('the manual of rules', () => {
  it.each(RULE_ACTIONS)('shows the action %s', (action) => {
    expect(HELP.rules.text).toContain(`{"${action}":`);
  });
});
