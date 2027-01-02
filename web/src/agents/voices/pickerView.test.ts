import { describe, expect, it, vi } from 'vitest';
import type { UiElement } from '../../ui/elements.ts';
import { voicePickerContent, type PickerActions, type PickerModel } from './pickerView.ts';

const actions = (): PickerActions => ({ hear: vi.fn(), keep: vi.fn(), filter: vi.fn(), screen: vi.fn(), target: vi.fn(), setVoices: vi.fn() });
const model = (over: Partial<PickerModel> = {}): PickerModel => ({
  link: 'ready',
  voices: ['en_US-lessac-medium', 'en_US-ryan-medium', 'en_GB-alan-medium', 'en_GB-alba-medium'],
  usual: 'en_US-lessac-medium',
  bodies: [{ puppet: 'p1', home: 'convo:a', name: 'Scout' }],
  target: 'p1',
  current: null,
  heard: undefined,
  sample: '',
  filter: 'all',
  screen: 'voices',
  voicesOn: true,
  problem: '',
  ...over,
});

const flat = (elements: readonly UiElement[]): UiElement[] => elements.flatMap((e) => ('children' in e ? [e, ...flat(e.children)] : [e]));
const titles = (elements: readonly UiElement[]): string[] => flat(elements).flatMap((e) => (e.type === 'Item' ? [e.title] : []));
const texts = (elements: readonly UiElement[]): string => flat(elements).flatMap((e) => (e.type === 'Text' || e.type === 'Label' ? [e.text] : e.type === 'Button' ? [e.label] : [])).join('\n');
const item = (elements: readonly UiElement[], title: string) => flat(elements).find((e): e is Extract<UiElement, { type: 'Item' }> => e.type === 'Item' && e.title.endsWith(title))!;

describe('the Voices window', () => {
  it('lists the bridge’s voices by accent, and a press is heard before it is kept', () => {
    const a = actions();
    const content = voicePickerContent(model(), a);
    expect(content.subtitle).toBe('For Scout');
    expect(titles(content.children)).toEqual(['✓ Usual voice', 'Lessac', 'Ryan', 'Alan', 'Alba']);
    expect(texts(content.children)).toContain('American\nBritish\nScottish');
    item(content.children, 'Alan').press!();
    expect(a.hear).toHaveBeenCalledWith('en_GB-alan-medium');
    expect(texts(content.footer!)).toContain('Scout speaks in the usual voice, Lessac');
    // Heard and not kept yet: one button keeps it.
    const heard = voicePickerContent(model({ heard: 'en_GB-alan-medium', sample: 'Playing from Scout.' }), a);
    expect(titles(heard.children)).toContain('▶ Alan');
    const keep = flat(heard.footer!).find((e): e is Extract<UiElement, { type: 'Button' }> => e.type === 'Button')!;
    expect(keep.label).toBe('Keep Alan (British) for Scout');
    keep.press!();
    expect(a.keep).toHaveBeenCalled();
    const kept = voicePickerContent(model({ heard: 'en_GB-alan-medium', current: 'en_GB-alan-medium' }), a);
    expect(titles(kept.children)).toContain('✓ ▶ Alan');
    expect(flat(kept.footer!).some((e) => e.type === 'Button')).toBe(false);
  });

  it('filters by Female and Male, keeping what is not marked', () => {
    const a = actions();
    expect(titles(voicePickerContent(model({ filter: 'male' }), a).children)).toEqual(['✓ Usual voice', 'Ryan', 'Alan']);
    expect(titles(voicePickerContent(model({ filter: 'female' }), a).children)).toEqual(['✓ Usual voice', 'Lessac', 'Alan', 'Alba']);
    const row = flat(voicePickerContent(model(), a).children).filter((e): e is Extract<UiElement, { type: 'Button' }> => e.type === 'Button');
    expect(row.map((b) => [b.label, b.on])).toEqual([['All', true], ['Female', false], ['Male', false]]);
    row[2]!.press!();
    expect(a.filter).toHaveBeenCalledWith('male');
  });

  it('says plainly when there is nothing to choose, and offers no press then', () => {
    const a = actions();
    for (const [link, part] of [['off', 'not connected'], ['old', 'has to update'], ['none', 'no voices to choose from'], ['personas', 'Personas'], ['asking', 'Asking']] as const) {
      const content = voicePickerContent(model({ link, voices: link === 'old' ? ['en_GB-alan-medium'] : [] }), a);
      expect(texts(content.children)).toContain(part);
      expect(flat(content.children).filter((e) => e.type === 'Item').every((e) => e.type === 'Item' && e.press === undefined)).toBe(true);
      expect(content.footer).toEqual([]);
    }
    // An old bridge's voices are shown to read.
    expect(titles(voicePickerContent(model({ link: 'old', voices: ['en_GB-alan-medium'] }), a).children)).toEqual(['Alan']);
    expect(texts(voicePickerContent(model({ bodies: [], target: null }), a).children)).toContain('None of your agents');
    expect(texts(voicePickerContent(model({ voices: [] }), a).children)).toContain('lists no voices');
    expect(texts(voicePickerContent(model({ problem: 'there is no voice "x"' }), a).children)).toContain('there is no voice "x"');
  });

  it('says that voices are muted and leaves turning them on to the player', () => {
    const a = actions();
    const content = voicePickerContent(model({ voicesOn: false }), a);
    expect(texts(content.children)).toContain('muted for you');
    const toggle = flat(content.children).find((e): e is Extract<UiElement, { type: 'Toggle' }> => e.type === 'Toggle')!;
    expect(toggle.on).toBe(false);
    toggle.set!(true);
    expect(a.setVoices).toHaveBeenCalledWith(true);
    expect(flat(voicePickerContent(model(), a).children).some((e) => e.type === 'Toggle')).toBe(false);
  });

  it('lets the player choose whose voice it is when several agents stand in the room', () => {
    const a = actions();
    const bodies = [{ puppet: 'p1', home: 'convo:a', name: 'Scout' }, { puppet: 'p2', home: 'agent:B', name: 'Builder' }];
    const content = voicePickerContent(model({ bodies }), a);
    item(content.children, 'For Scout').press!();
    expect(a.screen).toHaveBeenCalledWith('who');
    const list = voicePickerContent(model({ bodies, screen: 'who' }), a);
    expect(titles(list.children)).toEqual(['✓ Scout', 'Builder']);
    item(list.children, 'Builder').press!();
    expect(a.target).toHaveBeenCalledWith('p2');
  });
});
