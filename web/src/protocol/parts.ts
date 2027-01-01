/**
 * What the contracts are written with: the two pages' messages (here), the agent world's (world/wire/) and the
 * agents' panels. Each message is described once, as a schema: its type, its check and its entry in a schema file
 * under protocol/ come from that (protocol/README.md says how a field is added). Agents read the error of what they
 * sent, so each part says what it must be.
 */
import * as z from 'zod/mini';

/** May be left out, and is then not there at all. */
export const maybe = z.exactOptional;

/** How a value is named in an error. */
export function show(v: unknown): string {
  if (typeof v === 'string') return JSON.stringify(v.length > 60 ? `${v.slice(0, 60)}…` : v);
  if (Array.isArray(v)) return 'a list';
  return typeof v === 'object' && v !== null ? 'an object' : String(v);
}

/** The error of a part: what it must be, and what it was. */
export const must = (be: string) => ({
  error: ({ input }: { input?: unknown }) => (input === undefined ? `missing; must be ${be}` : `must be ${be}, got ${show(input)}`),
});

export function within(min: number, max: number) {
  const error = must(`a number from ${min} to ${max}`);
  return z.number(error).check(z.gte(min, error), z.lte(max, error));
}

export function wholeWithin(min: number, max: number) {
  const error = must(`a whole number from ${min} to ${max}`);
  return z.int(error).check(z.gte(min, error), z.lte(max, error));
}

export const tooLong = (chars: number) => ({
  error: ({ input }: { input?: unknown }) => `is ${(input as string).length} characters; at most ${chars} are allowed`,
});

export function textUpTo(chars: number) {
  return z.string(must(`a text of at most ${chars} characters`)).check(z.maxLength(chars, tooLong(chars)));
}

export function matching(pattern: RegExp, be = `a text like ${pattern.source}`) {
  const error = must(be);
  return z.string(error).check(z.regex(pattern, error));
}

export const flag = z.boolean(must('true or false'));
/** True, or left out. */
export const onlyTrue = z.literal(true, 'must be true where it is given');
export const oneOf = <const T extends readonly string[]>(values: T) => z.enum(values, must(`one of ${values.join(', ')}`));

export function listOf<T extends z.ZodMiniType>(item: T, max: number, of: string) {
  return z.array(item, must(`a list of at most ${max} ${of}`)).check(
    z.maxLength(max, { error: ({ input }) => `has ${(input as unknown[]).length} ${of}; at most ${max} are allowed` }),
  );
}

/** An object of exactly these fields: a name that is not known is an error, for it is most often a slip. */
export function exactly<T extends z.core.$ZodShape>(shape: T) {
  return z.strictObject(shape, {
    error: (issue) =>
      issue.code === 'unrecognized_keys'
        ? `unknown field ${issue.keys.map(show).join(', ')}; allowed: ${Object.keys(shape).join(', ')}`
        : must('an object').error(issue),
  });
}

/** `[x, y, z]`, each within ±`limit`. */
export function vec3(limit: number) {
  const axis = within(-limit, limit);
  return z.tuple([axis, axis, axis], must('a list of 3 numbers [x, y, z]'));
}

/** Something longer than one message may be, sent in `parts`; `part` counts from 0. */
export const partOf = (most: number) => ({ part: wholeWithin(0, most - 1), parts: wholeWithin(1, most) });
export const oneOfParts = z.refine<{ part: number; parts: number }>(({ part, parts }) => part < parts, { path: ['part'], error: 'must be less than "parts"' });

/** Who it is about, by their number: 0 is the host. */
export const peerId = wholeWithin(0, 255);
export const platform = z.enum(['web', 'steam-frame']);
/** The id of a shared screen. */
export const screenId = matching(/^[A-Za-z0-9_-]{1,40}$/);

export type Platform = z.infer<typeof platform>;
