/** What the personas' list (rosterPage.ts) and the page of one of them (personaCard.ts) have in common. */
import { BODY_Y, GAP, INNER_W, PAD, TITLE_H, button } from './cells.ts';
import type { MenuTarget, Roster, RosterInstance, RosterPersona } from './types.ts';
import type { Widget } from './widgets.ts';

const BACK_W = 230;

/** Is it in the room, and what pressing its switch does. */
export interface Switch {
  on: boolean;
  target: MenuTarget;
}

const isHere = (i: RosterInstance): boolean => (i.state === 'room' || i.state === 'theirs') && !i.elsewhere;

/** The switch of one that stayed in another room: it calls it into this one. */
export const comeSwitch = (i: RosterInstance): Switch | undefined => (i.elsewhere && i.talk !== undefined ? { on: false, target: `roster:come:${i.talk}` } : undefined);

export const copiesOf = (roster: Roster, id: string): RosterInstance[] => roster.instances.filter((i) => i.of === id);

/** How a persona stands: what the one in the room is doing, or why none is there. */
export function standing(roster: Roster, id: string): string {
  const copies = copiesOf(roster, id);
  const here = copies.filter(isHere);
  const first = here.find((i) => i.talking) ?? here[0];
  if (first) return [here.length > 1 ? `${here.length} in the room` : 'In the room', ...(first.status ? [first.status] : [])].join(' · ');
  if (copies.some((i) => i.elsewhere)) return 'In another room';
  const away = copies.find((i) => i.state === 'away');
  if (away?.why) return away.why.replace(/\.$/, '');
  return away ? 'Away' : 'Not in the room yet';
}

/** The switch of a persona: off sends all of it away, on calls one from another room or brings the last one back. */
export function personaSwitch(roster: Roster, p: RosterPersona): Switch | undefined {
  const copies = copiesOf(roster, p.id);
  const on = copies.some((i) => i.state === 'room' && isHere(i));
  if (on) return { on, target: `roster:off:${p.id}` };
  const come = copies.map(comeSwitch).find((one) => one !== undefined);
  if (come) return come;
  return p.add ? { on, target: `roster:on:${p.id}` } : undefined;
}

/** The way back, and where one is. */
export const backTo = (target: MenuTarget, label: string, title: string): Widget[] => [
  button({ x: PAD, y: BODY_Y, w: BACK_W, h: TITLE_H }, target, `‹ ${label}`, { center: true }),
  { kind: 'text', style: 'body', text: title, rect: { x: PAD + BACK_W + GAP, y: BODY_Y + 10, w: INNER_W - BACK_W - GAP, h: 36 } },
];
