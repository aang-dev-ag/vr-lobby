/** The Bridge page of the wrist menu: the PC helper, what the lobby bridge runs with, and what can be changed there. */
import { BODY_Y, button, cell, clampPage, note, pageCount, pager, pickList, row } from './cells.ts';
import { agentStatusText } from './statusText.ts';
import type { BridgeChoice, BridgeTab, MenuState, MenuTarget } from './types.ts';
import type { Widget } from './widgets.ts';

/** Where in the page the menu is. */
export interface BridgeUi {
  bridgeTab: BridgeTab;
  /** The key of the bridge's setting whose options are listed. */
  bridgePick: string | null;
  bridgePage: number;
}

const FACTS_PER_PAGE = 9;
const SETTINGS_PER_PAGE = 4;
const OPTIONS_PER_PAGE = 6;

const TABS: ReadonlyArray<readonly [BridgeTab, string]> = [['status', 'Status'], ['configure', 'Configure']];

const settingsPerPage = (state: MenuState): number => (state.bridge.assistant ? SETTINGS_PER_PAGE - 1 : SETTINGS_PER_PAGE);

const picked = (state: MenuState, ui: BridgeUi): BridgeChoice | undefined => state.bridge.config?.settings.find((s) => s.key === ui.bridgePick);

const chosen = (setting: BridgeChoice): string => setting.options.find((o) => o.value === setting.value)?.name ?? setting.value;

export function bridgePage(state: MenuState, ui: BridgeUi): Widget[] {
  const { note: why, config } = state.bridge;
  const pick = picked(state, ui);
  if (pick) {
    return pickList({
      title: pick.label,
      back: 'bridge_back',
      options: pick.options.map((o) => ({ name: o.name, selected: o.value === pick.value, target: `bridge_set:${pick.key}=${o.value}` as const })),
      page: ui.bridgePage,
      perPage: OPTIONS_PER_PAGE,
      turn: 'bridge_page',
    });
  }
  const y = BODY_Y;
  const out: Widget[] = [
    button(cell(0, 2, y, 96), 'update_helper', state.helperLabel, { status: state.helperStatus }),
    // Whether the page connects to the bridge for your personas at all.
    { kind: 'toggle', rect: cell(1, 2, y, 96), target: 'agent_power', label: 'Personas', status: agentStatusText(state.agent), on: state.agent.on },
  ];
  if (!config) {
    out.push(note(y + 250, why));
    return out;
  }
  TABS.forEach(([id, label], i) => out.push({ kind: 'choice', rect: cell(i, TABS.length, y + 108, 72), target: `bridge_tab:${id}`, label, selected: ui.bridgeTab === id }));
  const top = y + 192;
  if (config.problem) out.push(note(top, config.problem));
  const listY = top + (config.problem ? 40 : 0);
  if (ui.bridgeTab === 'status') {
    const page = clampPage(ui.bridgePage, config.facts.length, FACTS_PER_PAGE);
    config.facts.slice(page * FACTS_PER_PAGE, (page + 1) * FACTS_PER_PAGE).forEach((fact, i) => {
      out.push({ kind: 'text', style: 'label', text: `${fact.label}: ${fact.value}`, rect: row(listY + i * 48, 40) });
    });
    pager(out, listY + FACTS_PER_PAGE * 48, page, pageCount(config.facts.length, FACTS_PER_PAGE), 'bridge_page:prev', 'bridge_page:next');
  } else {
    const { assistant } = state.bridge;
    // The assistant takes the first row, so that nobody has to work through the list.
    if (assistant) {
      const how = assistant.running ? 'Use Talk and say what' : 'Calls it, then use Talk';
      out.push(button(row(listY, 78), 'assistant_call', 'Change by talking', { status: how }));
    }
    const each = settingsPerPage(state);
    const first = listY + (SETTINGS_PER_PAGE - each) * 86;
    const page = clampPage(ui.bridgePage, config.settings.length, each);
    config.settings.slice(page * each, (page + 1) * each).forEach((setting, i) => {
      out.push(button(row(first + i * 86, 78), `bridge_pick:${setting.key}`, setting.label, { status: chosen(setting), arrow: true }));
    });
    pager(out, listY + SETTINGS_PER_PAGE * 86, page, pageCount(config.settings.length, each), 'bridge_page:prev', 'bridge_page:next');
    out.push(button(row(listY + SETTINGS_PER_PAGE * 86 + 74, 76), 'bridge_reload', 'Read config.toml again', { center: true }));
  }
  return out;
}

/** True when `target` only changes what this page shows; `ui` is changed for it. */
export function navigateBridge(target: MenuTarget, ui: BridgeUi, state: MenuState): boolean {
  // A setting's key may have colons of its own (`voice.wyoming:piper`).
  const [kind, value = ''] = target.split(/:(.*)/);
  if (kind === 'bridge_tab') {
    ui.bridgeTab = value as BridgeTab;
    ui.bridgePage = 0;
  } else if (kind === 'bridge_pick') {
    ui.bridgePick = value;
    // Opens where the one in use is.
    const setting = picked(state, ui);
    const at = setting?.options.findIndex((o) => o.value === setting.value) ?? 0;
    ui.bridgePage = Math.floor(Math.max(0, at) / OPTIONS_PER_PAGE);
  } else if (target === 'bridge_back') {
    // Back to the page of the row that was pressed; the rows may have changed meanwhile.
    const row = state.bridge.config?.settings.indexOf(picked(state, ui)!) ?? -1;
    if (row >= 0) ui.bridgePage = Math.floor(row / settingsPerPage(state));
    ui.bridgePick = null;
  } else if (kind === 'bridge_page') {
    const config = state.bridge.config;
    const setting = picked(state, ui);
    const [items, each] = setting
      ? [setting.options.length, OPTIONS_PER_PAGE]
      : ui.bridgeTab === 'status'
        ? [config?.facts.length ?? 0, FACTS_PER_PAGE]
        : [config?.settings.length ?? 0, settingsPerPage(state)];
    ui.bridgePage = clampPage(ui.bridgePage + (value === 'next' ? 1 : -1), items, each);
  } else {
    return false;
  }
  return true;
}
