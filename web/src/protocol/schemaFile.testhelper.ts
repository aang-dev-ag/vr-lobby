import * as z from 'zod/mini';

type Schemas = Record<string, z.core.$ZodType>;

/**
 * The text of a JSON Schema file with these `messages`, each list under its name, and these named `parts`, which the
 * messages refer to. `more` is what a part's own checks cannot say in JSON Schema.
 */
export function schemaFile(
  head: { id: string; title: string; description: string },
  messages: Record<string, Schemas>,
  parts: Schemas = {},
  more: Record<string, object> = {},
): string {
  const names = z.registry<{ id?: string; [key: string]: unknown }>();
  for (const [id, schema] of Object.entries(parts)) names.add(schema, { id, ...more[id] });
  const $defs: Record<string, unknown> = {};
  for (const [name, list] of Object.entries(messages)) $defs[name] = { oneOf: Object.keys(list).map((one) => ({ $ref: `#/$defs/${one}` })) };
  for (const [name, schema] of Object.entries({ ...Object.assign({}, ...Object.values(messages)), ...parts } as Schemas)) {
    const { $schema: _, $defs: named, ...described } = z.toJSONSchema(schema, { metadata: names, io: 'input', unrepresentable: 'any' });
    $defs[name] ??= described;
    for (const [part, is] of Object.entries(named ?? {})) $defs[part] ??= is;
  }
  const file = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: `https://vr-lobby.local/protocol/${head.id}`,
    title: head.title,
    description: head.description,
    $defs,
  };
  return `${JSON.stringify(file, null, 2)}\n`;
}
