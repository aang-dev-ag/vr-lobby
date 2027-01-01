/** Surrogate-pair-safe single-line preview clipped to `max` code points. */
export function clipPreview(text: string, max = 34): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return `${chars.slice(0, Math.max(0, max - 1)).join('').trimEnd()}…`;
}
