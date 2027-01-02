/**
 * The Personas page of the wrist menu: every persona on one line with a switch for whether it is in the room, and a
 * page for each (personaCard.ts). Behind More is what is needed seldom, among it every copy there is, to change
 * several at once.
 */
import { BODY_BOTTOM, BODY_Y, GAP, INNER_W, MENU_W, PAD, TITLE_H, button, cell, clampPage, heading, note, pager, row } from './cells.ts';
import { personaCard } from './personaCard.ts';
import { picturesHint, unseenPictures } from './picturesList.ts';
import { backTo, copiesOf, personaSwitch, standing, type Switch } from './rosterParts.ts';
import type { MenuState, MenuTarget, Roster, RosterInstance, RosterPersona } from './types.ts';
import type { Widget } from './widgets.ts';

export interface RosterUi {
  at: 'list' | 'persona' | 'new' | 'more' | 'copies';
  /** The persona whose page, or copies, are shown; null for the copies of all. */
  of: string | null;
  page: number;
  /** Set while several copies are being chosen. */
  picked: readonly string[] | null;
  /** What waits for a second press to be deleted: copies where they are listed, else the persona. */
  asked: readonly string[] | null;
}

export const ROSTER_UI: Readonly<RosterUi> = { at: 'list', of: null, page: 0, picked: null, asked: null };

const ROW = 92;
const PITCH = ROW + GAP;
const HEAD = 34;
const FOOT_H = 84;
const FOOT_Y = BODY_BOTTOM - FOOT_H;
const PAGER_H = 64;
const SWITCH_W = 144;
const UNDER_BACK = BODY_Y + TITLE_H + GAP;

const EMPTY: Roster = { instances: [], personas: [], friend: null, keeps: true };

/** One line of the list. */
interface Line {
  group: string;
  name: string;
  about: string;
  press: MenuTarget | null;
  /** None for what is not this player's to switch. */
  toggle?: Switch;
}

/** What is done with one copy by itself. */
function copyLine(i: RosterInstance, group: string): Line {
  const about = i.state === 'room' ? `In the room${i.status ? ` · ${i.status}` : ''}` : i.state === 'away' ? (i.why?.replace(/\.$/, '') ?? (i.about ? `Away · “${i.about}”` : 'Away')) : 'In the room · shared with you';
  const own = i.state === 'room' || i.state === 'away';
  return {
    group,
    name: i.talking ? `● ${i.name}` : i.name,
    about: i.older ? `${about} · older version` : about,
    press: own ? `roster:open:${i.id}` : null,
    ...(own ? { toggle: i.state === 'room' ? { on: true, target: `roster:away:${i.id}` as const } : { on: false, target: `roster:back:${i.id}` as const } } : {}),
  };
}

function linesOf(roster: Roster): Line[] {
  const whose = roster.friend ?? 'Your friend';
  const personaLine = (p: RosterPersona, group: string): Line => {
    const toggle = p.shared ? undefined : personaSwitch(roster, p);
    return {
      group,
      name: copiesOf(roster, p.id).some((i) => i.talking) ? `● ${p.name}` : p.name,
      about: p.shared ? `${standing(roster, p.id)} · shared with you` : standing(roster, p.id),
      press: `roster_ui:persona:${p.id}`,
      ...(toggle ? { toggle } : {}),
    };
  };
  const known = new Set(roster.personas.map((p) => p.id));
  const others = roster.instances.filter((i) => !known.has(i.of));
  const mine = 'Yours · switch: in the room or away';
  return [
    ...roster.personas.filter((p) => !p.shared).map((p) => personaLine(p, mine)),
    // Their persona was deleted; they are still there.
    ...others.filter((i) => i.state === 'room' || i.state === 'away').map((i) => copyLine(i, mine)),
    ...others.filter((i) => i.state === 'visitor').map((i): Line => ({
      group: 'Guests · came in by themselves',
      name: i.talking ? `● ${i.name}` : i.name,
      about: i.thread ? 'A T3 Code thread · press to talk to it' : 'A program that connected · press to talk to it',
      press: i.talk === undefined ? null : `roster:talk:${i.talk}`,
      toggle: { on: true, target: `roster:dismiss:${i.talk ?? i.id}` },
    })),
    ...roster.personas.filter((p) => p.shared).map((p) => personaLine(p, `${whose}’s`)),
    ...others.filter((i) => i.state === 'theirs').map((i) => ({ ...copyLine(i, `${whose}’s`), about: i.thread ? 'Their T3 Code thread' : 'In the room · shared with you' })),
  ];
}

function lineWidgets(line: Line, y: number): Widget[] {
  const w = INNER_W - (line.toggle ? SWITCH_W + GAP : 0);
  const out: Widget[] = [button({ x: PAD, y, w, h: ROW }, line.press, line.name, { status: line.about, arrow: line.press !== null && !line.press.startsWith('roster:talk:') })];
  if (line.toggle) out.push({ kind: 'toggle', rect: { x: MENU_W - PAD - SWITCH_W, y, w: SWITCH_W, h: ROW }, target: line.toggle.target, label: '', on: line.toggle.on });
  return out;
}

