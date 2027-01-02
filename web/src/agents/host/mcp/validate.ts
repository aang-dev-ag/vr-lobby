/** Checks a tool's arguments against its schema: the part of JSON Schema that the tool tables use. */
import { isObject } from '../../../shared/json.ts';

const MAX_FINDINGS = 3;

const typeOf = (value: unknown): string =>
  value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;

const isType = (value: unknown, type: string): boolean =>
  type === 'integer' ? Number.isInteger(value) : type === 'number' ? Number.isFinite(value) : typeOf(value) === type;

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : [value]);

function checkString(schema: Record<string, unknown>, value: string, at: string, out: string[]): void {
  const chars = [...value].length;
  if (typeof schema.minLength === 'number' && chars < schema.minLength) out.push(`${at}must have at least ${schema.minLength} characters`);
  if (typeof schema.maxLength === 'number' && chars > schema.maxLength) out.push(`${at}must have at most ${schema.maxLength} characters`);
  if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern, 'u').test(value)) out.push(`${at}must match ${schema.pattern}`);
}

function checkNumber(schema: Record<string, unknown>, value: number, at: string, out: string[]): void {
  if (typeof schema.minimum === 'number' && value < schema.minimum) out.push(`${at}must be at least ${schema.minimum}`);
  if (typeof schema.maximum === 'number' && value > schema.maximum) out.push(`${at}must be at most ${schema.maximum}`);
  if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) out.push(`${at}must be above ${schema.exclusiveMinimum}`);
}

function checkArray(schema: Record<string, unknown>, value: unknown[], path: string, at: string, out: string[]): void {
  if (typeof schema.minItems === 'number' && value.length < schema.minItems) out.push(`${at}must have at least ${schema.minItems} items`);
  if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
    out.push(`${at}must have at most ${schema.maxItems} items`);
    return;
  }
  if (!isObject(schema.items)) return;
  const items = schema.items;
  value.forEach((item, i) => check(items, item, `${path}/${i}`, out));
}

function checkObject(schema: Record<string, unknown>, value: Record<string, unknown>, path: string, at: string, out: string[]): void {
  for (const key of Array.isArray(schema.required) ? (schema.required as string[]) : []) {
    if (!Object.hasOwn(value, key)) out.push(`${at}"${key}" is required`);
  }
  const properties = isObject(schema.properties) ? schema.properties : {};
  // What a schema names is all there is, unless it says otherwise.
  const extra = schema.additionalProperties ?? !isObject(schema.properties);
  for (const [key, item] of Object.entries(value)) {
    const known = Object.hasOwn(properties, key) ? properties[key] : undefined;
    if (isObject(known)) check(known, item, `${path}/${key}`, out);
    else if (extra === false) out.push(`${at}unexpected property "${key.slice(0, 48)}"`);
    else if (isObject(extra)) check(extra, item, `${path}/${key}`, out);
  }
}

function check(schema: Record<string, unknown>, value: unknown, path: string, out: string[]): void {
  if (out.length >= MAX_FINDINGS) return;
  const at = path ? `${path}: ` : '';
  if (Array.isArray(schema.anyOf)) {
    const choices = schema.anyOf.filter(isObject).map((choice) => {
      const found: string[] = [];
      check(choice, value, path, found);
      return { choice, found };
    });
    if (choices.every((c) => c.found.length > 0)) {
      // What is wrong with the choice of the right type says most.
      const near = choices.find((c) => typeof c.choice.type === 'string' && isType(value, c.choice.type));
      out.push(...(near ? near.found : [`${at}matches none of what is allowed`]));
      return;
    }
  }
  if (schema.type !== undefined && !list(schema.type).some((type) => isType(value, String(type)))) {
    out.push(`${at}must be ${list(schema.type).join(' or ')}`);
    return;
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) out.push(`${at}must be one of ${schema.enum.join(', ')}`);
  if (typeof value === 'string') checkString(schema, value, at, out);
  else if (typeof value === 'number') checkNumber(schema, value, at, out);
  else if (Array.isArray(value)) checkArray(schema, value, path, at, out);
  else if (isObject(value)) checkObject(schema, value, path, at, out);
}

/** What is wrong with `value`, at most three findings; empty when nothing is. */
export function validate(schema: Record<string, unknown>, value: unknown): string[] {
  const out: string[] = [];
  check(schema, value, '', out);
  return out.slice(0, MAX_FINDINGS);
}
