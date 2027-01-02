/**
 * The config menu as a window's content: the search field, which stays at the top, and under the tabs
 * either one section of the config map or what the search found in all of them.
 */
import { Button, Card, Column, Label, Slider, Text, Toggle, Window, type UiContent, type UiElement } from '../ui/elements.ts';
import { servicesBody } from '../services/view.ts';
import type { Guide, SetupAct } from './setupChecks.ts';
import { guidePage, setupRows } from './setupView.ts';
import { found, menuOf, type ConfigModel } from './menuModel.ts';
import { readSetting, type Setting } from './registry.ts';
import { SEARCH } from './search.ts';

export { found, sectionsShown, type ConfigModel, type Editing } from './menuModel.ts';

export interface ConfigActions {
  /** Shows a tab (`MenuTab.id`). */
  section: (id: string) => void;
  /** Shows a sub-tab of the tab on show. */
  sub: (name: string) => void;
  write: (key: string, value: string) => void;
  /** Starts typing into a text setting. */
  edit: (setting: Setting) => void;
  /** Starts typing into the search field. */
  search: () => void;
  select: (start: number, end: number) => void;
  clear: () => void;
  done: () => void;
  /** Opens a page of the Setup tab: `guide:<Guide>`, or of its services (services/view.ts `open`); null goes back to its rows. */
  service: (page: string | null) => void;
  /** A button of the Setup tab. */
  setup: (act: SetupAct) => void;
  /** Shows a page of the web. */
  read: (url: string) => void;
}

/** How wide a row's words are at the least, and its controls at their right, in canvas pixels. The narrowest window (configWindow.ts) still has room for the controls. */
const WORDS_W = 560;
const CONTROL_W = 820;
/**
 * A card is this wide at the least before another stands beside it: a window pulled wide shows its groups side
 * by side, each with its rows' controls under their words.
 */
const CARD_W = 900;
/** A button that stands next to a row's control. */
const BESIDE_W = 240;
/** One whose button is a sign, as an arrow. */
const SIGN_W = 96;
/** A name longer than this gets fewer beside it in a row. */
const LONG_NAME = 16;

const row = (children: readonly UiElement[], align: 'center' | 'stretch' = 'center', wrap = false): UiElement => ({ type: 'Flex', direction: 'row', children, gap: 16, padding: 0, justify: 'start', align, ...(wrap ? { wrap } : {}) });
/** The cards of the menu: one under the other, and side by side where the window is wide enough for it. */
const cardsOf = (cards: readonly UiElement[]): UiElement => row(cards.map((card): UiElement => ({ ...card, sizing: { width: CARD_W, grow: 1 } })), 'stretch', true);
const column = (children: readonly UiElement[]): UiElement => ({ type: 'Flex', direction: 'column', children, gap: 12, padding: 0, justify: 'start', align: 'stretch' });

function choices(setting: Extract<Setting, { kind: 'choice' }>, actions: ConfigActions): UiElement {
  const options = setting.options();
  const now = setting.get();
  const looked = options.some((o) => o.look);
  const per = !looked && options.some((o) => o.name.length > LONG_NAME) ? 2 : options.length > 4 ? 4 : options.length;
  const rows: UiElement[] = [];
  for (let i = 0; i < options.length; i += per) {
    const cells = options.slice(i, i + per).map((o): UiElement => {
      const same = { label: o.name, key: `${setting.key}=${o.value}`, sizing: { grow: 1 }, press: () => actions.write(setting.key, o.value) };
      if (o.look) return { type: 'Tile', selected: o.value === now, swatch: o.look.swatch, ...(o.look.picture ? { picture: o.look.picture } : {}), ...same };
      return { type: 'Button', style: o.value === now ? 'primary' : 'normal', on: o.value === now, cut: 'middle', ...same };
    });
    // A short last row keeps the width of the others.
    while (i > 0 && cells.length < per) cells.push({ type: 'Spacer', sizing: { grow: 1 } });
    rows.push(row(cells));
  }
  return column(rows);
}

