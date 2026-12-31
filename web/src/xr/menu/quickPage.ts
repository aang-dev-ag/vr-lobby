/**
 * The Home page of the wrist menu: what is changed in the middle of things. Its rows are the settings of
 * the config map marked `quick` (settings/registry.ts); all of them are in the big menu it opens, which
 * also finds a setting by what the player says.
 */
import { BODY_BOTTOM, BODY_Y, button, cell, heading, note } from './cells.ts';
import type { MenuState, QuickSetting } from './types.ts';
import type { Widget } from './widgets.ts';

/** So many switches fit; the big menu has the rest. */
export const QUICK_SWITCHES = 6;
const SWITCH_H = 88;
const PITCH = SWITCH_H + 8;

const of = <K extends QuickSetting['kind']>(quick: readonly QuickSetting[], kind: K) => quick.filter((q): q is Extract<QuickSetting, { kind: K }> => q.kind === kind);

export function quickPage(state: MenuState): Widget[] {
  const out: Widget[] = [
    button(cell(0, 2, BODY_Y, 96), 'config', 'All settings', { status: 'Opens in front of you', tone: 'main', arrow: true }),
    button(cell(1, 2, BODY_Y, 96), 'config_search', 'Find a setting', { status: 'Press, then say it', arrow: true }),
  ];
  let y = BODY_Y + 112;
  for (const choice of of(state.quick, 'choice')) {
    out.push(heading(y, choice.label));
    choice.options.forEach((option, i) =>
      out.push({ kind: 'choice', rect: cell(i, choice.options.length, y + 34, 70), target: `set:${choice.key}=${option.value}`, label: option.name, selected: option.value === choice.value }),
    );
    y += 118;
  }
  const switches = of(state.quick, 'toggle');
  switches.slice(0, QUICK_SWITCHES).forEach((s, i) => {
    out.push({ kind: 'toggle', rect: cell(i % 2, 2, y + Math.floor(i / 2) * PITCH, SWITCH_H), target: `set:${s.key}=${s.on ? 'off' : 'on'}`, label: s.label, status: s.on ? 'On' : 'Off', on: s.on });
  });
  y += Math.ceil(Math.min(switches.length, QUICK_SWITCHES) / 2) * PITCH;
  const actions = of(state.quick, 'action');
  actions.forEach((a, i) => out.push(button(cell(i, actions.length, y, 80), `set:${a.key}=run`, a.label, { center: true })));
  if (switches.length > QUICK_SWITCHES) out.push(note(BODY_BOTTOM - 34, `${switches.length - QUICK_SWITCHES} more under All settings`));
  return out;
}
