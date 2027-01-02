/**
 * The Personas page of the wrist menu: two explicit tabs (`In the room` | `All`),
 * opening quick sheets (`instanceCard.ts`, `personaCard.ts`) with no ambiguous switches.
 */
import { BODY_BOTTOM, BODY_Y, GAP, INNER_W, MENU_W, PAD, TITLE_H, button, cell, clampPage, heading, note, pager, row } from './cells.ts';
import { instanceCard } from './instanceCard.ts';
import type { RosterUi } from './menuUi.ts';
import { personaCard } from './personaCard.ts';
import { picturesHint, unseenPictures } from './picturesList.ts';
import { backTo, copiesOf } from './rosterParts.ts';
import type { MenuState, MenuTarget, Roster, RosterInstance, RosterPersona } from './types.ts';
import type { Widget } from './widgets.ts';

const ROW = 92;
const PITCH = ROW + GAP;
const HEAD = 34;
const SEG_H = 64;
const TAB_BODY_Y = BODY_Y + SEG_H + GAP;
const FOOT_H = 84;
const FOOT_Y = BODY_BOTTOM - FOOT_H;
const PAGER_H = 64;
const ACT_W = 192;
const UNDER_BACK = BODY_Y + TITLE_H + GAP;

const EMPTY: Roster = { instances: [], personas: [], friend: null, keeps: true };

const isStanding = (i: RosterInstance): boolean => i.state === 'room' || i.state === 'visitor' || i.state === 'theirs';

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

function tabsBar(roster: Roster, active: 'room' | 'library'): Widget[] {
  const standingCount = roster.instances.filter(isStanding).length;
  return [
    button(cell(0, 2, BODY_Y, SEG_H), 'roster_ui:room', `In the room (${standingCount})`, { center: true, ...(active === 'room' ? { tone: 'on' as const } : {}) }),
    button(cell(1, 2, BODY_Y, SEG_H), 'roster_ui:library', `All (${roster.personas.length})`, { center: true, ...(active === 'library' ? { tone: 'on' as const } : {}) }),
  ];
}

function roomStatus(i: RosterInstance): string {
  if (i.state === 'visitor') return i.elsewhere ? 'In another room' : i.thread ? 'T3 Code thread' : 'Connected guest';
  if (i.state === 'theirs') return i.thread ? 'Shared T3 Code thread' : 'Shared with you';
  const parts = [i.elsewhere ? 'In another room' : i.paused ? 'Paused' : i.status || 'Waiting for you'];
  if (i.older) parts.push('⚠ Outdated');
  return parts.join(' · ');
}

function roomView(state: MenuState, roster: Roster, ui: RosterUi, alone: boolean): Widget[] {
  const whose = roster.friend ?? 'Your friend';
  const out = tabsBar(roster, 'room');
  const items: Array<{ group: string; inst: RosterInstance }> = [
    ...roster.instances.filter((i) => i.state === 'room').map((inst) => ({ group: 'Yours', inst })),
    ...roster.instances.filter((i) => i.state === 'visitor').map((inst) => ({ group: 'Guests · came in by themselves', inst })),
    ...roster.instances.filter((i) => i.state === 'theirs').map((inst) => ({ group: `${whose}’s`, inst })),
  ];
  if (items.length === 0) {
    out.push(note(TAB_BODY_Y + 40, 'Nothing standing in the room — open All above to bring one back.'));
  } else {
    listed(out, items, TAB_BODY_Y, ui.page, (x) => x.group, ({ inst }, y) => [
      button(row(y, ROW), `roster_ui:instance:${inst.id}`, inst.talking ? `● ${inst.name}` : inst.name, {
        status: roomStatus(inst),
        arrow: true,
        ...(inst.older ? { tone: 'main' } : {}),
      }),
    ]);
  }
  footer(out, FOOT_Y, [
    ['roster:studio', 'Studio ↗', 'Full editor', 'main'],
    ['roster_ui:more', 'More', 'Activity, clean up'],
    ...(alone ? [] : [['tab:clipboard', 'Clipboard', unseenPictures(state) ? picturesHint(state) : 'Sent text & pictures'] satisfies FootItem]),
  ]);
  return out;
}

function personaRowAction(roster: Roster, p: RosterPersona): { label: string; target: MenuTarget; tone?: 'main' } | null {
  const mine = copiesOf(roster, p.id);
  const inRoom = mine.filter((i) => i.state === 'room' && !i.elsewhere);
  if (inRoom.length === 1) return { label: 'Manage ›', target: `roster_ui:instance:${inRoom[0]!.id}` };
  if (inRoom.length > 1) return { label: 'Instances ›', target: `roster_ui:copies:${p.id}` };
  const elsewhere = mine.find((i) => i.elsewhere && i.talk !== undefined);
  if (elsewhere) return { label: 'Bring here', target: `roster:come:${elsewhere.talk!}`, tone: 'main' };
  const away = mine.find((i) => i.state === 'away');
  if (away && !p.shared) return { label: 'Bring back', target: `roster:back:${away.id}`, tone: 'main' };
  if (p.add) return { label: '+ Spawn', target: `roster:add:${p.id}`, tone: 'main' };
  return null;
}