/** The sub-tabs of a tab in a row: the one on show is lit. */
function subTabs(subs: readonly string[], now: string | null, actions: ConfigActions): UiElement {
  return row(
    subs.map((name): UiElement => ({ type: 'Button', style: name === now ? 'primary' : 'normal', on: name === now, cut: 'middle', label: name, key: `sub=${name}`, sizing: { width: BESIDE_W, grow: 1 }, press: () => actions.sub(name) })),
    'center',
    true,
  );
}

function control(setting: Setting, model: ConfigModel, actions: ConfigActions): UiElement {
  const { key } = setting;
  switch (setting.kind) {
    case 'toggle': {
      const on = setting.get();
      return { ...Toggle(on ? 'On' : 'Off', on, (to) => actions.write(key, to ? 'on' : 'off')), key } as UiElement;
    }
    case 'choice':
      return choices(setting, actions);
    case 'number': {
      const value = setting.get();
      return { ...Slider('', value, setting.min, setting.max, (to) => actions.write(key, String(to))), key, step: setting.step, shown: `${value} ${setting.unit}` } as UiElement;
    }
    case 'text': {
      const editing = model.editing?.key === key ? model.editing : null;
      const stored = readSetting(setting);
      const shown = editing ? (setting.secret ? '•'.repeat(editing.value.length) : editing.value) : stored;
      return {
        type: 'Field',
        label: '',
        value: shown,
        active: editing !== null,
        press: () => actions.edit(setting),
        key,
        ...(editing ? { selection: editing.selection, onSelect: actions.select, onClear: actions.clear, onDone: actions.done } : {}),
      };
    }
    case 'action':
      return { ...Button(setting.button(), () => actions.write(key, 'run'), setting.danger ? 'danger' : 'normal'), key } as UiElement;
    default:
      return Text(setting.get());
  }
}

/** `where`: where in the menu it is, said under its name among what a search found. */
function line(setting: Setting, beside: readonly Setting[], model: ConfigModel, actions: ConfigActions, where?: string): UiElement {
  const words = Column([Text(setting.label), ...(where ? [Label(where, 'accent')] : []), ...(setting.help ? [Label(setting.help)] : [])]);
  // Where the two do not fit side by side, the control goes under its words, as wide as the card.
  return row(
    [
      { ...words, sizing: { width: WORDS_W, grow: 1 } },
      { ...(beside.length ? row([{ ...column([control(setting, model, actions)]), sizing: { grow: 1 } }, ...beside.map((s): UiElement => ({ ...control(s, model, actions), sizing: { width: s.kind === 'action' && s.button().length <= 2 ? SIGN_W : BESIDE_W } }))]) : column([control(setting, model, actions)])), sizing: { width: CONTROL_W, grow: 1 } },
    ],
    'center',
    true,
  );
}

function results(model: ConfigModel, row: (s: Setting, where: string) => UiElement): UiElement[] {
  const hits = found(model);
  if (hits.length === 0) {
    return [Card(`Nothing found for “${model.query.trim()}”`, [Text('Say it in other words, or look under a tab above.', 'muted')])];
  }
  return [Card(hits.length === 1 ? '1 setting found' : `${hits.length} settings found`, hits.map(({ setting, where }) => row(setting, where)))];
}

/** The search field: pressed, it is typed or dictated into, and what it finds shows as it changes. */
function searchField(model: ConfigModel, actions: ConfigActions): UiElement {
  const editing = model.editing?.key === SEARCH ? model.editing : null;
  return {
    type: 'Field',
    label: editing ? 'Search: say or type what you want to change' : 'Search all settings: press here, then hold Talk and say it',
    value: editing ? editing.value : model.query,
    active: editing !== null,
    press: actions.search,
    key: SEARCH,
    onClear: actions.clear,
    ...(editing ? { selection: editing.selection, onSelect: actions.select, onDone: actions.done } : {}),
  };
}