/** As many to a page as fit in `height` under their headings. */
function pagesOf<T>(items: readonly T[], group: (item: T) => string, height: number): T[][] {
  const pages: T[][] = [[]];
  let used = 0;
  let last = '';
  for (const item of items) {
    const need = PITCH + (group(item) === last ? 0 : HEAD);
    if (used > 0 && used + need > height) {
      pages.push([]);
      used = 0;
      last = '';
    }
    used += PITCH + (group(item) === last ? 0 : HEAD);
    last = group(item);
    pages.at(-1)!.push(item);
  }
  return pages;
}

/** `items` under their headings from `top` down to the footer, a page at a time; where the next thing can stand. */
function listed<T>(out: Widget[], items: readonly T[], top: number, wanted: number, group: (item: T) => string, draw: (item: T, y: number) => Widget[]): number {
  const room = FOOT_Y - top;
  const whole = pagesOf(items, group, room);
  const pages = whole.length > 1 ? pagesOf(items, group, room - PAGER_H - GAP) : whole;
  const page = clampPage(wanted, pages.length, 1);
  let y = top;
  let last = '';
  for (const item of pages[page]!) {
    if (group(item) !== last) {
      out.push(heading(y, (last = group(item))));
      y += HEAD;
    }
    out.push(...draw(item, y));
    y += PITCH;
  }
  if (pages.length < 2) return y;
  pager(out, FOOT_Y - GAP - PAGER_H, page, pages.length, 'roster_ui:page:prev', 'roster_ui:page:next');
  return FOOT_Y;
}

type FootItem = [target: MenuTarget | null, label: string, status?: string | undefined, tone?: 'main' | 'off'];

function footer(out: Widget[], y: number, items: readonly FootItem[]): void {
  items.forEach(([target, label, status, tone], i) =>
    out.push(button(cell(i, items.length, y, FOOT_H), target, label, { center: true, ...(status ? { status } : {}), ...(tone ? { tone } : {}), ...(target ? {} : { dim: true }) })));
}

/** `alone`: this page stands by itself in the room, or the clipboard has a tab of its own beside it. */
function list(state: MenuState, roster: Roster, ui: RosterUi, alone: boolean): Widget[] {
  const out: Widget[] = [];
  const lines = linesOf(roster);
  if (lines.length === 0) out.push(note(BODY_Y + 40, 'No personas yet.'));
  const y = lines.length === 0 ? BODY_Y + 104 : listed(out, lines, BODY_Y, ui.page, (l) => l.group, lineWidgets);
  footer(out, y, [
    ['roster_ui:new', '+ New persona', undefined, 'main'],
    ...(alone ? [] : [['tab:clipboard', 'Clipboard', unseenPictures(state) ? picturesHint(state) : 'Sent text and pictures'] satisfies FootItem]),
    ['roster_ui:more', 'More', 'Activity, clean up'],
  ]);
  return out;
}

function starts(): Widget[] {
  return [
    ...backTo('roster_ui:list', 'Personas', 'New persona'),
    heading(UNDER_BACK, 'Start from'),
    button(row(UNDER_BACK + HEAD, 104), 'roster:new:empty', 'Empty', { status: 'You give it a name, a character and tools', arrow: true }),
    button(row(UNDER_BACK + HEAD + 116, 104), 'roster:new:guppi', 'GUPPI', { status: 'A ready-made one: a ship’s computer', arrow: true }),
  ];
}

function more(state: MenuState, roster: Roster): Widget[] {
  const own = roster.instances.filter((i) => i.state === 'room' || i.state === 'away').length;
  const items: FootItem[] = [
    ['roster:activity', 'Activity', 'What they did, and when'],
    ['roster_ui:copies:', 'All copies', own === 1 ? '1, in the room or away' : `${own}, in the room or away`],
    ['roster:cleanup', 'Clean up', 'Delete many at once'],
    ['open:personas', 'Persona settings', 'For all of them together'],
    ['agent_picture', state.pictureLabel || 'Share what I see', state.pictureStatus || 'A picture of it goes with what you say'],
  ];
  return [
    ...backTo('roster_ui:list', 'Personas', 'More'),
    ...items.map(([target, label, status], i) => button(row(UNDER_BACK + i * PITCH, ROW), target, label, { ...(status ? { status } : {}), arrow: target !== 'agent_picture' })),
  ];
}

/** The copies that can be chosen: what this player may delete or put away. */
const choosable = (roster: Roster, of: string | null): RosterInstance[] =>
  (['room', 'away'] as const).flatMap((state) => roster.instances.filter((i) => i.state === state && (of === null || i.of === of)));

