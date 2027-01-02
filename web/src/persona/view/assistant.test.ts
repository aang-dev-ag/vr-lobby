/** The Assistant's own page: what it shows, what a press asks for, and that every choice is its owner's alone. */
import { describe, expect, it, vi } from 'vitest';
import { permissionChoice } from '../../agentUi/permissionModes.ts';
import type { UiContent, UiElement } from '../../ui/elements.ts';
import type { Persona } from '../messages.ts';
import { personaPanel, loadAssistantPage } from '../view.ts';
import { assistantPage } from './assistant.ts';
import type { PanelActions, PanelModel } from './model.ts';

const assistant: Persona = {
  id: 'player-assistant', rev: 1, name: 'Assistant', instructions: 'The lobby’s own words.',
  agent: { owner: 'self', offer: 'claude', model: 'opus' }, room_tools: [], mcp: [],
};

const MODES = [permissionChoice('default', 'Manual'), permissionChoice('acceptEdits', 'Accept edits'), permissionChoice('auto', 'Auto')];

const model = (over: Partial<PanelModel> = {}): PanelModel => ({
  screen: { at: 'edit', id: assistant.id }, me: 'me', friend: null, bridge: true,
  mine: { agents: [{ id: 'claude', name: 'Claude Code', models: ['opus', 'haiku'], efforts: ['low', 'high'] }, { id: 'codex', name: 'Codex', models: [] }], voices: [], mcp: [], room_tools: [] },
  theirs: { agents: [{ id: 'theirs', name: 'Their agent', models: [] }], voices: [], mcp: [], room_tools: [] },
  assistant, assistantMode: null, modes: { claude: MODES }, personas: [], running: [], putAway: [], memories: null, approvals: [], friendRunning: [], yours: null, theirChat: null, granted: [],
  field: null, say: '', lines: [], notice: '', refreshDialog: null, inspection: null, activity: [], activityMore: false, wire: [], draft: { name: '', value: '' },
  ...over,
});

/** What a press asks for, and the same as the actions the page is given. */
const actions = () => {
  const asked = { edit: vi.fn(), setPermissions: vi.fn(), open: vi.fn(), start: vi.fn(), stop: vi.fn(), revoke: vi.fn() };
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
    expect(titles).toEqual(['✓ Claude Code', 'Codex', 'Its usual model', '✓ opus', 'haiku', 'Its usual', 'low', 'high']);
    expect(page.chips?.map((c) => c.label)).toEqual(['Brain & Tools', 'Permissions', 'Instances']);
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
    expect(asked.edit.mock.calls.map(([p]) => (p as Persona).agent)).toEqual([
      { owner: 'self', offer: 'claude', model: 'haiku' },
      { owner: 'self', offer: 'claude', model: 'opus', effort: 'high' },
      { owner: 'self', offer: 'claude' },
      // Another agent has its own models.
      { owner: 'self', offer: 'codex' },
    ]);
  });

  it('chooses a permission mode of its agent for the Assistant as it is now', () => {
    const { a, asked } = actions();
    const names = ['Manual', 'Accept edits', 'Auto', 'Ask every time', 'auto'];
    const lit = (page: UiContent): unknown[] => pressable(page).filter((e) => (e as { style?: string }).style === 'primary' && names.includes(e.label ?? '')).map((e) => e.label);
    // Nothing chosen: the one that asks.
    expect(lit(assistantPage(model(), a, assistant, { at: 'edit', id: assistant.id, tab: 'permissions' }))).toEqual(['Manual']);
    const page = assistantPage(model({ assistantMode: 'auto' }), a, assistant, { at: 'edit', id: assistant.id, tab: 'permissions' });
    expect(lit(page)).toEqual(['Auto']);
    // What the chosen one does is said under the buttons.
    expect(all(page.children).some((e) => e.type === 'Text' && e.text === 'Auto: it decides routine things itself, asks about the rest.')).toBe(true);
    named(page, 'Manual').press!();
    named(page, 'Accept edits').press!();
    expect(asked.setPermissions.mock.calls).toEqual([
      [{ persona_id: assistant.id, digest: '', peer: 'self' }, 'default', 'claude'],
      [{ persona_id: assistant.id, digest: '', peer: 'self' }, 'acceptEdits', 'claude'],
    ]);
    // Before its agent has said which modes it has: the one chosen, and that it asks.
    const early = assistantPage(model({ assistantMode: 'auto', modes: {} }), a, assistant, { at: 'edit', id: assistant.id, tab: 'permissions' });
    expect(pressable(early).slice(-2).map((e) => e.label)).toEqual(['Ask every time', 'auto']);
    expect(lit(early)).toEqual(['auto']);
  });

  it('lists its instances and what was allowed on tabs of their own', () => {
    const m = model({
      running: [{ id: assistant.id, name: 'Assistant', rev: 1, convo: 'c1' }],
      approvals: [{ persona_id: assistant.id, persona_name: 'Assistant', rev: 1, digest: 'd', peer: 'self', peer_name: 'you', session: false }],
    });
    const room = assistantPage(m, actions().a, assistant, { at: 'edit', id: assistant.id, tab: 'instances' });
    expect(pressable(room).map((e) => e.title ?? e.label)).toContain('Put away');
    const allowed = assistantPage(m, actions().a, assistant, { at: 'edit', id: assistant.id, tab: 'permissions' });
    expect(pressable(allowed).map((e) => e.title ?? e.label)).toEqual(['Manual', 'Accept edits', 'Auto', 'Take it back']);
  });

  it('is fetched when it is first opened, and the list stands in until then', async () => {
    await loadAssistantPage();
    expect(personaPanel(model(), actions().a).title).toBe('Persona: Assistant');
    expect(personaPanel(model({ assistant: null }), actions().a).title).toBe('Personas');
  });
});
