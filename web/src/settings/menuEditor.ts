/**
 * The menu editor, a panel of its own in the room (screen/pinnedPanels.ts): the player's menu at the left with a
 * handle on each thing, every setting there is at the right, and their menus at the bottom (drawn and laid out by
 * xr/menu/editorPage.ts). The menu it shows is the one on the wrist, which changes as it is edited.
 */
import { createFieldInput } from '../persona/field.ts';
import type { PanelSource } from '../screen/pinnedPanels.ts';
import type { Aim, Grip } from '../ui/flatPanel.ts';
import { paintPanel } from '../ui/paint.ts';
import { PALETTE, SPACE } from '../ui/theme.ts';
import { dropAt, EDITOR_H, EDITOR_PANES, EDITOR_W, editorLayout, editorRect, editorTargetAt, type Drop, type EditorLayout, type EditorPane, type EditorView, type PaletteRow } from '../xr/menu/editorPage.ts';
import type { MenuState, MenuTarget, PartWidth } from '../xr/menu/types.ts';
import { paintWidgets, widgetKey } from '../xr/menu/widgets.ts';
import { Face } from '../xr/wrist.ts';
import { DEFAULT_MENU, DEFAULT_PROFILE, isList, isPart, item, PARTS, placesIn, PROFILE_LIMITS, type Place, type Profile } from './menuDocument.ts';
import { LISTS, profileView, useLabel } from './profileView.ts';
import { named, placeable } from './menuLayout.ts';
import { found, type ConfigModel } from './menuModel.ts';
import { chooseProfile, chosenProfile, createProfile, currentProfile, deleteProfile, findProfile, profiles, saveProfile } from './menuProfiles.ts';
import { addItem, addSubTab, addTab, allPlaces, changeItem, findItem, findTab, itemsIn, liftTab, moveItem, moveTab, nestTab, noNest, noRoom, removeItem, removeTab, renameTab, sameZone, tabWith, type Zone } from './profileEdit.ts';
import { grouped, SECTIONS, type Setting } from './registry.ts';

/** How often it is looked over for what changed elsewhere. */
const LOOK_MS = 200;
/** How long something is held on ◀ or ▶ before the page is turned again. */
const TURN_MS = 700;
const UNDO = 50;
/** The part of the list with what is no setting. */
const MENU_PARTS = 'parts';
const WELCOME = 'Press a thing in the list to add it, or drag it by its dots';

/** How high it is for its width. */
export const EDITOR_ASPECT = EDITOR_H / EDITOR_W;

export interface MenuEditorPage {
  settings: () => ConfigModel;
  /** What the wrist menu is told of the lobby. */
  state: () => MenuState | null;
  /** The menu on the wrist is another now, or has other things on it. */
  changed: () => void;
  close: () => void;
  now?: () => number;
}

/** What the editor opens with: one of the player's menus to edit, or the question what a new one starts from. */
export type EditorStart = { edit: string } | 'new' | null;

interface Held {
  kind: 'tab' | 'sub' | 'part';
  /** What it is on the menu, or else what of the list. */
  id: string | null;
  use: string | null;
  name: string;
  from: { x: number; y: number };
  at: { x: number; y: number };
  drop: Drop | null;
  turned: number;
}

/** What is being typed: what to look for, or a name. */
interface Typing {
  what: 'search' | 'name';
  value: string;
}

