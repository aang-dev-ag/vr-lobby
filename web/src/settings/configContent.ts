/**
 * The config menu as a window's content: the search field, which stays at the top, and under the tabs
 * either one section of the config map or what the search found in all of them.
 */
import { Button, Card, Column, Label, Slider, Text, Toggle, Window, type UiContent, type UiElement } from '../ui/elements.ts';
import { servicesBody, type ServicesModel } from '../services/view.ts';
import { grouped, inMenuOrder, readSetting, sectionLabel, sectionWords, SECTIONS, type SectionId, type Setting } from './registry.ts';
import { SEARCH, searchSettings } from './search.ts';

/** The text setting being typed into, or the search field (`SEARCH`). */
export interface Editing {
  key: string;
  value: string;
  selection: readonly [number, number];
}

export interface ConfigActions {
  section: (id: SectionId) => void;
  write: (key: string, value: string) => void;
  /** Starts typing into a text setting. */
  edit: (setting: Setting) => void;
  /** Starts typing into the search field. */
  search: () => void;
  select: (start: number, end: number) => void;
  clear: () => void;
  done: () => void;
  /** Opens a service's page, or with null the list of them. */
  service: (ref: string | null) => void;
}

export interface ConfigModel {
  services: ServicesModel;
  section: SectionId;
  settings: readonly Setting[];
  editing: Editing | null;
  /** Why the last change was not made. */
  problem: string;
  /** What is searched for; empty shows the section. */
  query: string;
  /** What is being done by itself, or waited for, so that a changed setting holds. */
  note: string;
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
      { ...(beside.length ? row([{ ...column([control(setting, model, actions)]), sizing: { grow: 1 } }, ...beside.map((s): UiElement => ({ ...control(s, model, actions), sizing: { width: BESIDE_W } }))]) : column([control(setting, model, actions)])), sizing: { width: CONTROL_W, grow: 1 } },
    ],
    'center',
    true,
  );
}

/** The settings a search goes through: all that the menu shows, with the words they are found by. */
function searched(model: ConfigModel) {
  const names = new Map(model.services.list.map((service) => [service.ref, service.name]));
  return inMenuOrder(model.settings)
    .filter((s) => !s.hidden)
    .map((setting) => ({
      setting,
      key: setting.key,
      label: setting.label,
      help: setting.help,
      group: setting.group,
      section: sectionWords(setting.section),
      keywords: setting.keywords,
      options: setting.kind === 'choice' ? setting.options().map((o) => o.name) : undefined,
      // Where it is: its tab and group, or the service whose page it is on.
      where: `${sectionLabel(setting.section)} › ${(setting.service && names.get(setting.service)) || setting.group}`,
    }));
}

/** What a search found, the best first: each a row to change it there and then, under where it is in the menu. */
export function found(model: ConfigModel): Array<{ setting: Setting; where: string }> {
  return searchSettings(searched(model), model.query);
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

export function configContent(model: ConfigModel, actions: ConfigActions): UiContent {
  const beside = (s: Setting): Setting[] => model.settings.filter((other) => other.beside === s.key);
  const row = (s: Setting, where?: string): UiElement => line(s, beside(s), model, actions, where);
  const searching = model.query.trim() !== '';
  // The services have pages of their own, listed at the end of Setup.
  const cards = (section: SectionId): UiElement[] => grouped(model.settings.filter((s) => s.service === undefined), section).map(([group, settings]) => Card(group, settings.map((s) => row(s))));
  const service = model.section === 'setup' && model.services.open !== null;
  const body = searching
    ? results(model, row)
    : service
      ? servicesBody(model.services, model.settings, actions.service, row)
      : [...cards(model.section), ...(model.section === 'setup' ? servicesBody(model.services, model.settings, actions.service, row) : [])];
  return {
    ...Window('Settings', [cardsOf(body)]),
    chips: SECTIONS.map(({ id, label }) => ({ id, label, on: !searching && id === model.section, press: () => actions.section(id) })),
    header: [searchField(model, actions), ...(model.problem ? [Text(model.problem, 'warn')] : []), ...(model.note ? [Text(model.note)] : [])],
  };
}

/** Everything the content shows, to tell whether it has to be drawn again. */
export function configKey(model: ConfigModel): string {
  const searching = model.query.trim() !== '';
  const shown = (searching ? found(model).map((hit) => hit.setting) : model.settings.filter((s) => s.section === model.section))
    .map((s) => [s.key, s.group, s.label, s.help, s.kind === 'action' ? s.button() : readSetting(s), s.kind === 'choice' ? s.options().map((o) => [o.value, o.name, o.look?.picture !== undefined]) : null]);
  return JSON.stringify([model.section, model.query, model.editing, model.problem, model.note, shown, model.section === 'setup' ? model.services : null]);
}
