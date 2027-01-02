import { describe, expect, it } from 'vitest';
import known from './knownVoices.json';
import { describeVoice, groupVoices, voiceSummary } from './describe.ts';

/** The voices of the bridge this was first built for. A test's example, not the source of truth: any bridge lists its own. */
const THIRTEEN = [
  'en_US-lessac-medium',
  'en_US-amy-medium',
  'en_US-kristin-medium',
  'en_US-hfc_female-medium',
  'en_US-ryan-medium',
  'en_US-john-medium',
  'en_US-hfc_male-medium',
  'en_GB-cori-medium',
  'en_GB-southern_english_female-low',
  'en_GB-alan-medium',
  'en_GB-northern_english_male-medium',
  'en_GB-alba-medium',
  'en_GB-jenny_dioco-medium',
];

const names = (ids: readonly string[], filter?: 'female' | 'male') => groupVoices(ids, filter).map((g) => [g.accent, g.voices.map((v) => v.label)]);

describe('what a voice name says', () => {
  it('reads accent and gender off Piper names and the table', () => {
    expect(describeVoice('en_GB-northern_english_male-medium')).toEqual({ id: 'en_GB-northern_english_male-medium', label: 'Northern English Male', accent: 'Northern English', gender: 'male', quality: 'medium' });
    expect(describeVoice('en_GB-alba-medium')).toMatchObject({ label: 'Alba', accent: 'Scottish', gender: 'female' });
    expect(describeVoice('en_GB-jenny_dioco-medium')).toMatchObject({ label: 'Jenny Dioco', accent: 'Irish', gender: 'female' });
    expect(describeVoice('en_US-hfc_female-medium')).toMatchObject({ accent: 'American', gender: 'female' });
    expect(describeVoice('en_GB-southern_english_female-low')).toMatchObject({ accent: 'Southern English', gender: 'female', quality: 'low' });
    expect(describeVoice('en_US-ryan-high')).toMatchObject({ label: 'Ryan', gender: 'male', quality: 'high' });
  });

  it('does not guess: what no source says is not marked', () => {
    expect(describeVoice('en_US-amy-medium').gender).toBeNull();
    expect(describeVoice('en_GB-alan-medium').gender).toBeNull();
    expect(describeVoice('de_DE-thorsten-medium')).toMatchObject({ label: 'Thorsten', accent: 'German (Germany)', gender: null });
    expect(describeVoice('joe')).toMatchObject({ label: 'Joe', accent: 'Other', gender: null });
    expect(voiceSummary(describeVoice('en_US-amy-medium'))).toBe('American · not marked female or male');
    // `female` holds the letters of `male`: only the whole word counts.
    expect(describeVoice('xx_female_1').gender).toBe('female');
  });

  it('reads Kokoro names too', () => {
    expect(describeVoice('bm_george')).toMatchObject({ label: 'George', accent: 'British', gender: 'male' });
    expect(describeVoice('af_heart')).toMatchObject({ label: 'Heart', accent: 'American', gender: 'female' });
  });

  it('groups by accent, with the switch hiding only what is marked as the other', () => {
    expect(names(THIRTEEN)).toEqual([
      ['American', ['Lessac', 'Amy', 'Kristin', 'Hfc Female', 'Ryan', 'John', 'Hfc Male']],
      ['British', ['Cori', 'Alan']],
      ['Southern English', ['Southern English Female']],
      ['Northern English', ['Northern English Male']],
      ['Scottish', ['Alba']],
      ['Irish', ['Jenny Dioco']],
    ]);
    expect(names(THIRTEEN, 'male')).toEqual([
      ['American', ['Amy', 'Ryan', 'John', 'Hfc Male']],
      ['British', ['Alan']],
      ['Northern English', ['Northern English Male']],
    ]);
    expect(names(THIRTEEN, 'female')).toEqual([
      ['American', ['Lessac', 'Amy', 'Kristin', 'Hfc Female']],
      ['British', ['Cori', 'Alan']],
      ['Southern English', ['Southern English Female']],
      ['Scottish', ['Alba']],
      ['Irish', ['Jenny Dioco']],
    ]);
    expect(names(['zz', 'en_US-amy-medium', 'de_DE-thorsten-medium', 'zz'])).toEqual([['American', ['Amy']], ['German (Germany)', ['Thorsten']], ['Other', ['Zz']]]);
  });

  it('keeps a source beside every entry of the table', () => {
    for (const [name, entry] of Object.entries(known.piper)) {
      expect(name).toMatch(/^[a-z]{2,3}_[A-Z]{2}-[A-Za-z0-9_]+$/);
      expect(['female', 'male']).toContain(entry.gender);
      expect(entry.source.length).toBeGreaterThan(10);
    }
  });
});
