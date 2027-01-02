/** What `JSON.parse` may give. */
export type Json = Record<string, unknown>;

/** An object with fields, and not a list. */
export const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
