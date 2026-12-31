/** All personas: what each is, how many of it are in the room, and one press to add one more. */
import { Button, Item, Label, Text, Window, type UiContent, type UiElement } from '../../ui/elements.ts';
import { readInstructions, CHARACTER_PRESETS } from '../character.ts';
import type { PersonaV2 } from '../instances.ts';
import { ACTIVITY_PAGE } from './activity.ts';
import { offered, side, type PanelActions, type PanelModel } from './model.ts';

export function runsOn(m: PanelModel, p: PersonaV2): string {
  const agent = offered(m, 'agents').find((o) => o.owner === p.agent.owner && o.offer.id === p.agent.offer);
  if (!agent) return 'what it runs on is not on offer here';
  return [agent.whose === 'yours' ? agent.offer.name : `${agent.offer.name} (${agent.whose})`, p.agent.model].filter(Boolean).join(' · ');
}

function counts(m: PanelModel, p: PersonaV2): string {
  const theirs = m.friend !== null && p.agent.owner === m.friend.key;
  const here = (theirs ? m.friendRunning : m.running).filter((r) => r.id === p.id).length;
  const away = m.putAway?.filter((x) => x.persona.id === p.id).length ?? 0;
  return [here > 0 ? `${here} in the room` : 'none in the room', ...(away > 0 ? [`${away} put away`] : [])].join(' · ');
}

function entry(m: PanelModel, a: PanelActions, p: PersonaV2): UiElement {
  const traits = CHARACTER_PRESETS.filter((c) => readInstructions(p.instructions).presets.includes(c.id)).map((c) => c.label.toLowerCase());
  const open = Item(p.name, `${[runsOn(m, p), ...traits].join(' · ')}\n${counts(m, p)}`, () => a.open({ at: 'edit', id: p.id }));
  // Only its agent's owner can add one; and a bridge that runs each persona once adds no second.
  const mineRuns = p.agent.owner === m.me;
  const once = m.putAway === null && m.running.some((r) => r.id === p.id);
  if (!mineRuns || once) return open;
  const add = Button('+ Add', () => a.start(p, m.putAway === null ? {} : { fresh: true }));
  return side(open, [add, 190]);
}

/** A new persona starts empty, or from a ready-made one. */
export function newPersona(a: PanelActions): UiContent {
  return {
    ...Window('New persona', [
      Item('Empty', 'You give it a name, a character and tools', () => a.create()),
      Item('GUPPI', 'A ready-made one: a ship’s computer', () => a.createGuppi()),
    ]),
    subtitle: 'What it starts from',
    bar: [{ id: 'back', label: '‹ All', press: () => a.open({ at: 'list' }) }],
  };
}

export function list(m: PanelModel, a: PanelActions): UiContent {
  const out: UiElement[] = [];
  if (m.notice !== '') out.push(Text(m.notice, 'warn'));
  if (!m.bridge) out.push(Text('Your lobby bridge is not connected, or is too old for personas. You can still edit them and talk to your friend’s.', 'muted'));
  const theirs = m.friend === null ? [] : m.personas.filter((p) => p.agent.owner === m.friend!.key);
  const helper = m.assistant;
  if (helper) {
    const here = m.running.some((r) => r.id === helper.id);
    const page = Item(helper.name, `a plain assistant with no character, with all the room’s tools\n${here ? 'in the room' : 'press to choose what it runs on'}`, () => a.open({ at: 'edit', id: helper.id }));
    out.push(side(page, [here ? Button('Put away', () => a.stop(helper.id)) : Button('Call', () => a.callAssistant()), 240]));
  }
  for (const p of m.personas) if (!theirs.includes(p)) out.push(entry(m, a, p));
  if (m.personas.length === 0) out.push(Text('No personas yet. Make one, and pick what it runs on.', 'muted'));
  if (theirs.length > 0) out.push(Label(`${m.friend!.name}’s`), ...theirs.map((p) => entry(m, a, p)));
  return {
    ...Window('Personas', out),
    footer: [
      Button('+ New persona', () => a.open({ at: 'new' }), 'primary'),
      side(Button('Activity log', () => a.open({ at: 'activity', show: 'all', limit: ACTIVITY_PAGE })), [Button('Clean up…', () => a.open({ at: 'cleanup', keepTemplates: true })), 340]),
    ],
  };
}