function libraryStatus(roster: Roster, p: RosterPersona): string {
  const copies = copiesOf(roster, p.id);
  const here = copies.filter((i) => (i.state === 'room' || i.state === 'theirs') && !i.elsewhere).length;
  const elsewhere = copies.filter((i) => i.elsewhere).length;
  const away = copies.filter((i) => i.state === 'away').length;
  const bits: string[] = [];
  if (here > 0) bits.push(`${here} in room`);
  else if (elsewhere > 0) bits.push('In another room');
  if (away > 0) bits.push(`${away} saved`);
  if (bits.length === 0) bits.push('Not in room');
  if (p.outdatedCount) bits.push(`⚠ ${p.outdatedCount} outdated`);
  if (p.shared) bits.push('shared');
  return bits.join(' · ');
}

function libraryView(state: MenuState, roster: Roster, ui: RosterUi, alone: boolean): Widget[] {
  const whose = roster.friend ?? 'Your friend';
  const out = tabsBar(roster, 'library');
  const items: Array<{ group: string; persona: RosterPersona }> = [
    ...roster.personas.filter((p) => !p.shared).map((persona) => ({ group: 'Your personas', persona })),
    ...roster.personas.filter((p) => p.shared).map((persona) => ({ group: `${whose}’s personas`, persona })),
  ];
  if (items.length === 0) {
    out.push(note(TAB_BODY_Y + 40, 'No personas yet.'));
  } else {
    listed(out, items, TAB_BODY_Y, ui.page, (x) => x.group, ({ persona: p }, y) => {
      const act = personaRowAction(roster, p);
      if (act === null) {
        return [button(row(y, ROW), `roster_ui:persona:${p.id}`, p.name, { status: libraryStatus(roster, p), arrow: true })];
      }
      return [
        button({ x: PAD, y, w: INNER_W - ACT_W - GAP, h: ROW }, `roster_ui:persona:${p.id}`, p.name, { status: libraryStatus(roster, p), arrow: true }),
        button({ x: MENU_W - PAD - ACT_W, y, w: ACT_W, h: ROW }, act.target, act.label, { center: true, ...(act.tone ? { tone: act.tone } : {}) }),
      ];
    });
  }
  footer(out, FOOT_Y, [
    ['roster_ui:new', '+ New persona', undefined, 'main'],
    ['roster_ui:more', 'More', 'Activity, clean up'],
    ...(alone ? [] : [['tab:clipboard', 'Clipboard', unseenPictures(state) ? picturesHint(state) : 'Sent text & pictures'] satisfies FootItem]),
  ]);
  return out;
}

function starts(): Widget[] {
  return [
    ...backTo('roster_ui:library', 'All personas', 'New persona'),
    heading(UNDER_BACK, 'Start from'),
    button(row(UNDER_BACK + HEAD, 104), 'roster:new:empty', 'Empty', { status: 'You give it a name, a character and tools', arrow: true }),
    button(row(UNDER_BACK + HEAD + 116, 104), 'roster:new:guppi', 'GUPPI', { status: 'A ready-made one: a ship’s computer', arrow: true }),
  ];
}

function more(state: MenuState, roster: Roster): Widget[] {
  const own = roster.instances.filter((i) => i.state === 'room' || i.state === 'away').length;
  const items: FootItem[] = [
    ['roster:studio', 'Open Personas Studio ↗', 'Full editor window'],
    ['roster:activity', 'Activity log', 'What they did, and when'],
    ['roster_ui:copies:', 'All instances', own === 1 ? '1, in the room or away' : `${own}, in the room or away`],
    ['roster:cleanup', 'Clean up', 'Delete many at once'],
    ['open:personas', 'Persona settings', 'For all of them together'],
    ['agent_picture', state.pictureLabel || 'Share what I see', state.pictureStatus || 'A picture of it goes with what you say'],
  ];
  const itemH = 88;
  const itemPitch = itemH + 10;
  return [
    ...backTo('roster_ui:library', 'All personas', 'More'),
    ...items.map(([target, label, status], i) => button(row(UNDER_BACK + i * itemPitch, itemH), target, label, { ...(status ? { status } : {}), arrow: target !== 'agent_picture' })),
  ];
}

