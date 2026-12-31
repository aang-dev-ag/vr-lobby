/**
 * The Personas page of the wrist menu: the instances there are, in the room or put away, and the personas
 * they are made from. Each is edited or deleted by itself, or several at once.
 */
import { BODY_Y, GAP, INNER_W, MENU_W, PAD, button, cell, clampPage, heading, note, pager, row } from './cells.ts';
import type { MenuState, MenuTarget, Roster, RosterInstance, RosterPersona } from './types.ts';
import type { Widget } from './widgets.ts';

export interface RosterUi {
  tab: 'instances' | 'personas' | 'new';
  page: number;
  /** Set while several are being chosen. */
  picked: readonly string[] | null;
  /** What waits for a second press to be deleted. */
  asked: readonly string[] | null;
}

export const ROSTER_UI: Readonly<RosterUi> = { tab: 'instances', page: 0, picked: null, asked: null };

const PER_PAGE = 5;
const ROW = 84;
const PITCH = 90;
const HEAD = 34;
const LIST_Y = BODY_Y + 88;
const PAGER_Y = BODY_Y + 612;
const FOOT_Y = BODY_Y + 684;

const EMPTY: Roster = { instances: [], personas: [], friend: null, keeps: true };

const STATE = { room: 'In the room', away: 'Put away', theirs: 'Theirs', visitor: 'Visiting' } as const;

/** In the order they are listed: by where they come from, and those put away last. */
const ORDER = ['room', 'visitor', 'theirs', 'away'] as const;
const sorted = (of: readonly RosterInstance[]): RosterInstance[] => ORDER.flatMap((state) => of.filter((i) => i.state === state));

/** The default assistant where it is not in the room is listed with one's own, to add it from. */
type Listed = RosterInstance | RosterPersona;

function listOf(roster: Roster, personas: boolean): readonly Listed[] {
  if (personas) return roster.personas;
  const all = sorted(roster.instances);
  if (!roster.missing) return all;
  const at = all.filter((i) => i.state === 'room').length;
  return [...all.slice(0, at), roster.missing, ...all.slice(at)];
}

/** The heading an item stands under. */
function groupOf(item: Listed, personas: boolean, friend: string | null): string {
  const whose = friend ?? 'your friend';
  if (personas) return 'shared' in item && item.shared ? `Shared by ${whose}` : 'Templates · + Add puts a new instance in the room';
  const state = 'state' in item ? item.state : 'room';
  if (state === 'visitor') return 'Guests · came in by themselves';
  if (state === 'theirs') return `${friend ?? 'Your friend'}’s · shared with you`;
  return state === 'away' ? 'Yours · put away' : 'Yours · press a name to talk to it';
}

/** As many to a page as fit under their headings. */
function pagesOf(items: readonly Listed[], group: (item: Listed) => string): Listed[][] {
  const pages: Listed[][] = [[]];
  let used = 0;
  let last = '';
  for (const item of items) {
    const under = group(item);
    let page = pages[pages.length - 1]!;
    if (page.length === PER_PAGE || used + PITCH + (under === last ? 0 : HEAD) > PAGER_Y - LIST_Y) {
      pages.push((page = []));
      used = 0;
      last = '';
    }
    used += PITCH + (under === last ? 0 : HEAD);
    last = under;
    page.push(item);
  }
  return pages;
}

/** What can be ticked: what this player may delete or put away. */
function choosable(roster: Roster, ui: RosterUi): string[] {
  return ui.tab === 'personas'
    ? roster.personas.filter((p) => !p.fixed).map((p) => p.id)
    : sorted(roster.instances).filter((i) => i.state === 'room' || i.state === 'away').map((i) => i.id);
}

function footer(out: Widget[], y: number, items: ReadonlyArray<[target: MenuTarget | null, label: string, tone?: 'main' | 'off']>): void {
  items.forEach(([target, label, tone], i) =>
    out.push(button(cell(i, items.length, y, 76), target, label, { center: true, ...(tone ? { tone } : {}), ...(target ? {} : { dim: true }) })));
}

/** A name with what it is, and its own buttons to the right of it. */
function object(y: number, name: string, about: string, press: MenuTarget | null, buttons: ReadonlyArray<[MenuTarget, string, number, ('main' | 'off')?]>, on = false): Widget[] {
  const used = buttons.reduce((w, [, , width]) => w + width + GAP, 0);
  const out: Widget[] = [button({ x: PAD, y, w: INNER_W - used, h: ROW }, press, name, { status: about, ...(on ? { tone: 'on' } : {}) })];
  let x = MENU_W - PAD - used + GAP;
  for (const [target, label, width, tone] of buttons) {
    out.push(button({ x, y, w: width, h: ROW }, target, label, { center: true, ...(tone ? { tone } : {}) }));
    x += width + GAP;
  }
  return out;
}