function copies(roster: Roster, ui: RosterUi): Widget[] {
  const persona = roster.personas.find((p) => p.id === ui.of);
  const out = backTo(persona ? `roster_ui:persona:${persona.id}` : 'roster_ui:more', persona ? persona.name : 'More', persona ? 'Its copies' : 'All copies');
  const all = choosable(roster, ui.of);
  const group = (i: RosterInstance): string => (persona ? 'Each has its own conversation and memory' : i.persona);
  // Those of one persona stand together.
  const sorted = persona ? all : [...new Set(all.map(group))].flatMap((g) => all.filter((i) => group(i) === g));
  const { picked } = ui;
  const y = listed(out, sorted, UNDER_BACK, ui.page, group, (i, at) =>
    picked
      ? [{ kind: 'toggle', rect: row(at, ROW), target: `roster_ui:tick:${i.id}`, label: i.name, status: copyLine(i, '').about, on: picked.includes(i.id) }]
      : lineWidgets(copyLine(i, ''), at));
  if (all.length === 0) out.push(note(y + 40, 'None yet.'));
  const foot = all.length === 0 ? y + 104 : y;
  if (picked) {
    const some = (state: RosterInstance['state']): string => all.filter((i) => i.state === state && picked.includes(i.id)).map((i) => i.id).join(',');
    footer(out, foot, [
      ['roster_ui:all', 'All'],
      [some('room') ? `roster:away:${some('room')}` : null, 'Put away'],
      [some('away') ? `roster:back:${some('away')}` : null, 'Bring back'],
      ...(roster.keeps ? [[picked.length ? `roster_ui:ask:${picked.join(',')}` : null, 'Delete…', undefined, 'off'] satisfies FootItem] : []),
      ['roster_ui:done', 'Done'],
    ]);
  } else {
    footer(out, foot, [
      [all.length ? 'roster_ui:select' : null, 'Select…', 'Several at once'],
      ...(persona?.add ? [[`roster:add:${persona.id}`, '+ Another copy', undefined, 'main'] satisfies FootItem] : []),
    ]);
  }
  return out;
}

/** The second press: what goes, and what stays. */
function confirm(roster: Roster, ui: RosterUi): Widget[] {
  const ids = ui.asked ?? [];
  const persona = ui.at === 'persona';
  const names = (persona ? roster.personas : roster.instances).filter((x) => ids.includes(x.id)).map((x) => x.name);
  const y = BODY_Y + 120;
  return [
    heading(y, `Delete ${names.length === 1 ? names[0] : `${names.length} copies`}?`),
    note(y + 56, names.slice(0, 6).join(', ') + (names.length > 6 ? ', …' : '')),
    note(y + 100, persona ? 'For you and whoever shares it with you.' : 'Memories, conversations and panels go with them.'),
    note(y + 144, persona ? 'Its copies stay until you delete those.' : 'The personas they were made from stay.'),
    note(y + 188, 'This cannot be undone.'),
    button(cell(0, 2, y + 260, 104), 'roster_ui:keep', 'Keep', { center: true }),
    button(cell(1, 2, y + 260, 104), `roster:${persona ? 'drop' : 'delete'}:${ids.join(',')}`, 'Delete', { center: true, tone: 'off' }),
  ];
}

export function rosterPage(state: MenuState, ui: RosterUi, alone = false): Widget[] {
  const roster = state.roster ?? EMPTY;
  if (ui.asked) return confirm(roster, ui);
  if (ui.at === 'new') return starts();
  if (ui.at === 'more') return more(state, roster);
  if (ui.at === 'copies') return copies(roster, ui);
  // Deleted meanwhile, its page is gone with it.
  const open = ui.at === 'persona' ? roster.personas.find((p) => p.id === ui.of) : undefined;
  return open ? personaCard(roster, open) : list(state, roster, ui, alone);
}

/** True when `target` only changes what this page shows; `ui` is changed for it. */
export function navigateRoster(target: MenuTarget, ui: RosterUi, state: MenuState): boolean {
  const [kind, verb = '', ...rest] = target.split(':');
  const value = rest.join(':');
  const go = (at: RosterUi['at'], of: string | null = null): void => void Object.assign(ui, { at, of, page: 0, picked: null, asked: null });
  // Passed on, and with it the question or the choosing is over.
  if (kind === 'roster' && ['delete', 'drop', 'away', 'back', 'new'].includes(verb)) {
    if (verb === 'new' || verb === 'drop') go('list');
    ui.asked = null;
    ui.picked = null;
    return false;
  }
  if (kind !== 'roster_ui') return false;
  const roster = state.roster ?? EMPTY;
  if (verb === 'list' || verb === 'new' || verb === 'more') go(verb);
  else if (verb === 'persona' || verb === 'copies') go(verb, value || null);
  else if (verb === 'page') ui.page = Math.max(0, ui.page + (value === 'next' ? 1 : -1));
  else if (verb === 'select') Object.assign(ui, { picked: [], page: 0 });
  else if (verb === 'done') Object.assign(ui, { picked: null, page: 0 });
  else if (verb === 'all') ui.picked = choosable(roster, ui.of).map((i) => i.id);
  else if (verb === 'tick') ui.picked = ui.picked?.includes(value) ? ui.picked.filter((id) => id !== value) : [...(ui.picked ?? []), value];
  else if (verb === 'ask') ui.asked = value.split(',');
  else if (verb === 'keep') ui.asked = null;
  return true;
}
