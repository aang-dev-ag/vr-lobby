/** The Assistant's own page: what it shows, what a press asks for, and that every choice is its owner's alone. */
import { describe, expect, it, vi } from 'vitest';
import type { UiContent, UiElement } from '../../ui/elements.ts';
import type { PersonaV2 } from '../instances.ts';
import { personaPanel, loadAssistantPage } from '../view.ts';
import { assistantPage } from './assistant.ts';
import type { PanelActions, PanelModel } from './model.ts';

const assistant: PersonaV2 = {
  id: 'player-assistant', rev: 1, name: 'Assistant', instructions: 'The lobby’s own words.',
  agent: { owner: 'self', offer: 'claude', model: 'opus' }, room_tools: [], mcp: [], auto_approve: false,
};

const model = (over: Partial<PanelModel> = {}): PanelModel => ({
  screen: { at: 'edit', id: assistant.id }, me: 'me', friend: null, bridge: true,
  mine: { agents: [{ id: 'claude', name: 'Claude Code', models: ['opus', 'haiku'], efforts: ['low', 'high'] }, { id: 'codex', name: 'Codex', models: [] }], voices: [], mcp: [], room_tools: [] },
  theirs: { agents: [{ id: 'theirs', name: 'Their agent', models: [] }], voices: [], mcp: [], room_tools: [] },
  assistant, assistantUnasked: false, personas: [], running: [], putAway: [], memories: null, approvals: [], friendRunning: [], yours: null, theirChat: null, granted: [],
  field: null, say: '', lines: [], notice: '', inspection: null, activity: [], activityMore: false, wire: [], draft: { name: '', value: '' },
  ...over,
});

/** What a press asks for, and the same as the actions the page is given. */
const actions = () => {
  const asked = { edit: vi.fn(), setAutoApprove: vi.fn(), open: vi.fn(), start: vi.fn(), stop: vi.fn(), revoke: vi.fn() };
  return { asked, a: asked as unknown as PanelActions };
};

/** Every element of a window, the ones inside others too. */
const all = (elements: readonly UiElement[]): UiElement[] => elements.flatMap((e) => [e, ...('children' in e ? all(e.children) : [])]);
const pressable = (content: UiContent): Array<UiElement & { press?: () => void; title?: string; label?: string }> =>
  all(content.children).filter((e) => e.type === 'Item' || e.type === 'Button' || e.type === 'Toggle') as never;
const named = (content: UiContent, name: string) => pressable(content).find((e) => e.title === name || e.label === name)!;

describe('the Assistant’s page', () => {
  it('shows what it runs on, of this player’s own agents alone, with the chosen ones marked', () => {
    const page = assistantPage(model(), actions().a, assistant, { at: 'edit', id: assistant.id });
    const titles = pressable(page).map((e) => e.title ?? e.label);
    expect(titles).toEqual(['✓ Claude Code', 'Codex', 'Its usual model', '✓ opus', 'haiku', 'Its usual', 'low', 'high', 'Commands and files without asking']);
    expect(page.chips?.map((c) => c.label)).toEqual(['Runs on', 'Allowed', 'In the room']);
    // Its name, words and tools are not there to be changed.
    expect(all(page.children).some((e) => e.type === 'Field')).toBe(false);
  });

  it('keeps every choice to its owner: the friend who is shown the window cannot press one', () => {
    const page = assistantPage(model(), actions().a, assistant, { at: 'edit', id: assistant.id });
    expect(pressable(page).filter((e) => !e.ownerOnly)).toEqual([]);
  });

  it('asks for the agent, the model and the effort that are pressed, and nothing else of it', () => {
    const { a, asked } = actions();
    const page = assistantPage(model(), a, assistant, { at: 'edit', id: assistant.id });
    named(page, 'haiku').press!();
    named(page, 'high').press!();
    named(page, 'Its usual model').press!();
    named(page, 'Codex').press!();
    expect(asked.edit.mock.calls.map(([p]) => (p as PersonaV2).agent)).toEqual([
      { owner: 'self', offer: 'claude', model: 'haiku' },
      { owner: 'self', offer: 'claude', model: 'opus', effort: 'high' },
      { owner: 'self', offer: 'claude' },
      // Another agent has its own models.
      { owner: 'self', offer: 'codex' },
    ]);
  });

  it('switches “without asking” for the Assistant as it is now', () => {
    const { a, asked } = actions();
    const page = assistantPage(model({ assistantUnasked: true }), a, assistant, { at: 'edit', id: assistant.id });
    const toggle = named(page, 'Commands and files without asking') as Extract<UiElement, { type: 'Toggle' }>;
    expect(toggle.on).toBe(true);
    toggle.set!(false);
    expect(asked.setAutoApprove).toHaveBeenCalledWith({ persona_id: assistant.id, digest: '', peer: 'self' }, false);
  });

  it('lists its instances and what was allowed on tabs of their own', () => {
    const m = model({
      running: [{ id: assistant.id, name: 'Assistant', rev: 1, convo: 'c1' }],
      approvals: [{ persona_id: assistant.id, persona_name: 'Assistant', rev: 1, digest: 'd', peer: 'self', peer_name: 'you', session: false }],
    });
    const room = assistantPage(m, actions().a, assistant, { at: 'edit', id: assistant.id, tab: 'room' });
    expect(pressable(room).map((e) => e.title ?? e.label)).toContain('Put away');
    const allowed = assistantPage(m, actions().a, assistant, { at: 'edit', id: assistant.id, tab: 'allowed' });
    expect(pressable(allowed).map((e) => e.title ?? e.label)).toEqual(['Commands and files without asking', 'Take it back']);
  });

  it('is fetched when it is first opened, and the list stands in until then', async () => {
    await loadAssistantPage();
    expect(personaPanel(model(), actions().a).title).toBe('Persona: Assistant');
    expect(personaPanel(model({ assistant: null }), actions().a).title).toBe('Personas');
  });
});
