/**
 * Curated body colours for persona instances (docs/AGENT-LAYERS.md §3, step 7).
 * Kept separate from the owner's collar/ring hue so ownership stays unambiguous.
 */

export const PERSONA_COLOR_RE = /^#[0-9a-f]{6}$/i;

export interface PersonaColorSwatch {
  hex: string;
  label: string;
}

export const PERSONA_COLORS: readonly PersonaColorSwatch[] = [
  { hex: '#4cc9f0', label: 'Cyan' },
  { hex: '#2ec4b6', label: 'Teal' },
  { hex: '#52d17a', label: 'Emerald' },
  { hex: '#ffd166', label: 'Gold' },
  { hex: '#f4a261', label: 'Amber' },
  { hex: '#ff6b6b', label: 'Coral' },
  { hex: '#f472b6', label: 'Rose' },
  { hex: '#818cf8', label: 'Indigo' },
];

/** Lower-case `#rrggbb`, or `undefined` when absent or invalid. */
export function normalizePersonaColor(value: unknown): string | undefined {
  if (typeof value !== 'string' || !PERSONA_COLOR_RE.test(value)) return undefined;
  return value.toLowerCase();
}
