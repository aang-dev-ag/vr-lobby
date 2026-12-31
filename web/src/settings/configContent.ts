/** The config menu as a window's content: one section of the config map, under the tabs of all of them. */
import { Button, Card, Column, Label, Slider, Text, Toggle, Window, type UiContent, type UiElement } from '../ui/elements.ts';
import { servicesBody, type ServicesModel } from '../services/view.ts';
import { readSetting, SECTIONS, type SectionId, type Setting } from './registry.ts';

/** The text setting being typed into. */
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
  /** What is being done by itself, or waited for, so that a changed setting holds. */
  note: string;
}

/** How wide a row's words are at the least, and its controls at their right, in canvas pixels. */
const WORDS_W = 560;
const CONTROL_W = 820;
/** A button that stands next to a row's control. */
const BESIDE_W = 240;
/** A name longer than this gets fewer beside it in a row. */
const LONG_NAME = 16;

const row = (children: readonly UiElement[], align: 'center' | 'stretch' = 'center'): UiElement => ({ type: 'Flex', direction: 'row', children, gap: 16, padding: 0, justify: 'start', align });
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

function line(setting: Setting, beside: readonly Setting[], model: ConfigModel, actions: ConfigActions): UiElement {
  const words = Column([Text(setting.label), ...(setting.help ? [Label(setting.help)] : [])]);
  return row([
    { ...words, sizing: { width: WORDS_W, grow: 1 } },
    { ...(beside.length ? row([{ ...column([control(setting, model, actions)]), sizing: { grow: 1 } }, ...beside.map((s): UiElement => ({ ...control(s, model, actions), sizing: { width: BESIDE_W } }))]) : column([control(setting, model, actions)])), sizing: { width: CONTROL_W } },
  ]);
}

export function configContent(model: ConfigModel, actions: ConfigActions): UiContent {
  const groups = new Map<string, Setting[]>();
  for (const setting of model.settings) {
    if (setting.section !== model.section || setting.beside !== undefined) continue;
    const group = groups.get(setting.group);
    if (group) group.push(setting);
    else groups.set(setting.group, [setting]);
  }
  const row = (s: Setting): UiElement => line(s, model.settings.filter((other) => other.beside === s.key), model, actions);
  const body =
    model.section === 'services'
      ? servicesBody(model.services, model.settings, actions.service, row)
      : [...groups].map(([group, settings]) => Card(group, settings.map(row)));
  return {
    ...Window('Settings', body),
    chips: SECTIONS.map(({ id, label }) => ({ id, label, on: id === model.section, press: () => actions.section(id) })),
    ...(model.problem || model.note ? { header: [...(model.problem ? [Text(model.problem, 'warn')] : []), ...(model.note ? [Text(model.note)] : [])] } : {}),
  };
}

/** Everything the content shows, to tell whether it has to be drawn again. */
export function configKey(model: ConfigModel): string {
  const shown = model.settings
    .filter((s) => s.section === model.section)
    .map((s) => [s.key, s.group, s.label, s.help, s.kind === 'action' ? s.button() : readSetting(s), s.kind === 'choice' ? s.options().map((o) => [o.value, o.name, o.look?.picture !== undefined]) : null]);
  return JSON.stringify([model.section, model.editing, model.problem, model.note, shown, model.section === 'services' ? model.services : null]);
}
