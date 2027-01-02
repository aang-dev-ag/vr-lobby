/** Instance Quick Sheet on the wrist menu: direct actions for one standing, put-away, guest, or friend's instance. */
import { BODY_BOTTOM, BODY_Y, GAP, TITLE_H, button, cell, note, row } from './cells.ts';
import { backTo } from './rosterParts.ts';
import type { Roster, RosterInstance } from './types.ts';
import type { Widget } from './widgets.ts';

const UNDER_BACK = BODY_Y + TITLE_H + GAP;
const NOTE_H = 34;
const BANNER_H = 84;
const GRID_H = 104;
const SEC_H = 84;
const FOOT_H = 92;
const FOOT_Y = BODY_BOTTOM - FOOT_H;

function statusLine(roster: Roster, i: RosterInstance): string {
  if (i.state === 'visitor') {
    const base = i.thread ? 'Guest T3 Code thread' : 'Program that connected by itself';
    return i.elsewhere ? `${base} · In another room` : base;
  }
  if (i.state === 'theirs') return `Shared by ${roster.friend ?? 'your friend'}${i.thread ? ' · T3 Code thread' : ''}`;
  const parts: string[] = [i.persona];
  if (i.state === 'room') parts.push(i.elsewhere ? 'In another room' : i.paused ? 'Paused' : i.status || 'In the room');
  else parts.push(i.why?.replace(/\.$/, '') || (i.about ? `Away · “${i.about}”` : 'Put away'));
  if (i.older) parts.push('Outdated');
  return parts.join(' · ');
}

function moveAction(i: RosterInstance): { target: Widget['target']; label: string; tone?: 'main' } {
  if (i.elsewhere && i.talk !== undefined) return { target: `roster:come:${i.talk}`, label: 'Bring here', tone: 'main' };
  return { target: `roster:call:${i.id}`, label: 'Call here' };
}

function visitorBody(i: RosterInstance, y: number): Widget[] {
  const move = moveAction(i);
  const out: Widget[] = [
    button(cell(0, 2, y, GRID_H), `roster:chat:${i.id}`, i.chatOpen ? 'Chat open' : 'Chat', { center: true, tone: i.chatOpen ? 'on' : 'main' }),
    button(cell(1, 2, y, GRID_H), move.target ?? null, move.label, { center: true, ...(move.tone ? { tone: move.tone } : {}) }),
  ];
  if (i.talk !== undefined) {
    out.push(button(row(y + GRID_H + GAP, SEC_H), `roster:talk:${i.talk}`, i.talking ? 'Talking to it' : 'Talk to it', { center: true, ...(i.talking ? { tone: 'on' as const } : {}) }));
  }
  out.push(button(row(FOOT_Y, FOOT_H), `roster:dismiss:${i.talk ?? i.id}`, 'Dismiss', { center: true, tone: 'off' }));
  return out;
}

function theirsBody(i: RosterInstance, y: number): Widget[] {
  const out: Widget[] = [];
  if (i.talk !== undefined) {
    out.push(button(row(y, GRID_H), `roster:talk:${i.talk}`, i.talking ? 'Talking to it' : 'Talk to it', { center: true, tone: i.talking ? 'on' : 'main' }));
    y += GRID_H + GAP;
  }
  out.push(button(row(y, SEC_H), `roster:instances:${i.of}`, 'Open in Studio ↗', { center: true }));
  return out;
}

function awayBody(roster: Roster, i: RosterInstance, y: number): Widget[] {
  const out: Widget[] = [];
  if (roster.keeps && i.older) {
    out.push(button(row(y, BANNER_H), `roster:refresh_now:${i.id}`, `↻ Refresh ${i.name} now`, { center: true, tone: 'main', status: 'Uses latest settings · keeps memory' }));
    y += BANNER_H + GAP;
  }
  out.push(
    button(cell(0, 2, y, GRID_H), `roster:back:${i.id}`, 'Bring back', { center: true, tone: 'main' }),
    button(cell(1, 2, y, GRID_H), roster.keeps ? `roster:refresh:${i.id}` : null, 'Refresh… ↗', { center: true, ...(roster.keeps ? {} : { dim: true }) }),
  );
  y += GRID_H + GAP;
  out.push(
    button(cell(0, 2, y, SEC_H), `roster:open:${i.id}`, 'Inspect & memory ↗', { center: true }),
    button(cell(1, 2, y, SEC_H), `roster:edit:${i.of}`, 'Edit persona ↗', { center: true }),
  );
  if (roster.keeps) out.push(button(row(FOOT_Y, FOOT_H), `roster_ui:ask:${i.id}`, 'Delete for good…', { center: true, tone: 'off' }));
  return out;
}

function roomBody(roster: Roster, i: RosterInstance, y: number): Widget[] {
  const out: Widget[] = [];
  if (i.older && roster.keeps) {
    out.push(button(row(y, BANNER_H), `roster:refresh_now:${i.id}`, `↻ Refresh ${i.name} now`, { center: true, tone: 'main', status: 'Outdated · keeps memory' }));
    y += BANNER_H + GAP;
  }
  const move = moveAction(i);
  out.push(
    button(cell(0, 2, y, GRID_H), `roster:chat:${i.id}`, i.chatOpen ? 'Chat open' : 'Chat', { center: true, tone: i.chatOpen ? 'on' : 'main' }),
    button(cell(1, 2, y, GRID_H), move.target ?? null, move.label, { center: true, ...(move.tone ? { tone: move.tone } : {}) }),
  );
  y += GRID_H + GAP;
  out.push(
    button(cell(0, 2, y, GRID_H), roster.keeps ? `roster:refresh:${i.id}` : null, 'Refresh… ↗', { center: true, ...(roster.keeps ? {} : { dim: true }) }),
    button(cell(1, 2, y, GRID_H), i.paused ? `roster:resume:${i.id}` : `roster:pause:${i.id}`, i.paused ? 'Resume' : 'Pause', { center: true }),
  );
  y += GRID_H + GAP;
  const secondary: Array<[Widget['target'], string, 'on' | undefined]> = [];
  if (i.talk !== undefined) secondary.push([`roster:talk:${i.talk}`, i.talking ? 'Talking' : 'Talk', i.talking ? 'on' : undefined]);
  if (i.hasPanel) secondary.push([`roster:panel:${i.id}`, 'Panel', undefined]);
  secondary.push([`roster:edit:${i.of}`, 'Edit ↗', undefined]);
  secondary.forEach(([target, label, tone], idx) => {
    out.push(button(cell(idx, secondary.length, y, SEC_H), target ?? null, label, { center: true, ...(tone ? { tone } : {}) }));
  });
  out.push(button(row(FOOT_Y, FOOT_H), `roster:away:${i.id}`, 'Put away (keeps memory)', { center: true, tone: 'off' }));
  return out;
}

export function instanceCard(roster: Roster, i: RosterInstance): Widget[] {
  const out = backTo('roster_ui:room', 'In the room', i.name);
  out.push(note(UNDER_BACK, statusLine(roster, i)));
  const y = UNDER_BACK + NOTE_H + GAP;
  if (i.state === 'visitor') return [...out, ...visitorBody(i, y)];
  if (i.state === 'theirs') return [...out, ...theirsBody(i, y)];
  if (i.state === 'away') return [...out, ...awayBody(roster, i, y)];
  return [...out, ...roomBody(roster, i, y)];
}
