/**
 * The Assistant's own page: what it runs on (agent, model, effort), how much it does without asking, what
 * was allowed and its instances. Its name, words and tools are the lobby's and are not shown to be changed.
 * Fetched when it is first opened (view.ts).
 */
import { Button, Card, Text, Window, ownerOnly, type BarButton, type UiContent, type UiElement } from '../../ui/elements.ts';
import type { Grant } from '../../agents/linkFrames.ts';
import type { Persona } from '../messages.ts';
import { cardsGrid, chosen, grid, TAB_LABELS, type PanelActions, type PanelModel, type Screen, type Tab } from './model.ts';
import { instancesTab } from './instancesTab.ts';
import { permissionPicker } from './permissions.ts';
import { allowed, outdatedHeader } from './persona.ts';

type Shown = Exclude<Tab, 'identity'>;

/**
 * Each choice is the owner's alone to press: it is kept in their browser, and their Assistant comes on it
 * without a question when they speak to an empty room.
 */
function runsOn(m: PanelModel, a: PanelActions, p: Persona): UiElement[] {
  const agents = m.mine?.agents ?? [];
  const agent = agents.find((o) => o.id === p.agent.offer);
  const { owner } = p.agent;
  const on = (pick: Omit<Persona['agent'], 'owner'>): void => a.edit({ ...p, agent: { owner, ...pick } });
  const cards: UiElement[] = [
    Card('Agent', [
      ...agents.map((o) => ownerOnly(chosen(o === agent, o.name, '', () => on({ offer: o.id })))),
      ...(agents.length === 0 ? [Text('Nothing to run it on yet: turn AI personas on under All settings, Personas.', 'muted')] : []),
    ]),
  ];
  if (agent) {
    const { offer, model, effort } = p.agent;
    const kept = { offer, ...(effort !== undefined ? { effort } : {}) };
    if (agent.models.length > 0) {
      cards.push(Card('Model', [
        ownerOnly(chosen(model === undefined, 'Its usual model', '', () => on(kept))),
        ...agent.models.map((name) => ownerOnly(chosen(model === name, name, '', () => on({ ...kept, model: name })))),
      ]));
    }
    if (agent.efforts && agent.efforts.length > 0) {
      const same = { offer, ...(model !== undefined ? { model } : {}) };
      const pick = (lit: boolean, label: string, press: () => void): UiElement => ownerOnly(Button(label, press, lit ? 'primary' : 'normal'));
      cards.push(Card('Effort', grid(3, [
        pick(effort === undefined, 'Its usual', () => on(same)),
        ...agent.efforts.map((level) => pick(effort === level, level, () => on({ ...same, effort: level }))),
      ])));
    }
  }
  return [
    Text('Kept in this browser. The next Assistant runs on what you choose; one in the room takes a new model or effort at once where its agent can.', 'muted'),
    cardsGrid(cards),
  ];
}

/** How much it does without asking, and what was allowed. */
function acts(m: PanelModel, a: PanelActions, p: Persona): UiElement[] {
  // An empty digest: for what it is now, whichever version that is (instances.ts `SetPermissionsFrame`).
  const now = { persona_id: p.id, digest: '', peer: 'self' } as Grant;
  return [Card('Without asking you', [
    ...permissionPicker(m.modes[p.agent.offer], m.assistantMode, (mode) => a.setPermissions(now, mode.id, p.agent.offer)),
    Text('One of its agent’s own modes. A mode that does not ask about everything is asked about in your window first. Without a choice here, it goes by Ask before acting under All settings, Personas.', 'muted'),
  ]), ...allowed(m, a, p, true)];
}

export function assistantPage(m: PanelModel, a: PanelActions, p: Persona, at: Extract<Screen, { at: 'edit' }>): UiContent {
  const tab: Shown = at.tab === 'permissions' || at.tab === 'instances' ? at.tab : 'brain';
  const here = m.running.filter((r) => r.id === p.id).length;
  const away = m.putAway?.filter((x) => x.persona.id === p.id).length ?? 0;
  const totalInstances = here + away;
  const chip = (id: Shown, label: string): BarButton => ({
    id, label, on: tab === id, ...(tab === id ? { style: 'primary' as const } : {}), press: () => a.open({ at: 'edit', id: p.id, tab: id }),
  });
  const header = [...(m.notice === '' ? [] : [Text(m.notice, 'warn')]), ...outdatedHeader(m, a, p)];
  const body = tab === 'brain' ? runsOn(m, a, p) : tab === 'permissions' ? acts(m, a, p) : instancesTab(m, a, p, at.removing);
  return {
    ...Window(`Persona: ${p.name}`, body),
    bar: [
      { id: 'inspect', label: 'Inspect', press: () => a.open({ at: 'inspect', id: p.id, tab: 'told' }) },
      { id: 'back', label: '‹ All personas', press: () => a.open({ at: 'list' }) },
    ],
    chips: [
      chip('brain', TAB_LABELS.brain),
      chip('permissions', TAB_LABELS.permissions),
      chip('instances', totalInstances > 0 ? `${TAB_LABELS.instances} · ${totalInstances}` : TAB_LABELS.instances),
    ],
    ...(header.length > 0 ? { header } : {}),
    footer: [Button(here > 0 ? `+ Add another ${p.name} to the room` : `+ Add ${p.name} to the room`, () => a.start(p, { fresh: true }), 'primary')],
  };
}
