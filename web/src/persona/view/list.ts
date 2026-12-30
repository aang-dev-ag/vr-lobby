/** All personas: what each is, how many of it are in the room, and one press to add one more. */
import { Button, Item, Label, Text, Window, ownerOnly, type UiContent, type UiElement } from '../../ui/elements.ts';
import { readInstructions, CHARACTER_PRESETS } from '../character.ts';
import type { PersonaV2 } from '../instances.ts';
import { isMine, offered, side, unasked, type PanelActions, type PanelModel } from './model.ts';

export function runsOn(m: PanelModel, p: PersonaV2): string {
  const agent = offered(m, 'agents').find((o) => (o.owner === p.agent.owner || (p.agent.owner === 'self' && o.owner === m.me)) && o.offer.id === p.agent.offer);
  if (!agent) return 'its agent is not on offer here';
  return [agent.whose === 'yours' ? agent.offer.name : `${agent.offer.name} (${agent.whose})`, p.agent.model].filter(Boolean).join(' · ');
}

function counts(m: PanelModel, p: PersonaV2): string {
  const theirs = m.friend !== null && p.agent.owner === m.friend.key;
  const here = (theirs ? m.friendRunning : m.running).filter((r) => r.id === p.id).length;
  const away = m.putAway?.filter((x) => x.persona.id === p.id).length ?? 0;
  return [here > 0 ? `${here} in the room` : 'none in the room', ...(away > 0 ? [`${away} put away`] : [])].join(' · ');
}

/** The one every player has, first in the list: called by name, never deleted. */
function assistant(m: PanelModel, a: PanelActions, p: PersonaV2): UiElement {
  const open = Item(p.name, `always here: it hears you when you have chosen nobody else\n${runsOn(m, p)} · ${counts(m, p)}`, () => a.open({ at: 'edit', id: p.id }));
  if (m.running.some((r) => r.id === p.id)) return open;
  const call = Button('Call', () => a.callAssistant());
  return side(open, [unasked(m, p) ? ownerOnly(call) : call, 190]);
}

function entry(m: PanelModel, a: PanelActions, p: PersonaV2): UiElement {
  const traits = CHARACTER_PRESETS.filter((c) => readInstructions(p.instructions).presets.includes(c.id)).map((c) => c.label.toLowerCase());
  const open = Item(p.name, `${[runsOn(m, p), ...traits].join(' · ')}\n${counts(m, p)}`, () => a.open({ at: 'edit', id: p.id }));
  // Only its agent's owner can add one; and a bridge that runs each persona once adds no second.
  const mineRuns = isMine(m, p.agent.owner);
  const once = m.putAway === null && m.running.some((r) => r.id === p.id);
  if (!mineRuns || once) return open;
  const add = Button('+ Add', () => a.start(p, m.putAway === null ? {} : { fresh: true }));
  return side(open, [unasked(m, p) ? ownerOnly(add) : add, 190]);
}

export function list(m: PanelModel, a: PanelActions): UiContent {
  const out: UiElement[] = [];
  if (m.notice !== '') out.push(Text(m.notice, 'warn'));
  if (!m.bridge) out.push(Text('Your lobby bridge is not connected, or is too old for personas. You can still edit them and talk to your friend’s.', 'muted'));
  const theirs = m.friend === null ? [] : m.personas.filter((p) => p.agent.owner === m.friend!.key);
  if (m.assistant) out.push(assistant(m, a, m.assistant));
  for (const p of m.personas) if (!theirs.includes(p)) out.push(entry(m, a, p));
  if (m.personas.length === 0) out.push(Text(m.assistant ? 'Make personas of your own for anything else.' : 'No personas yet. Make one, and pick who runs it.', 'muted'));
  if (theirs.length > 0) out.push(Label(`${m.friend!.name}’s`), ...theirs.map((p) => entry(m, a, p)));
  return {
    ...Window('Personas', out),
    footer: [
      side(Button('+ New persona', () => a.create(), 'primary'), [Button('From GUPPI', () => a.createGuppi()), 340]),
      Button('Clean up…', () => a.open({ at: 'cleanup', keepTemplates: true })),
    ],
  };
}
