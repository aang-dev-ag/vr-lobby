/**
 * Words that voices say wrong, spelled so that they say them right (pronunciations.json). Only the voice gets the
 * spelling: what is shown in writing stays as the agent wrote it.
 *
 * A rule is for a whole word, in capitals or not unless it is `case_sensitive`. No way of speaking here takes
 * phonemes, so `say` is what is sent, and `ipa` is the sound it was chosen for: compare it with what
 * `espeak-ng -q -v en-us --ipa "<say>"` prints.
 */
import list from './pronunciations.json';

export interface Pronunciation {
  match: string;
  say: string;
  ipa?: string;
  case_sensitive?: boolean;
}

export function pronouncer(rules: readonly Pronunciation[]): (text: string) => string {
  if (!rules.length) return (text) => text;
  const exact = new Map<string, string>();
  const anyCase = new Map<string, string>();
  for (const { match, say, case_sensitive } of rules) {
    if (case_sensitive) exact.set(match, say);
    else anyCase.set(match.toLowerCase(), say);
  }
  // The longest first, and all in one go: what one rule put there is not changed by another.
  const words = rules
    .map(({ match }) => match)
    .sort((a, b) => b.length - a.length)
    .map((match) => match.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'));
  const found = new RegExp(`(?<![\\p{L}\\p{N}])(?:${words.join('|')})(?![\\p{L}\\p{N}])`, 'giu');
  return (text) => text.replace(found, (word) => exact.get(word) ?? anyCase.get(word.toLowerCase()) ?? word);
}

export const pronounce = pronouncer(list.rules);