function instanceAbout(i: RosterInstance, friend: string | null): string {
  if (i.state === 'theirs') return i.thread ? `${friend ?? 'Your friend'}’s T3 Code thread` : `${friend ?? 'Your friend'}’s · from ${i.persona}`;
  if (i.state === 'visitor') return i.thread ? 'T3 Code thread · Put away settles it' : 'A program that connected by itself';
  if (i.why) return `${i.why.replace(/\.$/, '')} · from ${i.persona}`;
  const first = i.state === 'room' ? (i.status ?? STATE.room) : i.about ? `“${i.about}”` : STATE.away;
  return `${first} · from ${i.persona}${i.older ? ', older version' : ''}`;
}

function instanceRow(i: RosterInstance, roster: Roster, y: number): Widget[] {
  const talk: MenuTarget | null = i.talk === undefined ? null : `roster:talk:${i.talk}`;
  const buttons: Array<[MenuTarget, string, number, ('main' | 'off')?]> = [];
  if (i.state === 'room') buttons.push([`roster:away:${i.id}`, 'Put away', 170]);
  if (i.state === 'visitor') buttons.push([`roster:dismiss:${i.talk ?? i.id}`, 'Put away', 170]);
  if (i.state === 'away') buttons.push([`roster:back:${i.id}`, 'Bring back', 170, 'main']);
  if (i.state === 'room' || i.state === 'away') {
    buttons.push([`roster:open:${i.id}`, 'Edit', 110]);
    if (roster.keeps) buttons.push([`roster_ui:ask:${i.id}`, 'Delete', 130, 'off']);
  }
  return object(y, i.talking ? `● ${i.name}` : i.name, instanceAbout(i, roster.friend), talk, buttons, i.talking);
}

function personaRow(p: RosterPersona, y: number): Widget[] {
  const buttons: Array<[MenuTarget, string, number, ('main' | 'off')?]> = [];
  if (p.add) buttons.push([`roster:add:${p.id}`, '+ Add', 140, 'main']);
  if (!p.fixed) buttons.push([`roster:edit:${p.id}`, 'Edit', 110], [`roster_ui:ask:${p.id}`, 'Delete', 130, 'off']);
  // The Assistant's own page: what it runs on.
  else buttons.push([`roster:edit:${p.id}`, 'Runs on', 150]);
  return object(y, p.name, p.about, null, buttons);
}

/** The second press: what goes, and what stays. */
function confirm(roster: Roster, ui: RosterUi, out: Widget[]): void {
  const ids = ui.asked ?? [];
  const personas = ui.tab === 'personas';
  const names = (personas ? roster.personas : roster.instances).filter((x) => ids.includes(x.id)).map((x) => x.name);
  const y = BODY_Y + 120;
  out.push(heading(y, `Delete ${names.length === 1 ? names[0] : `${names.length} ${personas ? 'personas' : 'instances'}`}?`));
  out.push(note(y + 56, names.slice(0, 6).join(', ') + (names.length > 6 ? ', …' : '')));
  out.push(note(y + 100, personas ? 'For you and whoever shares them with you.' : 'Memories, conversations and panels go with them.'));
  out.push(note(y + 144, personas ? 'Instances made from them stay until you delete those.' : 'The personas they were made from stay.'));
  out.push(note(y + 188, 'This cannot be undone.'));
  out.push(button(cell(0, 2, y + 260, 104), 'roster_ui:keep', 'Keep', { center: true }));
  out.push(button(cell(1, 2, y + 260, 104), `roster:${personas ? 'drop' : 'delete'}:${ids.join(',')}`, 'Delete', { center: true, tone: 'off' }));
}

function starts(out: Widget[]): void {
  const y = BODY_Y + 100;
  out.push(heading(y, 'New persona · start from'));
  out.push(button(row(y + 40, 104), 'roster:new:empty', 'Empty', { status: 'You give it a name, a character and tools' }));
  out.push(button(row(y + 156, 104), 'roster:new:guppi', 'GUPPI', { status: 'A ready-made one: a ship’s computer' }));
}