/** Groups of the Setup tab that its rows show in their own way. */
const IN_ROWS = ['Bridge', 'Helper'];
/** The rows whose button asks for the pairing link. */
const PAIRS = ['pair', 'bridge'];

function setupBody(model: ConfigModel, actions: ConfigActions, groups: ReadonlyArray<[string, Setting[]]>, row: (s: Setting) => UiElement): UiElement[] {
  const { open } = model.services;
  if (open?.startsWith('guide:')) return guidePage(open.slice('guide:'.length) as Guide, () => actions.service(null), actions.read);
  if (open !== null) return servicesBody(model.services, model.settings, actions.service, row);
  const pairing = model.editing?.key === 'pc.pairing' ? model.settings.find((s) => s.key === 'pc.pairing') : undefined;
  // The field stands under the row that asked for it.
  const at = pairing && model.setup?.groups.flatMap((g) => g.items).filter((i) => PAIRS.includes(i.id)).at(-1);
  return [
    ...(model.setup ? setupRows(model.setup, actions.setup, (item) => (pairing && item === at ? [row(pairing)] : [])) : []),
    ...groups.filter(([group]) => !IN_ROWS.includes(group)).map(([group, settings]) => Card(group, settings.filter((s) => s !== pairing).map((s) => row(s)))),
  ];
}

export function configContent(model: ConfigModel, actions: ConfigActions): UiContent {
  const beside = (s: Setting): Setting[] => model.settings.filter((other) => other.beside === s.key);
  const row = (s: Setting, where?: string): UiElement => line(s, beside(s), model, actions, where);
  const searching = model.query.trim() !== '';
  const menu = menuOf(model);
  // The sub-tabs of the tab, over its cards.
  const subs = searching || menu.shown.subs.length === 0 ? [] : [subTabs(menu.shown.subs, menu.shown.sub, actions)];
  const services = menu.tab === menu.services;
  const body = searching
    ? results(model, row)
    : services
      ? setupBody(model, actions, menu.shown.groups, row)
      : menu.shown.groups.map(([group, settings]) => Card(group, settings.map((s) => row(s))));
  return {
    ...Window('Settings', [...subs, cardsOf(body)]),
    chips: menu.tabs.map(({ id, label }) => ({ id, label, on: !searching && id === menu.tab.id, press: () => actions.section(id) })),
    header: [searchField(model, actions), ...(model.problem ? [Text(model.problem, 'warn')] : []), ...(model.note ? [Text(model.note)] : [])],
  };
}

/** Everything the content shows, to tell whether it has to be drawn again. */
export function configKey(model: ConfigModel): string {
  const searching = model.query.trim() !== '';
  const menu = menuOf(model);
  const services = menu.tab === menu.services;
  const on = new Set(menu.shown.groups.flatMap(([, settings]) => settings));
  // With those of the tab, what stands beside one of them, and on the services' tab what is on their pages.
  const here = (s: Setting): boolean => on.has(s) || (s.beside !== undefined && [...on].some((other) => other.key === s.beside)) || (services && s.service !== undefined);
  const shown = (searching ? found(model).map((hit) => hit.setting) : model.settings.filter(here))
    .map((s) => [s.key, s.group, s.label, s.help, s.kind === 'action' ? s.button() : readSetting(s), s.kind === 'choice' ? s.options().map((o) => [o.value, o.name, o.look?.picture !== undefined]) : null]);
  const tabs = menu.tabs.map((tab) => [tab.id, tab.label]);
  const groups = menu.shown.groups.map(([group, settings]) => [group, settings.map((s) => s.key)]);
  return JSON.stringify([menu.tab.id, menu.shown.subs, menu.shown.sub, tabs, groups, model.query, model.editing, model.problem, model.note, shown, services ? [model.services, model.setup] : null]);
}
