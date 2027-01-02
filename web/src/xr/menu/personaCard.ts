/** Persona Quick Sheet on the wrist menu: instances first, explicit Studio link, never jumps unexpectedly. */
import { BODY_BOTTOM, BODY_Y, GAP, INNER_W, MENU_W, PAD, TITLE_H, button, cell, heading, note, row } from './cells.ts';
import { backTo, copiesOf, standing } from './rosterParts.ts';
import type { Roster, RosterPersona } from './types.ts';
import type { Widget } from './widgets.ts';

const UNDER_BACK = BODY_Y + TITLE_H + GAP;
const NOTE_H = 34;
const HEAD_H = 34;
const ROW_H = 88;
const PITCH = ROW_H + 10;
const ACT_W = 192;
const FOOT_H = 84;
const FOOT_Y = BODY_BOTTOM - FOOT_H;

export function personaCard(roster: Roster, p: RosterPersona): Widget[] {
  const out = backTo('roster_ui:library', 'All personas', p.name);
  const summary = p.shared
    ? `${standing(roster, p.id)} · ${roster.friend ?? 'Your friend'}’s, shared with you`
    : `${standing(roster, p.id)}${p.outdatedCount ? ` · ⚠ ${p.outdatedCount} outdated` : ''}`;
  out.push(note(UNDER_BACK, summary));

  let y = UNDER_BACK + NOTE_H + GAP;
  const mine = copiesOf(roster, p.id);
  const here = mine.filter((i) => i.state === 'room' || i.state === 'theirs');
  const away = mine.filter((i) => i.state === 'away');
  const maxRows = 4;
  let shown = 0;

  if (here.length > 0) {
    out.push(heading(y, 'In the room'));
    y += HEAD_H;
    for (const i of here) {
      if (shown >= maxRows) break;
      const about = i.state === 'theirs' ? 'Shared with you' : [i.paused ? 'Paused' : i.status || 'Waiting for you', i.older ? '⚠ Outdated' : ''].filter(Boolean).join(' · ');
      out.push(button(row(y, ROW_H), `roster_ui:instance:${i.id}`, i.talking ? `● ${i.name}` : i.name, { status: about, arrow: true, ...(i.older ? { tone: 'main' } : {}) }));
      y += PITCH;
      shown += 1;
    }
  }

  if (away.length > 0 && shown < maxRows) {
    out.push(heading(y, 'Put away'));
    y += HEAD_H;
    for (const i of away) {
      if (shown >= maxRows) break;
      const about = i.why?.replace(/\.$/, '') || (i.about ? `“${i.about}”` : 'Saved');
      out.push(
        button({ x: PAD, y, w: INNER_W - ACT_W - GAP, h: ROW_H }, `roster_ui:instance:${i.id}`, i.name, { status: i.older ? `${about} · ⚠ Outdated` : about, arrow: true }),
        button({ x: MENU_W - PAD - ACT_W, y, w: ACT_W, h: ROW_H }, `roster:back:${i.id}`, 'Bring back', { center: true, tone: 'main' }),
      );
      y += PITCH;
      shown += 1;
    }
  }

  if (mine.length === 0) {
    out.push(note(y + 12, 'No instances yet. Spawn one below, or edit this persona in Studio.'));
    y += 64;
  } else if (mine.length > shown && y + 64 <= FOOT_Y - GAP) {
    out.push(button(row(y, 64), `roster_ui:copies:${p.id}`, `All ${mine.length} instances ›`, { center: true }));
  }

  const actions: Array<[Widget['target'], string, 'main' | 'off' | undefined]> = [];
  if (p.add) actions.push([`roster:add:${p.id}`, '+ Spawn', 'main']);
  actions.push([`roster:edit:${p.id}`, 'Edit in Studio ↗', undefined]);
  if (!p.fixed) actions.push([`roster_ui:ask:${p.id}`, 'Delete', 'off']);
  actions.forEach(([target, label, tone], idx) => {
    out.push(button(cell(idx, actions.length, FOOT_Y, FOOT_H), target ?? null, label, { center: true, ...(tone ? { tone } : {}) }));
  });
  return out;
}