export function rosterPage(state: MenuState, ui: RosterUi): Widget[] {
  const roster = state.roster ?? EMPTY;
  const personas = ui.tab !== 'instances';
  const out: Widget[] = [
    { kind: 'choice', rect: cell(0, 2, BODY_Y, 76), target: 'roster_ui:tab:instances', label: `In the room · ${roster.instances.length}`, selected: !personas },
    { kind: 'choice', rect: cell(1, 2, BODY_Y, 76), target: 'roster_ui:tab:personas', label: `Personas · ${roster.personas.length}`, selected: personas },
  ];
  if (ui.asked) {
    confirm(roster, ui, out);
    return out;
  }
  if (ui.tab === 'new') {
    starts(out);
    return out;
  }
  const all = listOf(roster, personas);
  const ticks = choosable(roster, ui);
  const listed = ui.picked ? all.filter((x) => ticks.includes(x.id)) : all;
  const under = (item: Listed): string => groupOf(item, personas, roster.friend);
  const pages = pagesOf(listed, under);
  const page = clampPage(ui.page, pages.length, 1);
  let y = LIST_Y;
  let group = '';
  for (const item of pages[page]!) {
    if (under(item) !== group) {
      out.push(heading(y, (group = under(item))));
      y += HEAD;
    }
    if (ui.picked) {
      const about = 'state' in item ? `${STATE[item.state]} · from ${item.persona}` : item.about;
      out.push({ kind: 'toggle', rect: row(y, ROW), target: `roster_ui:tick:${item.id}`, label: item.name, status: about, on: ui.picked.includes(item.id) });
    } else if ('state' in item) out.push(...instanceRow(item, roster, y));
    else if (personas) out.push(...personaRow(item, y));
    else out.push(...object(y, item.name, 'Your default assistant · not in the room', null, [[`roster:add:${item.id}`, '+ Add', 140, 'main']]));
    y += PITCH;
  }
  if (listed.length === 0) {
    out.push(note(LIST_Y + 120, personas ? 'No personas yet.' : 'Nobody is here yet.'));
    if (!personas) out.push(note(LIST_Y + 164, 'Make a persona, then add it to the room.'));
  }
  pager(out, PAGER_Y, page, pages.length, 'roster_ui:page:prev', 'roster_ui:page:next');

  if (ui.picked) {
    const chosen = ui.picked.join(',');
    const none = ui.picked.length === 0;
    const some = (state: RosterInstance['state']): string => roster.instances.filter((i) => i.state === state && ui.picked!.includes(i.id)).map((i) => i.id).join(',');
    footer(out, FOOT_Y, [
      ['roster_ui:all', 'All'],
      ...(personas ? [] : [
        [some('room') ? (`roster:away:${some('room')}` as const) : null, 'Put away'],
        [some('away') ? (`roster:back:${some('away')}` as const) : null, 'Bring back'],
      ] as Array<[MenuTarget | null, string]>),
      ...(roster.keeps || personas ? [[none ? null : (`roster_ui:ask:${chosen}` as const), 'Delete…', 'off'] as [MenuTarget | null, string, 'off']] : []),
      ['roster_ui:done', 'Done'],
    ]);
    return out;
  }
  footer(out, FOOT_Y, personas
    ? [['roster_ui:tab:new', '+ New persona', 'main'], [ticks.length ? 'roster_ui:select' : null, 'Select…'], ['roster:activity', 'Activity']]
    : [[ticks.length ? 'roster_ui:select' : null, 'Select…'], ['roster:activity', 'Activity'], ['agent_picture', state.pictureLabel || 'Share what I see']]);
  return out;
}

/** True when `target` only changes what this page shows; `ui` is changed for it. */
export function navigateRoster(target: MenuTarget, ui: RosterUi, state: MenuState): boolean {
  const [kind, verb = '', ...rest] = target.split(':');
  const value = rest.join(':');
  // Passed on, and with it the question or the choosing is over.
  if (kind === 'roster' && ['delete', 'drop', 'away', 'back', 'new'].includes(verb)) {
    ui.asked = null;
    ui.picked = null;
    if (verb === 'new') ui.tab = 'personas';
    return false;
  }
  if (kind !== 'roster_ui') return false;
  const roster = state.roster ?? EMPTY;
  if (verb === 'tab') Object.assign(ui, { tab: value as RosterUi['tab'], page: 0, picked: null, asked: null });
  else if (verb === 'page') ui.page = Math.max(0, ui.page + (value === 'next' ? 1 : -1));
  else if (verb === 'select') Object.assign(ui, { picked: [], page: 0 });
  else if (verb === 'done') Object.assign(ui, { picked: null, page: 0 });
  else if (verb === 'all') ui.picked = choosable(roster, ui);
  else if (verb === 'tick') ui.picked = ui.picked?.includes(value) ? ui.picked.filter((id) => id !== value) : [...(ui.picked ?? []), value];
  else if (verb === 'ask') ui.asked = value.split(',');
  else if (verb === 'keep') ui.asked = null;
  return true;
}