/** The copies that can be chosen: what this player may delete or put away. */
const choosable = (roster: Roster, of: string | null): RosterInstance[] =>
  (['room', 'away'] as const).flatMap((state) => roster.instances.filter((i) => i.state === state && (of === null || i.of === of)));

function copyLabel(i: RosterInstance): string {
  if (i.elsewhere) return i.older ? 'In another room · Outdated' : 'In another room';
  if (i.state === 'room') return `In the room${i.older ? ' · Outdated' : ''}`;
  return i.why?.replace(/\.$/, '') ?? (i.about ? `Away · “${i.about}”` : 'Away');
}

function copies(roster: Roster, ui: RosterUi): Widget[] {
  const persona = roster.personas.find((p) => p.id === ui.of);
  const out = backTo(persona ? `roster_ui:persona:${persona.id}` : 'roster_ui:more', persona ? persona.name : 'More', persona ? 'Its instances' : 'All instances');
  const all = choosable(roster, ui.of);
  const group = (i: RosterInstance): string => (persona ? 'Each has its own conversation and memory' : i.persona);
  const sorted = persona ? all : [...new Set(all.map(group))].flatMap((g) => all.filter((i) => group(i) === g));
  const { picked } = ui;
  const y = listed(out, sorted, UNDER_BACK, ui.page, group, (i, at) =>
    picked
      ? [{ kind: 'toggle', rect: row(at, ROW), target: `roster_ui:tick:${i.id}`, label: i.name, status: copyLabel(i), on: picked.includes(i.id) }]
      : [button(row(at, ROW), `roster_ui:instance:${i.id}`, i.name, { status: copyLabel(i), arrow: true })]);
  if (all.length === 0) out.push(note(y + 40, 'None yet.'));
  const foot = all.length === 0 ? y + 104 : Math.min(y, FOOT_Y);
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
      ...(persona?.add ? [[`roster:add:${persona.id}`, '+ Spawn', undefined, 'main'] satisfies FootItem] : []),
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
    heading(y, `Delete ${names.length === 1 ? names[0] : `${names.length} instances`}?`),
    note(y + 56, names.slice(0, 6).join(', ') + (names.length > 6 ? ', …' : '')),
    note(y + 100, persona ? 'For you and whoever shares it with you.' : 'Memories, conversations and panels go with them.'),
    note(y + 144, persona ? 'Its instances stay until you delete those.' : 'The personas they were made from stay.'),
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
  if (ui.at === 'instance') {
    const inst = roster.instances.find((i) => i.id === ui.of);
    if (inst) return instanceCard(roster, inst);
  }
  if (ui.at === 'persona') {
    const open = roster.personas.find((p) => p.id === ui.of);
    if (open) return personaCard(roster, open);
  }
  if (ui.at === 'library') return libraryView(state, roster, ui, alone);
  if (roster.instances.length === 0) return libraryView(state, roster, ui, alone);
  return roomView(state, roster, ui, alone);
}

/** True when `target` only changes what this page shows; `ui` is changed for it. */
export function navigateRoster(target: MenuTarget, ui: RosterUi, state: MenuState): boolean {
  const [kind, verb = '', ...rest] = target.split(':');
  const value = rest.join(':');
  const go = (at: RosterUi['at'], of: string | null = null): void => void Object.assign(ui, { at, of, page: 0, picked: null, asked: null });
  if (kind === 'roster' && ['delete', 'drop', 'away', 'back', 'new', 'dismiss'].includes(verb)) {
    if (verb === 'new' || verb === 'drop') go('library');
    else if (verb === 'away' || verb === 'dismiss') go('room');
    ui.asked = null;
    ui.picked = null;
    return false;
  }
  if (kind !== 'roster_ui') return false;
  const roster = state.roster ?? EMPTY;
  if (verb === 'list' || verb === 'room') go('room');
  else if (verb === 'library' || verb === 'new' || verb === 'more') go(verb);
  else if (verb === 'persona' || verb === 'instance' || verb === 'copies') go(verb, value || null);
  else if (verb === 'page') ui.page = Math.max(0, ui.page + (value === 'next' ? 1 : -1));
  else if (verb === 'select') Object.assign(ui, { picked: [], page: 0 });
  else if (verb === 'done') Object.assign(ui, { picked: null, page: 0 });
  else if (verb === 'all') ui.picked = choosable(roster, ui.of).map((i) => i.id);
  else if (verb === 'tick') ui.picked = ui.picked?.includes(value) ? ui.picked.filter((id) => id !== value) : [...(ui.picked ?? []), value];
  else if (verb === 'ask') ui.asked = value.split(',');
  else if (verb === 'keep') ui.asked = null;
  return true;
}