export function createMenuEditor(page: MenuEditorPage) {
  const now = page.now ?? ((): number => performance.now());
  const field = createFieldInput();
  const history = new Map<string, { back: Profile[]; on: Profile[] }>();
  let shown = chosenProfile();
  let tab = 0;
  /** Which of its sub tabs, where it has some. */
  let sub = 0;
  let tabPage = 0;
  let selected: string | null = null;
  let asking: { kind: 'new' } | { kind: 'delete'; id: string } | { kind: 'menu' } | null = null;
  let section: string = MENU_PARTS;
  let listPage = 0;
  let query = '';
  let typing: Typing | null = null;
  let said = '';
  let held: Held | null = null;
  let layout: EditorLayout | null = null;
  let looked = -Infinity;
  let dirty = true;

  const face = new Face<MenuTarget>({
    size: { w: EDITOR_W, h: EDITOR_H },
    at: (x, y) => (layout ? editorTargetAt(layout, x, y) : null),
    does: (target) => press(target),
    grabs: (target, at) => grab(target, at),
    worn: false,
  });

  const openTab = (profile: Profile) => profile.tabs[Math.min(tab, profile.tabs.length - 1)]!;
  const openPlace = (profile: Profile): Place => {
    const places = placesIn(openTab(profile));
    return places[Math.min(sub, places.length - 1)]!;
  };
  const here = (profile: Profile): Zone => ({ tab: openPlace(profile).id });

  // --- What there is to put on a menu

  const partRows = (): PaletteRow[] => (Object.keys(PARTS) as Array<keyof typeof PARTS>).map((use) => ({ use, name: PARTS[use].name, on: false }));

  function listRows(model: ConfigModel): PaletteRow[] {
    const profile = currentProfile();
    const used = new Set(profile ? [...profile.dock, ...allPlaces(profile).flatMap((t) => t.items)].map((i) => i.use) : []);
    const rowOfUse = (use: string, name: string): PaletteRow => ({ use, name, on: used.has(use) });
    const setting = (s: Setting): PaletteRow => rowOfUse(s.key, s.label);
    const words = query.trim().toLowerCase();
    if (typing?.what === 'search' || words !== '') {
      if (words === '') return [];
      const has = (r: PaletteRow): boolean => 'use' in r && r.name.toLowerCase().includes(words);
      return [...partRows().filter(has), ...Object.entries(LISTS).map(([use, name]) => rowOfUse(use, name)).filter(has), ...found({ ...model, query }).filter(({ setting: s }) => placeable(s)).map(({ setting: s }) => setting(s))];
    }
    if (section === MENU_PARTS) return [{ heading: 'Parts of the menu' }, ...partRows(), { heading: 'Lists that fill themselves' }, ...Object.entries(LISTS).map(([use, name]) => rowOfUse(use, name))];
    return grouped(model.settings.filter(placeable), section as Setting['section']).flatMap(([group, settings]): PaletteRow[] => [
      { heading: group },
      ...(settings.length > 1 ? [rowOfUse(`@${section}/${group}`, `All of “${group}”`)] : []),
      ...settings.map(setting),
    ]);
  }

  function pane(model: ConfigModel, profile: Profile | null): EditorPane {
    const typed = typing?.what === 'name' ? typing.value : null;
    if (asking?.kind === 'new') return { kind: 'new', from: [{ id: DEFAULT_PROFILE, name: 'Default' }, ...profiles().map(({ id, name }) => ({ id, name }))] };
    if (asking?.kind === 'delete') return { kind: 'delete', id: asking.id, name: findProfile(asking.id)?.name ?? '' };
    if (!profile) return { kind: 'locked', canAdd: profiles().length < PROFILE_LIMITS.profiles };
    if (asking?.kind === 'menu') return { kind: 'menu', name: profile.name, typing: typed };
    const inTab = selected === null ? undefined : findTab(profile, selected);
    if (inTab) return tabPane(profile, inTab, typed);
    const at = selected === null ? null : findItem(profile, selected);
    if (at) {
      const { use, name, width, tall } = at.item;
      const setting = model.settings.find((s) => s.key === use);
      return {
        kind: 'item',
        name: name ?? useLabel(use, model.settings),
        typing: typed,
        width: isList(use) ? null : width,
        tall: tall === true,
        zones: [...profile.tabs.map((t) => ({ id: t.id, label: t.name, on: at.zone !== 'dock' && tabWith(profile, at.zone.tab) === t })), { id: 'dock', label: 'Bottom bar', on: at.zone === 'dock' }],
        subs: (at.zone === 'dock' ? [] : (tabWith(profile, at.zone.tab)?.tabs ?? [])).map((s) => ({ id: s.id, label: s.name, on: sameZone(at.zone, { tab: s.id }) })),
        note: setting?.help ?? (isPart(use) || named(model.settings, use).length > 0 ? '' : 'It is not here now. It shows on the wrist once it is'),
      };
    }
    return { kind: 'list', query, searching: typing?.what === 'search', sections: [{ id: MENU_PARTS, label: 'Basics' }, ...SECTIONS.map(({ id, label }) => ({ id, label }))], section, rows: listRows(model), page: listPage };
  }

  function tabPane(profile: Profile, { id, name }: Place, typed: string | null): EditorPane {
    const parent = tabWith(profile, id);
    const isSub = parent?.id !== id;
    const whole = !isSub && Boolean(parent?.tabs);
    return {
      kind: 'tab',
      name,
      typing: typed,
      removable: isSub || profile.tabs.length > 1,
      sub: isSub,
      into: whole ? [] : profile.tabs.filter((t) => t.id !== id).map((t) => ({ id: t.id, label: t.name, on: isSub && t === parent })),
      canLift: isSub && profile.tabs.length < PROFILE_LIMITS.tabs,
      note: whole ? 'It has sub tabs of its own, so it cannot be one' : '',
    };
  }

  function view(): EditorView | null {
    const state = page.state();
    if (!state) return null;
    const profile = currentProfile();
    const seen = profile ?? DEFAULT_MENU;
    const model = page.settings();
    const steps = history.get(shown);
    return {
      state,
      own: profileView(seen, model),
      locked: profile === null,
      at: { tab: seen.tabs.indexOf(openTab(seen)), sub: placesIn(openTab(seen)).indexOf(openPlace(seen)) },
      page: tabPage,
      selected: held?.id ?? selected,
      menus: [{ id: DEFAULT_PROFILE, name: 'Default', locked: true, chosen: profile === null }, ...profiles().map(({ id, name }) => ({ id, name, locked: false, chosen: id === profile?.id }))],
      canAddMenu: profiles().length < PROFILE_LIMITS.profiles,
      canAddTab: profile !== null && profile.tabs.length < PROFILE_LIMITS.tabs,
      canAddSub: profile !== null && (openTab(profile).tabs?.length ?? 0) < PROFILE_LIMITS.subTabs,
      canUndo: (steps?.back.length ?? 0) > 0,
      canRedo: (steps?.on.length ?? 0) > 0,
      said: held ? holding(held) : said || (profile ? WELCOME : ''),
      pane: pane(model, profile),
    };
  }

  function holding({ name, drop, id, kind }: Held): string {
    if (kind === 'tab') return `“${name}”: let go between the tabs`;
    if (kind === 'sub') return `“${name}”: let go between the sub tabs, or on a tab to put it in there`;
    if (drop?.to === 'off' && id !== null) return `Let go here to take “${name}” off`;
    return `“${name}”: let go where the line is, or on a tab`;
  }

  // --- Changing it

  /** Keeps what a step made of the menu; `why`: what is said where it made nothing. */
  function step(next: Profile, words: string, why = ''): boolean {
    const before = currentProfile();
    if (!before) return false;
    if (next === before) {
      said = why;
      return false;
    }
    if (!saveProfile(next)) {
      said = 'This menu is full: take something off first';
      return false;
    }
    const steps = history.get(before.id) ?? { back: [], on: [] };
    steps.back = [...steps.back, before].slice(-UNDO);
    steps.on = [];
    history.set(before.id, steps);
    said = words;
    page.changed();
    return true;
  }

  function unstep(from: 'back' | 'on', to: 'back' | 'on'): void {
    const before = currentProfile();
    const steps = before && history.get(before.id);
    const next = steps?.[from].pop();
    if (!before || !steps || !next) return;
    steps[to].push(before);
    saveProfile(next);
    selected = null;
    said = from === 'back' ? 'Undone' : 'Done again';
    page.changed();
  }

  /** Another menu is before the player: nothing of the last one is chosen. */
  function fresh(): void {
    shown = chosenProfile();
    tab = sub = tabPage = 0;
    selected = null;
    asking = null;
  }

  function choose(id: string): void {
    chooseProfile(id);
    fresh();
    said = id === DEFAULT_PROFILE ? '' : 'This menu is on your wrist now';
    page.changed();
  }

  const nameOf = (use: string): string => useLabel(use, page.settings().settings);
  const widthOf = (use: string): PartWidth => {
    if (use === 'part:heading' || isList(use)) return 'full';
    if (isPart(use)) return 'half';
    const kind = page.settings().settings.find((s) => s.key === use)?.kind;
    return kind === 'toggle' || kind === 'action' ? 'half' : 'full';
  };

  function put(use: string, zone: Zone, at?: number): void {
    const profile = currentProfile();
    if (!profile) return;
    const why = noRoom(profile, zone, use);
    if (!step(addItem(profile, zone, item(use, zone === 'dock' ? 'full' : widthOf(use)), at), `Added “${nameOf(use)}”`, why ?? '')) return;
    if (zone !== 'dock') showTab(zone.tab);
    // At the end of its tab, where it is to be seen.
    if (at === undefined) tabPage = Infinity;
  }

  /** Opens a tab, or a sub tab in its tab. */
  function showTab(id: string): void {
    const profile = currentProfile();
    const into = profile && tabWith(profile, id);
    if (!profile || !into) return;
    const at = profile.tabs.indexOf(into);
    const inner = placesIn(into).findIndex((p) => p.id === id);
    if (at === tab && (inner < 0 || inner === sub)) return;
    tab = at;
    sub = Math.max(0, inner);
    tabPage = 0;
  }

  /** One already on the menu is shown where it stands. */
  function pressed(use: string): void {
    const profile = currentProfile();
    if (!profile) return;
    const zones = [here(profile), ...allPlaces(profile).map((t) => ({ tab: t.id })), 'dock' as const];
    const there = isPart(use) ? undefined : zones.map((zone) => ({ zone, item: itemsIn(profile, zone).find((i) => i.use === use) })).find((z) => z.item);
    if (!there?.item) return put(use, here(profile));
    if (there.zone !== 'dock') showTab(there.zone.tab);
    selected = there.item.id;
    said = `“${nameOf(use)}” is on this menu already. Drag it from the list to have it twice`;
  }

  function shift(by: -1 | 1): void {
    const profile = currentProfile();
    if (!profile || selected === null) return;
    const to = (index: number): number => (by < 0 ? index - 1 : index + 2);
    const into = tabWith(profile, selected);
    if (into) {
      const index = (into.id === selected ? profile.tabs : placesIn(into)).findIndex((t) => t.id === selected);
      if (step(moveTab(profile, selected, to(index)), 'Moved')) showTab(selected);
      return;
    }
    const at = findItem(profile, selected);
    if (at && to(at.index) >= 0) step(moveItem(profile, selected, at.zone, to(at.index)), 'Moved');
  }

  function toZone(id: string): void {
    const profile = currentProfile();
    const at = profile && selected !== null ? findItem(profile, selected) : null;
    if (!profile || !at) return;
    const zone: Zone = id === 'dock' ? 'dock' : { tab: id };
    if (sameZone(zone, at.zone)) return;
    if (step(moveItem(profile, at.item.id, zone), 'Moved', noRoom(profile, zone, at.item.use) ?? '') && zone !== 'dock') {
      showTab(zone.tab);
      tabPage = Infinity;
    }
  }

  function takeOff(id: string): void {
    const profile = currentProfile();
    if (!profile) return;
    const into = tabWith(profile, id);
    if (into) {
      const last = into.id !== id && into.tabs?.length === 1;
      step(removeTab(profile, id), last ? 'The last sub tab is gone. What was on it is on the tab itself' : into.id === id ? 'Tab removed. Undo brings it back' : 'Sub tab removed. Undo brings it back');
      const now = currentProfile() ?? profile;
      tab = now.tabs.indexOf(openTab(now));
      sub = placesIn(openTab(now)).indexOf(openPlace(now));
      tabPage = 0;
    } else step(removeItem(profile, id), 'Taken off. Undo brings it back');
    if (selected === id) selected = null;
  }

  // --- Typing

  /** Keeps what was typed and leaves the field. */
  function finish(): void {
    const done = typing;
    if (!done) return;
    typing = null;
    dirty = true;
    field.close();
    const profile = currentProfile();
    if (done.what === 'search' || !profile) return;
    const name = done.value.trim().slice(0, PROFILE_LIMITS.name);
    if (asking?.kind === 'menu') {
      if (name !== '') step({ ...profile, name }, 'Renamed');
    } else if (selected === null) return;
    else if (findTab(profile, selected)) step(renameTab(profile, selected, name), 'Renamed');
    else {
      const own = nameOf(findItem(profile, selected)?.item.use ?? '');
      // Its own name is none that was given.
      step(changeItem(profile, selected, { name: name === own ? '' : name }), name === '' ? 'It has its own name again' : 'Renamed');
    }
  }

  function type(what: Typing['what'], value: string, label: string): void {
    typing = { what, value };
    field.open({
      value,
      max: what === 'search' ? 80 : PROFILE_LIMITS.name,
      label,
      // All of it is selected, so that what is said next takes its place.
      selection: [0, value.length],
      onChange: (next) => {
        if (!typing) return;
        typing.value = next;
        if (what === 'search') {
          query = next;
          listPage = 0;
        }
        dirty = true;
      },
      onDone: finish,
    });
  }

  function rename(): void {
    const profile = currentProfile();
    if (!profile) return;
    const now = pane(page.settings(), profile);
    if (now.kind === 'item' || now.kind === 'tab' || now.kind === 'menu') type('name', now.name, 'New name');
  }

  // --- Pressing

  /** Opens and chooses the tab or sub tab that was just made, to be named. */
  function added(made: { profile: Profile; tab: Place } | null, words: string): void {
    if (!made || !step(made.profile, words)) return;
    showTab(made.tab.id);
    selected = made.tab.id;
  }

  /** Puts a tab, or a sub tab of another, into the tab `into`. */
  function nest(id: string, into: string): void {
    const profile = currentProfile();
    if (!profile || tabWith(profile, id)?.id === into) return;
    if (step(nestTab(profile, id, into), 'Moved into the tab', noNest(profile, id, into) ?? '')) showTab(id);
  }

  const plain: Readonly<Record<string, () => void>> = {
    search: () => type('search', query, 'Find something to add'),
    clear: () => ((query = ''), (listPage = 0)),
    unselect: () => ((selected = null), (asking = null)),
    done: () => {},
    rename,
    tall: () => {
      const profile = currentProfile();
      const at = profile && selected !== null ? findItem(profile, selected) : null;
      if (profile && at) step(changeItem(profile, at.item.id, { tall: !at.item.tall }), 'Height changed');
    },
    earlier: () => shift(-1),
    later: () => shift(1),
    remove: () => selected !== null && takeOff(selected),
    undo: () => unstep('back', 'on'),
    redo: () => unstep('on', 'back'),
    new: () => ((asking = { kind: 'new' }), (selected = null)),
    close: page.close,
    add_tab: () => {
      const profile = currentProfile();
      added(profile && addTab(profile), 'A new tab. Press its name at the right to rename it');
    },
    add_sub: () => {
      const profile = currentProfile();
      if (!profile) return;
      const filled = openTab(profile).items.length > 0;
      added(addSubTab(profile, openTab(profile).id), filled ? 'What was here is on the first sub tab, and this is a new one' : 'A new sub tab. Press its name at the right to rename it');
    },
    lift: () => {
      const profile = currentProfile();
      const id = selected;
      if (profile && id !== null && step(liftTab(profile, id), 'It is a tab of its own now')) showTab(id);
    },
  };

  const valued: Readonly<Record<string, (value: string) => void>> = {
    tab: (value) => {
      // Pressed again, the open tab itself is chosen.
      const id = currentProfile()?.tabs[Number(value)]?.id ?? null;
      if (Number(value) === tab) selected = selected === id ? null : id;
      else {
        tab = Number(value);
        sub = tabPage = 0;
        selected = null;
      }
      asking = null;
    },
    sub: (value) => {
      const profile = currentProfile();
      const id = profile ? (openTab(profile).tabs?.[Number(value)]?.id ?? null) : null;
      if (Number(value) === sub) selected = selected === id ? null : id;
      else {
        sub = Number(value);
        tabPage = 0;
        selected = null;
      }
      asking = null;
    },
    into: (id) => selected !== null && nest(selected, id),
    page: (way) => (tabPage = Math.max(0, (layout?.page ?? 0) + (way === 'next' ? 1 : -1))),
    list: (way) => (listPage = Math.max(0, (layout?.listPage ?? 0) + (way === 'next' ? 1 : -1))),
    section: (id) => ((section = id), (query = ''), (listPage = 0)),
    pick: (id) => ((selected = selected === id ? null : id), (asking = null)),
    grab: (id) => ((selected = id), (asking = null)),
    add: pressed,
    take: pressed,
    width: (width) => {
      const profile = currentProfile();
      if (profile && selected !== null) step(changeItem(profile, selected, { width: width as PartWidth }), 'Width changed');
    },
    zone: toZone,
    menu: (id) => {
      if (id !== chosenProfile()) choose(id);
      else if (id !== DEFAULT_PROFILE) {
        asking = { kind: 'menu' };
        selected = null;
      }
    },
    ask: (id) => (asking = { kind: 'delete', id }),
    delete: (id) => {
      deleteProfile(id);
      history.delete(id);
      fresh();
      said = 'Deleted';
      page.changed();
    },
    new: (from) => start(from),
  };

  /** A new menu, from a copy or with nothing on it, and into it. */
  function start(from: string): void {
    const made = createProfile(from === 'blank' ? null : from);
    if (made) choose(made.id);
    asking = null;
    said = made ? `“${made.name}” is on your wrist now. Press its name below to rename it` : 'There is no room for another menu';
  }

  function press(target: MenuTarget): void {
    dirty = true;
    said = '';
    // What was typed is kept, whatever is pressed next.
    finish();
    const [, kind = '', ...rest] = target.split(':');
    if (rest.length > 0) valued[kind]?.(rest.join(':'));
    else plain[kind]?.();
  }

  // --- Dragging

  function grab(target: MenuTarget, from: Aim): Grip<MenuTarget> | null {
    const [, kind, ...rest] = target.split(':');
    const value = rest.join(':');
    const profile = currentProfile();
    if (!profile || (kind !== 'grab' && kind !== 'take')) return null;
    finish();
    const inTab = kind === 'grab' ? findTab(profile, value) : undefined;
    const on = kind === 'grab' && !inTab ? findItem(profile, value)?.item : undefined;
    held = {
      kind: !inTab ? 'part' : tabWith(profile, value)?.id === value ? 'tab' : 'sub',
      id: kind === 'grab' ? value : null,
      use: kind === 'take' ? value : null,
      name: inTab?.name ?? on?.name ?? nameOf(on?.use ?? value),
      from: { x: from.x, y: from.y },
      at: { x: from.x, y: from.y },
      drop: null,
      turned: -Infinity,
    };
    dirty = true;
    let dist = from.dist;
    return {
      move(at) {
        if (at) {
          dist = at.dist;
          drag(at.x, at.y);
        }
        return dist;
      },
      release() {
        const was = held;
        held = null;
        dirty = true;
        if (!was) return;
        // Not carried anywhere: it was only pressed.
        if (Math.hypot(was.at.x - was.from.x, was.at.y - was.from.y) < 24) press(target);
        else letGo(was);
      },
    };
  }

  function drag(x: number, y: number): void {
    if (!held || !layout) return;
    held.at = { x, y };
    const next = dropAt(layout, held.kind, x, y);
    if (next?.to === 'page') {
      if (now() - held.turned < TURN_MS) return;
      held.turned = now();
      tabPage = Math.max(0, layout.page + (next.way === 'next' ? 1 : -1));
      dirty = true;
    }
    // Painted again only where the line goes elsewhere.
    if (JSON.stringify(next) !== JSON.stringify(held.drop)) dirty = true;
    held.drop = next;
  }

  function letGo({ id, use, drop, kind }: Held): void {
    const profile = currentProfile();
    if (!profile || !drop || drop.to === 'page') return;
    if (drop.to === 'off') {
      if (id !== null) takeOff(id);
      return;
    }
    if (kind !== 'part') {
      if (id === null) return;
      if (drop.to === 'tab') return nest(id, drop.id);
      const beside = kind === 'tab' ? profile.tabs : placesIn(openTab(profile));
      const at = beside.findIndex((t) => t.id === ('before' in drop ? drop.before : null));
      const open = openPlace(profile).id;
      if (step(moveTab(profile, id, at < 0 ? beside.length : at), 'Moved')) showTab(open);
      return;
    }
    if (drop.to === 'tabs' || drop.to === 'subs') return;
    const zone: Zone = drop.to === 'dock' ? 'dock' : drop.to === 'tab' ? { tab: drop.id } : here(profile);
    let at: number | undefined;
    if (drop.to !== 'tab') {
      const ids = itemsIn(profile, zone).map((i) => i.id);
      // After the last that is shown, where there is none to stand before: further pages come after it.
      const last = drop.to === 'body' ? layout?.parts.at(-1)?.id : undefined;
      at = drop.before !== null ? ids.indexOf(drop.before) : last === undefined ? ids.length : ids.indexOf(last) + 1;
    }
    if (use !== null) return put(use, zone, at);
    const held = id === null ? null : findItem(profile, id);
    if (!held) return;
    if (!step(moveItem(profile, held.item.id, zone, at), 'Moved', sameZone(zone, held.zone) ? '' : (noRoom(profile, zone, held.item.use) ?? ''))) return;
    if (drop.to === 'tab') {
      showTab(drop.id);
      tabPage = Infinity;
    }
  }

  /** What is held is a light that goes with the pointer: the GPU draws it, so nothing is painted for it. */
  function lit(): { rect: { x: number; y: number; w: number; h: number }; radius: number } | null {
    if (held) return { rect: { x: held.at.x - 30, y: held.at.y - 30, w: 300, h: 60 }, radius: SPACE.radius };
    const rect = face.target && layout ? editorRect(layout, face.target) : null;
    return rect && { rect, radius: SPACE.radius };
  }

  function render(): boolean {
    const at = now();
    if (!dirty && at - looked < LOOK_MS) return false;
    dirty = false;
    looked = at;
    // Another was put on the wrist elsewhere.
    if (shown !== chosenProfile()) fresh();
    const next = view();
    if (!next) return false;
    layout = editorLayout(next);
    tabPage = layout.page;
    listPage = layout.listPage;
    const mark = held?.drop && 'mark' in held.drop ? [{ kind: 'mark' as const, rect: held.drop.mark }] : [];
    const widgets = [...layout.widgets, ...mark];
    return face.paint(widgets.map(widgetKey).join('|'), (ctx) => {
      paintPanel(ctx, EDITOR_W, EDITOR_H, { x: 0, y: 0, edge: PALETTE.edge });
      for (const pane of EDITOR_PANES) paintPanel(ctx, pane.w, pane.h, { x: pane.x, y: pane.y, edge: PALETTE.edge });
      paintWidgets(ctx, widgets, { diag: null }, { hover: null, pressed: null });
    });
  }

  const source: PanelSource = {
    title: 'Menu editor',
    canvas: face.canvas!,
    area: { x: 0, y: 0, w: EDITOR_W, h: EDITOR_H },
    render,
    point: (at) => face.pointAt(at && { x: at.u * EDITOR_W, y: at.v * EDITOR_H }),
    lit,
    down() {
      face.cancel();
      held = null;
      face.press();
    },
    up: () => face.release(),
    dispose() {
      finish();
      face.dispose();
    },
  };

  return {
    source,
    /** What the gizmo's menu asked for. */
    open(what: EditorStart): void {
      finish();
      if (what === 'new') asking = { kind: 'new' };
      else if (what) choose(what.edit);
      dirty = true;
    },
    /** The field's element while it is typed into, for dictation and the quick keys. */
    typing: (): HTMLTextAreaElement | null => (typing ? field.element() : null),
    blur: finish,
    /** For automated tests: where a control is, from the top left (0..1). */
    at(target: MenuTarget): { u: number; v: number } | null {
      const r = layout && editorRect(layout, target);
      return r && { u: (r.x + r.w / 2) / EDITOR_W, v: (r.y + r.h / 2) / EDITOR_H };
    },
  };
}
export type MenuEditor = ReturnType<typeof createMenuEditor>;
