import { describe, expect, it, vi } from 'vitest';
import type { UiElement } from '../ui/elements.ts';
import { roughMeasure } from '../ui/fonts.ts';
import { layoutElements } from '../ui/layout.ts';
import { configContent, configKey, type ConfigActions, type ConfigModel } from './configContent.ts';
import type { Setting } from './registry.ts';
import { SEARCH } from './search.ts';

const state = { vignette: 'off', mic: false };
const SETTINGS: Setting[] = [
  { key: 'sound.microphone', section: 'sound', group: 'Your voice', label: 'Your microphone', keywords: 'mic mute', kind: 'toggle', get: () => state.mic, set: (on) => (state.mic = on) },
  { key: 'comfort.vignette', section: 'moving', group: 'Comfort', label: 'Darken edges while moving', keywords: 'vignette sick', kind: 'choice', options: () => [{ value: 'off', name: 'Off' }, { value: 'light', name: 'Light' }], get: () => state.vignette, set: (v) => (state.vignette = v) },
  { key: 'speech.stt', section: 'setup', group: 'In use', label: 'Speech to text', hidden: true, kind: 'toggle', get: () => true, set: () => {} },
];

const actions = (): ConfigActions => ({ section: vi.fn(), write: vi.fn(), edit: vi.fn(), search: vi.fn(), select: vi.fn(), clear: vi.fn(), done: vi.fn(), service: vi.fn(), sub: vi.fn(), setup: vi.fn(), read: vi.fn() });
const model = (more: Partial<ConfigModel> = {}): ConfigModel => ({ services: { list: [], open: null, friend: null }, layout: { wrist: 'quick' }, section: 'sound', settings: SETTINGS, editing: null, problem: '', note: '', query: '', ...more });

/** Every text in the content, in order. */
function words(elements: readonly UiElement[]): string[] {
  return elements.flatMap((el): string[] => {
    const own = 'text' in el && typeof el.text === 'string' ? [el.text] : 'title' in el && typeof el.title === 'string' ? [el.title] : [];
    return [...own, ...('children' in el ? words(el.children as readonly UiElement[]) : [])];
  });
}

describe('the config menu', () => {
  it('has the search field over its tabs, and one tab’s settings under them', () => {
    const press = actions();
    const content = configContent(model(), press);
    const field = content.header![0]!;
    expect(field).toMatchObject({ type: 'Field', key: SEARCH, active: false, value: '' });
    if (field.type === 'Field') field.press?.();
    expect(press.search).toHaveBeenCalled();
    expect(content.chips!.filter((c) => c.on).map((c) => c.label)).toEqual(['Sound']);
    expect(words(content.children)).toEqual(['Your voice', 'Your microphone']);
  });

  it('shows what a search found in every tab, each with where it is, and no tab as the one shown', () => {
    const content = configContent(model({ query: 'I feel sick.' }), actions());
    expect(content.chips!.some((c) => c.on)).toBe(false);
    expect(words(content.children)).toEqual(['1 setting found', 'Darken edges while moving', 'Moving › Comfort']);
    expect(words(configContent(model({ query: 'xyzzy' }), actions()).children)[0]).toBe('Nothing found for “xyzzy”');
  });

  it('never shows or finds what is for agents only', () => {
    expect(words(configContent(model({ section: 'setup' }), actions()).children)).not.toContain('Speech to text');
    expect(words(configContent(model({ query: 'speech to text' }), actions()).children)).not.toContain('Speech to text');
  });

  it('is drawn again when what is searched for changes, or what it found', () => {
    const before = configKey(model({ query: 'vignette' }));
    expect(configKey(model({ query: 'vignette' }))).toBe(before);
    expect(configKey(model({ query: 'mic' }))).not.toBe(before);
    state.vignette = 'light';
    expect(configKey(model({ query: 'vignette' }))).not.toBe(before);
  });
});

describe('the settings in a window of another size', () => {
  const two: Setting[] = [
    { key: 'sound.microphone', section: 'sound', group: 'Your voice', label: 'Your microphone', kind: 'toggle', get: () => true, set: () => {} },
    { key: 'sound.restart', section: 'sound', group: 'When sound goes wrong', label: 'Restart sound', kind: 'action', button: () => 'Restart', run: () => {} },
  ];
  /** Where the name of each setting and its control are, in a window with `width` of room for its content. */
  const places = (width: number) => {
    const layout = layoutElements(configContent(model({ settings: two }), actions()).children, width, roughMeasure);
    const name = (text: string) => layout.ops.find((op) => op.op === 'text' && op.text === text) as { x: number; y: number };
    const [mic, restart] = layout.hits.filter((h) => h.press);
    return { mic: mic!, restart: restart!, micName: name('Your microphone'), restartName: name('Restart sound') };
  };

  it('has each control beside its name, and the groups one under the other, as it opens', () => {
    const { mic, restart, micName, restartName } = places(1528);
    expect(mic.x).toBeGreaterThan(micName.x + 500);
    expect(Math.abs(mic.y - micName.y)).toBeLessThan(60);
    expect(restart.y).toBeGreaterThan(mic.y + mic.h);
    expect(restartName.x).toBe(micName.x);
  });

  it('puts each control under its name where the window is narrow', () => {
    const { mic, restart, micName } = places(800);
    expect(mic.y).toBeGreaterThan(micName.y + 30);
    expect(mic.x + mic.w).toBeLessThanOrEqual(800);
    expect(restart.x + restart.w).toBeLessThanOrEqual(800);
    expect(restart.y).toBeGreaterThan(mic.y + mic.h);
  });

  it('puts the groups side by side where the window is wide', () => {
    const { mic, restart, micName, restartName } = places(2328);
    expect(restartName.x).toBeGreaterThan(micName.x + 1000);
    expect(restartName.y).toBe(micName.y);
    expect(mic.x + mic.w).toBeLessThan(restartName.x);
    expect(restart.x + restart.w).toBeLessThanOrEqual(2328);
  });
});
