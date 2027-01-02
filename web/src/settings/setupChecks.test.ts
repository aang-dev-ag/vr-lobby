import { describe, expect, it, vi } from 'vitest';
import type { Service } from '../services/catalog.ts';
import type { UiElement } from '../ui/elements.ts';
import { configContent, configKey, type ConfigActions, type ConfigModel } from './configContent.ts';
import { setupView, type SetupFacts, type SetupView } from './setupChecks.ts';
import { GUIDES } from './setupGuides.ts';

const service = (kind: Service['kind'], name: string, more: Partial<Service> = {}): Service => ({ kind, side: 'mine', id: name, ref: `mine.${kind}.${name}`, name, shared: false, isDefault: true, ...more });
const WORKS: SetupFacts = {
  bridge: { paired: true, on: true, link: 'connected', told: true },
  helper: { known: true, ready: false, outdated: false, missing: false, note: '' },
  mic: 'sending',
  friend: { here: true, route: { path: 'internet', rttMs: 38.2 } },
  services: [service('agent', 'claude', { shared: true }), service('stt', 'whisper'), service('tts', 'kokoro')],
};
const NEW: SetupFacts = { ...WORKS, bridge: { paired: false, on: false, link: 'off', told: false }, helper: { ...WORKS.helper, known: false }, mic: 'none', friend: { here: false, route: null }, services: [] };

const titles = (view: SetupView) => view.groups.map((g) => `${g.title}: ${g.items.map((i) => i.name).join(', ')}`);
const item = (view: SetupView, id: string) => view.groups.flatMap((g) => g.items).find((i) => i.id === id);

describe('how the setup stands', () => {
  it('has nothing to do where everything works, and says how each part is', () => {
    const view = setupView(WORKS);
    expect(view).toMatchObject({ line: 'Nothing to do', calls: false, intro: 'Everything works.' });
    expect(titles(view)).toEqual(['Your PC: Bridge, Windows helper, Microphone', 'What your personas use: Agent, Speech to text, Voices', 'Your friend: Connection, Lent to each other']);
    expect(item(view, 'connection')?.state).toBe('Direct, 38 ms');
    expect(item(view, 'lent')?.state).toBe('You lend 1, they lend none');
    expect(item(view, 'agent')).toMatchObject({ state: 'claude', button: { label: 'Change', act: 'services:agent' } });
  });

  it('puts what wants the player first, and out of its usual place', () => {
    const view = setupView({ ...WORKS, helper: { ...WORKS.helper, ready: true, outdated: true } });
    expect(view).toMatchObject({ line: 'To do: Windows helper', calls: true, intro: '1 thing to do. Everything else works.' });
    expect(titles(view).slice(0, 2)).toEqual(['To do: Windows helper', 'Your PC: Bridge, Microphone']);
    expect(item(view, 'helper')).toMatchObject({ tone: 'warn', button: { label: 'Update', act: 'helper' } });
  });

  it('numbers the steps of somebody new in the order they are done in', () => {
    const view = setupView(NEW);
    expect(titles(view)).toEqual(['To do: 1. Bridge, 2. Pair it, 3. Agent, 4. Windows helper', 'Optional: Microphone, Speech to text, Voices, Connection']);
    expect(view.calls).toBe(true);
    expect(item(view, 'agent')?.state).toBe('Waits for the bridge');
  });

  it('tells a bridge that is switched off from one that does not answer or refuses', () => {
    const bridge = (more: Partial<SetupFacts['bridge']>) => setupView({ ...WORKS, services: [], bridge: { ...WORKS.bridge, told: false, ...more } });
    expect(bridge({ on: false, link: 'off' })).toMatchObject({ calls: false });
    expect(item(bridge({ on: false, link: 'off' }), 'bridge')?.button?.act).toBe('bridge_on');
    expect(item(bridge({ link: 'unreachable' }), 'bridge')).toMatchObject({ tone: 'bad', button: { act: 'guide:start' } });
    expect(item(bridge({ link: 'unauthorized' }), 'bridge')?.button?.act).toBe('pair');
    // Of what waits for it nothing is asked.
    expect(bridge({ link: 'unreachable' }).line).toBe('To do: Bridge');
  });

  it('says how to add what the bridge’s file lacks, of which only an agent is needed', () => {
    const view = setupView({ ...WORKS, services: [] });
    expect(titles(view)[0]).toBe('To do: Agent');
    expect(item(view, 'stt')).toMatchObject({ tone: 'muted', state: 'Not in your bridge’s file', button: { act: 'guide:stt' } });
  });

  it('counts what the friend lends as there', () => {
    const view = setupView({ ...WORKS, services: [service('agent', 'theirs', { side: 'friend' })] });
    expect(item(view, 'agent')).toMatchObject({ state: 'theirs, lent to you', tone: 'good' });
    expect(view.calls).toBe(false);
  });
});

describe('the Setup tab', () => {
  const actions = () => ({ setup: vi.fn(), service: vi.fn(), read: vi.fn(), edit: vi.fn(), select: vi.fn(), clear: vi.fn(), done: vi.fn() });
  const pairing = { key: 'pc.pairing', section: 'setup', group: 'Bridge', label: 'Bridge pairing link', keywords: '', kind: 'text', max: 99, secret: true, get: () => '', set: () => {} } as const;
  const model = (facts: SetupFacts, more: Partial<ConfigModel> = {}): ConfigModel => ({ services: { list: facts.services, open: null, friend: null }, setup: setupView(facts), layout: { wrist: 'quick' }, section: 'setup', settings: [pairing], editing: null, problem: '', note: '', query: '', ...more });
  const all = (els: readonly UiElement[]): UiElement[] => els.flatMap((e) => [e, ...('children' in e ? all(e.children) : [])]);
  const shown = (m: ConfigModel, a = actions()) => all(configContent(m, a as unknown as ConfigActions).children);
  const press = (els: UiElement[], label: string) => els.flatMap((e) => (e.type === 'Button' && e.label === label ? [e] : []))[0]!.press!();

  it('asks for what each button does', () => {
    const a = actions();
    press(shown(model(NEW), a), 'Get it');
    press(shown(model(NEW), a), 'Check again');
    expect(a.setup.mock.calls).toEqual([['guide:bridge'], ['check']]);
  });

  it('has the field for the pairing link only once it is asked for, and once', () => {
    expect(shown(model(NEW)).filter((e) => e.type === 'Field')).toHaveLength(0);
    const editing = { key: 'pc.pairing', value: '', selection: [0, 0] as const };
    expect(shown(model(NEW, { editing })).filter((e) => e.type === 'Field')).toHaveLength(1);
  });

  it('shows a guide, and a list of services, in place of the rows, each with a way back', () => {
    for (const open of [...Object.keys(GUIDES).map((id) => `guide:${id}`), 'all', 'agent']) {
      const a = actions();
      press(shown(model(WORKS, { services: { list: WORKS.services, open, friend: null } }), a), '‹ Back to Setup');
      expect(a.service).toHaveBeenCalledWith(null);
    }
    const one = shown(model(WORKS, { services: { list: WORKS.services, open: 'agent', friend: null } }));
    expect(one.flatMap((e) => (e.type === 'Item' ? [e.title] : []))).toEqual(['claude']);
  });

  it('is drawn again when something of it changed', () => {
    expect(configKey(model(WORKS))).not.toBe(configKey(model({ ...WORKS, mic: 'muted' })));
  });
});
