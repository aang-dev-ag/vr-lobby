/**
 * Finding a setting by what the player says or types: the search box of the config menu (configContent.ts).
 * The words are usually dictated, so they come as speech does: with capitals, a full stop, and "turn the …
 * off" around the one word that matters.
 */

/** What the search field is called where a text setting's key would be: no setting has a key without a dot. */
export const SEARCH = 'search';

/** What of a setting is searched. */
export interface Searched {
  key: string;
  label: string;
  help?: string | undefined;
  group: string;
  /** The name of its tab, and what else that tab is called. */
  section: string;
  /** Other words a player may call it by. */
  keywords?: string | undefined;
  /** The names of what it can be set to. */
  options?: readonly string[] | undefined;
}

/** Words of a request that say nothing about which setting is meant. */
const FILLER = new Set(
  'a an the my i im you your it its is are be to of for in at with and or but please want would like need can cant could wont dont doesnt isnt arent how do does why where which what there theres here this that find search go change set make get let keep keeps getting too very so just from settings setting option options menu'.split(' '),
);
/** Words that are often only how the request is put ("turn … off", "stop the …"), but name a setting too. */
const SOFT = new Set('turn switch on off up down out no not enable disable stop start show open put use feel me'.split(' '));
/** What such a word adds where it is found, against a word that has to be. */
const SOFT_SHARE = 0.5;
/** Asked for by what it can be set to ("teleport", "snap"): that is the setting meant. */
const NAMED_OPTION = 6;

/** How much a word counts by where it was found. */
const WEIGHT = { label: 12, keywords: 9, options: 9, group: 5, section: 4, help: 2, key: 1 } as const;
type Part = keyof typeof WEIGHT;
const PARTS = Object.keys(WEIGHT) as Part[];

/** Lower case, without accents, punctuation or a possessive ending, one space between words. */
export function plain(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    // "The AI's voice" is about the AI; "can't" stays one word.
    .replace(/[’']s\b/g, '')
    .replace(/[’']/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** A word without its ending, so that "voices" finds "voice" and "turning" finds "turn". */
function stem(word: string): string {
  if (word.length > 5 && word.endsWith('ing')) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
  return word;
}

const stems = (text: string | undefined): string[] => (text ? plain(text).split(' ').filter(Boolean).map(stem) : []);

/** The words of a request that have to be found, and those that only may be. */
export function queryWords(query: string): { needed: string[]; soft: string[] } {
  const words = plain(query).split(' ').filter(Boolean);
  const meant = words.filter((w) => !FILLER.has(w));
  const needed = meant.filter((w) => !SOFT.has(w)).map(stem);
  const soft = meant.filter((w) => SOFT.has(w)).map(stem);
  // "Turn on" alone is all there is to go by.
  return needed.length ? { needed, soft } : { needed: soft, soft: [] };
}

/** A word of the request is found by a word that begins with it: typing "vig" already finds the vignette. */
const found = (word: string, among: readonly string[]): 0 | 1 | 2 => {
  let best: 0 | 1 | 2 = 0;
  for (const have of among) {
    if (have === word) return 2;
    if (have.startsWith(word) || (word.length >= 4 && word.startsWith(have) && have.length >= 4)) best = 1;
  }
  return best;
};

function partsOf(s: Searched): Record<Part, string[]> {
  return {
    label: stems(s.label),
    keywords: stems(s.keywords),
    group: stems(s.group),
    section: stems(s.section),
    options: (s.options ?? []).flatMap(stems),
    help: stems(s.help),
    key: stems(s.key),
  };
}

/**
 * How well one word is found in a setting; 0 when it is not. `common`: many settings can be set to it
 * ("low", "off"), so it says little about which is meant.
 */
function wordScore(word: string, parts: Record<Part, string[]>, common = false): number {
  let best = 0;
  for (const part of PARTS) {
    const how = found(word, parts[part]);
    const weight = part === 'options' && common ? WEIGHT.help : WEIGHT[part];
    if (how) best = Math.max(best, weight * (how === 2 ? 1 : 0.7));
  }
  return best;
}

/** So many settings can be set to a word before it no longer tells them apart. */
const TELLING = 2;

/**
 * The settings that answer `query`, the best first. Every word that matters has to be found in a setting;
 * where no setting has them all (speech to text misheard one), those with the most of them are given.
 * An empty request finds nothing. Of two that answer as well, the one that comes first in `settings` is first.
 */
export function searchSettings<T extends Searched>(settings: readonly T[], query: string, limit = 12): T[] {
  const { needed, soft } = queryWords(query);
  if (needed.length === 0) return [];
  const whole = plain(query);
  const all = settings.map(partsOf);
  const common = new Set(needed.filter((word) => all.filter((parts) => parts.options.includes(word)).length > TELLING));
  const scored = settings.map((setting, order) => {
    const parts = all[order]!;
    const each = needed.map((word) => wordScore(word, parts, common.has(word)));
    const hits = each.filter((n) => n > 0).length;
    let score = each.reduce((sum, n) => sum + n, 0) + soft.reduce((sum, word) => sum + wordScore(word, parts) * SOFT_SHARE, 0);
    if (needed.some((word) => !common.has(word) && parts.options.includes(word))) score += NAMED_OPTION;
    const label = plain(setting.label);
    if (label === whole) score += 30;
    else if (label.startsWith(whole)) score += 10;
    // A short name that is all of what was asked for comes before a long one that contains it.
    score += hits / Math.max(parts.label.length, 1);
    return { setting, order, hits, score };
  });
  const most = Math.max(0, ...scored.map((s) => s.hits));
  if (most === 0) return [];
  return scored
    .filter((s) => s.hits === most)
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .slice(0, limit)
    .map((s) => s.setting);
}
