/** One persona on the wrist menu: whether it is in the room, a button to talk to it, and what it is set to. */
import { BODY_BOTTOM, BODY_Y, GAP, TITLE_H, button, cell, heading, row } from './cells.ts';
import { clipPreview } from './clipPreview.ts';
import { backTo, copiesOf, personaSwitch, standing } from './rosterParts.ts';
import type { MenuTarget, PersonaPart, Roster, RosterPersona } from './types.ts';
import type { Widget } from './widgets.ts';

const TOP_Y = BODY_Y + TITLE_H + GAP;
const TOP_H = 96;
const HEAD_Y = TOP_Y + TOP_H + GAP;
const ROWS_Y = HEAD_Y + 34;
const ROW_H = 66;
const PITCH = ROW_H + 8;
const FOOT_H = 76;
const FOOT_Y = BODY_BOTTOM - FOOT_H;

/** As much of a value as is read at a glance. */
const VALUE_CHARS = 34;

const LABELS: Readonly<Record<PersonaPart, string>> = { voice: 'Voice', character: 'Character', brain: 'Runs on', allowed: 'Acts on your PC', tools: 'Tools', room: 'Copies' };
const ORDER: readonly PersonaPart[] = ['voice', 'character', 'brain', 'allowed', 'tools', 'room'];
/** The Assistant's voice, words and tools are the lobby's own. */
const FIXED: readonly PersonaPart[] = ['brain', 'allowed', 'room'];

/** Talks to the first of it, then to each other copy in turn, and after the last to whoever is faced again. */
function talkButton(roster: Roster, p: RosterPersona): Widget {
  const rect = cell(1, 2, TOP_Y, TOP_H);
  const here = copiesOf(roster, p.id).filter((i) => i.talk !== undefined);
  const at = here.findIndex((i) => i.talking);
  // The friend's is talked to where its own window lets one.
  if (p.shared) return button(rect, `roster:room:${p.id}`, `Talk to ${p.name}`, { center: true, tone: 'main', status: 'In its window' });
  if (here.length === 0) return button(rect, null, `Talk to ${p.name}`, { center: true, dim: true, status: 'Bring it in first' });
  if (at < 0) return button(rect, `roster:talk:${here[0]!.talk!}`, `Talk to ${p.name}`, { center: true, tone: 'main', status: 'Wherever you look' });
  const next = here[at + 1];
  return button(rect, `roster:talk:${(next ?? here[at]!).talk!}`, `Talking to ${here[at]!.name}`, { center: true, tone: 'on', status: next ? `Press for ${next.name}` : 'Press for the one you face' });
}

export function personaCard(roster: Roster, p: RosterPersona): Widget[] {
  const out = backTo('roster_ui:list', 'Personas', p.name);
  const where = cell(0, 2, TOP_Y, TOP_H);
  const toggle = p.shared ? undefined : personaSwitch(roster, p);
  const status = standing(roster, p.id);
  if (toggle) out.push({ kind: 'toggle', rect: where, target: toggle.target, label: 'In the room', status: toggle.on ? status.replace(/^In the room( · )?/, '') : status, on: toggle.on });
  else out.push(button(where, null, status, { status: p.shared ? `${roster.friend ?? 'Your friend'}’s, shared with you` : '' }));
  out.push(talkButton(roster, p), heading(HEAD_Y, 'Press one to change it'));
  (p.fixed ? FIXED : ORDER).forEach((part, i) => {
    const target: MenuTarget = part === 'room' && !p.shared ? `roster_ui:copies:${p.id}` : `roster:${part}:${p.id}`;
    const label = part === 'allowed' && p.shared ? 'Acts on their PC' : LABELS[part];
    out.push(button(row(ROWS_Y + i * PITCH, ROW_H), target, label, { value: clipPreview(p.set[part], VALUE_CHARS), arrow: true }));
  });
  const foot: Widget[] = [];
  const both = !p.fixed && p.add;
  if (!p.fixed) foot.push(button(cell(0, both ? 2 : 1, FOOT_Y, FOOT_H), `roster_ui:ask:${p.id}`, `Delete ${p.name}`, { center: true, tone: 'off', status: 'Asks again first' }));
  if (p.add) foot.push(button(cell(both ? 1 : 0, both ? 2 : 1, FOOT_Y, FOOT_H), `roster:add:${p.id}`, '+ Another copy', { center: true }));
  return [...out, ...foot];
}
