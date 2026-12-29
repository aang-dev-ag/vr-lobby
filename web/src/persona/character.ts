/**
 * A persona's character: how it talks and behaves, as against what it is there to do. A persona has no field of its
 * own for it (docs/AGENT-LAYERS.md): it is the first paragraph of its instructions, so both bridges, the other
 * player's page and every approval question have it without knowing of it.
 */

/** How that paragraph begins. Instructions that do not begin so have no character. */
export const CHARACTER_OPENING = 'Your character, in everything you say: ';
/** As much as a player writes of their own. */
export const MAX_OWN_CHARACTER = 400;

export const CHARACTER_PRESETS = [
  { id: 'snarky', label: 'Snarky', text: 'You are snarky: dry and teasing, never cruel.' },
  { id: 'funny', label: 'Funny', text: 'You are funny: you find the joke in things and keep it short.' },
  { id: 'cheerful', label: 'Cheerful', text: 'You are cheerful and encouraging.' },
  { id: 'calm', label: 'Calm', text: 'You are calm and patient, and hurry nobody.' },
  { id: 'blunt', label: 'Blunt', text: 'You are blunt: you say what you think, without padding.' },
  { id: 'curious', label: 'Curious', text: 'You are curious: you ask about what you do not know.' },
] as const;

export interface Instructions {
  /** The ids of the ready-made traits, in the order of `CHARACTER_PRESETS`. */
  presets: string[];
  /** The character in the player's own words. */
  own: string;
  /** Everything else: what it is there to do. */
  task: string;
}

export function readInstructions(instructions: string): Instructions {
  if (!instructions.startsWith(CHARACTER_OPENING)) return { presets: [], own: '', task: instructions };
  const end = instructions.indexOf('\n\n');
  let own = instructions.slice(CHARACTER_OPENING.length, end < 0 ? undefined : end);
  const presets = CHARACTER_PRESETS.filter((p) => own.includes(p.text));
  for (const p of presets) own = own.replace(p.text, '');
  return { presets: presets.map((p) => p.id), own: own.replace(/ {2,}/g, ' ').trim(), task: end < 0 ? '' : instructions.slice(end + 2) };
}

export function writeInstructions({ presets, own, task }: Instructions): string {
  const traits = CHARACTER_PRESETS.filter((p) => presets.includes(p.id)).map((p) => p.text);
  // One paragraph: an empty line would end the character early.
  const said = [...traits, own.replace(/\n{2,}/g, '\n').trim()].filter(Boolean).join(' ');
  if (said === '') return task;
  return task === '' ? `${CHARACTER_OPENING}${said}` : `${CHARACTER_OPENING}${said}\n\n${task}`;
}
