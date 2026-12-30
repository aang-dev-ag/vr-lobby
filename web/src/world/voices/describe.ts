/**
 * What a voice's name says of it: the accent and whether a woman or a man speaks. The bridge knows
 * voices by name only, so this is read off the name (Piper's `en_GB-alan-medium`, Kokoro's
 * `bf_emma`) and, for what a name does not say, looked up in knownVoices.json. Nothing is guessed:
 * a voice of which neither says it is `null` here, and is shown under both Female and Male.
 */
import known from './knownVoices.json';

export type Gender = 'female' | 'male';

export interface VoiceInfo {
  /** The name the bridge knows it by. */
  id: string;
  /** What it is called in a list: `Alan`, `Northern English Male`. */
  label: string;
  /** The group it is listed under: `British`, `American`, `German (Germany)`, or `Other`. */
  accent: string;
  gender: Gender | null;
  /** `medium`, `low`: Piper's word for how good it sounds; '' where the name has none. */
  quality: string;
}

export const OTHER_ACCENT = 'Other';

interface Known {
  gender?: string;
  accent?: string;
}

const KNOWN_PIPER: Readonly<Record<string, Known>> = known.piper;

/** English by where it is spoken, as players say it. Other languages are named by `Intl`. */
const ENGLISH: Readonly<Record<string, string>> = { US: 'American', GB: 'British', AU: 'Australian', IN: 'Indian', IE: 'Irish', CA: 'Canadian', NZ: 'New Zealand', ZA: 'South African' };

/** Accents a Piper name spells out, which are narrower than its language's. */
const NAMED_ACCENTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/(^|_)northern_english(_|$)/, 'Northern English'],
  [/(^|_)southern_english(_|$)/, 'Southern English'],
  [/(^|_)scottish(_|$)/, 'Scottish'],
  [/(^|_)irish(_|$)/, 'Irish'],
  [/(^|_)welsh(_|$)/, 'Welsh'],
];

/** Kokoro's first letter: the language and where it is spoken. */
const KOKORO: Readonly<Record<string, string>> = { a: 'American', b: 'British', e: 'Spanish', f: 'French', h: 'Hindi', i: 'Italian', j: 'Japanese', p: 'Portuguese (Brazil)', z: 'Chinese' };

const PIPER = /^([a-z]{2,3})_([A-Z]{2})-([A-Za-z0-9_]+?)(?:-(x_low|low|medium|high))?$/;
const KOKORO_NAME = /^([abefhijpz])([fm])_([a-z0-9]+)$/;

const words = (name: string): string =>
  name
    .split(/[_-]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');

function displayName(type: 'language' | 'region', code: string): string | null {
  try {
    const name = new Intl.DisplayNames(['en'], { type }).of(code);
    return name && name !== code ? name : null;
  } catch {
    return null;
  }
}

function accentOfLocale(language: string, region: string): string {
  if (language === 'en') return ENGLISH[region] ?? `English (${displayName('region', region) ?? region})`;
  const tongue = displayName('language', language);
  if (!tongue) return OTHER_ACCENT;
  const where = displayName('region', region);
  return where ? `${tongue} (${where})` : tongue;
}

/** `female` or `male` where the name has the word by itself: `hfc_female`, `northern_english_male`. */
function genderInName(name: string): Gender | null {
  const parts = name.toLowerCase().split(/[_-]+/);
  if (parts.includes('female')) return 'female';
  if (parts.includes('male')) return 'male';
  return null;
}

const asGender = (value: string | undefined): Gender | null => (value === 'female' || value === 'male' ? value : null);

export function describeVoice(id: string): VoiceInfo {
  const piper = PIPER.exec(id);
  if (piper) {
    const [, language, region, name, quality] = piper as unknown as [string, string, string, string, string | undefined];
    const listed = KNOWN_PIPER[`${language}_${region}-${name}`];
    const spelled = NAMED_ACCENTS.find(([pattern]) => pattern.test(name.toLowerCase()))?.[1];
    return {
      id,
      label: words(name),
      accent: listed?.accent ?? spelled ?? accentOfLocale(language, region),
      gender: genderInName(name) ?? asGender(listed?.gender),
      quality: quality ?? '',
    };
  }
  const kokoro = KOKORO_NAME.exec(id);
  if (kokoro) {
    const [, where, who, name] = kokoro as unknown as [string, string, string, string];
    return { id, label: words(name), accent: KOKORO[where] ?? OTHER_ACCENT, gender: who === 'f' ? 'female' : 'male', quality: '' };
  }
  return { id, label: words(id) || id, accent: OTHER_ACCENT, gender: genderInName(id), quality: '' };
}

export type GenderFilter = 'all' | Gender;

/** The order accents are listed in: these first, the rest by the alphabet, `Other` last. */
const ACCENT_ORDER = ['American', 'British', 'Southern English', 'Northern English', 'Scottish', 'Irish', 'Welsh', 'Australian'];

export interface VoiceGroup {
  accent: string;
  voices: VoiceInfo[];
}

/**
 * The voices by accent. With `Female` or `Male`, those of the other are left out; one that is not
 * marked stays under both, so that no voice can be lost behind the switch.
 */
export function groupVoices(ids: readonly string[], filter: GenderFilter = 'all'): VoiceGroup[] {
  const groups = new Map<string, VoiceInfo[]>();
  for (const id of new Set(ids)) {
    const info = describeVoice(id);
    if (filter !== 'all' && info.gender !== null && info.gender !== filter) continue;
    const group = groups.get(info.accent);
    if (group) group.push(info);
    else groups.set(info.accent, [info]);
  }
  const rank = (accent: string): number => {
    if (accent === OTHER_ACCENT) return ACCENT_ORDER.length + 1;
    const at = ACCENT_ORDER.indexOf(accent);
    return at < 0 ? ACCENT_ORDER.length : at;
  };
  return [...groups]
    .map(([accent, voices]) => ({ accent, voices }))
    .sort((a, b) => rank(a.accent) - rank(b.accent) || a.accent.localeCompare(b.accent));
}

/** In a few words: `British · male`, `American · not marked female or male`. */
export function voiceSummary(info: VoiceInfo): string {
  return `${info.accent} · ${info.gender ?? 'not marked female or male'}`;
}
