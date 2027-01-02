/** The permission modes of a persona's agent, for its owner to choose among: one button each, the chosen one lit. */
import { ASK_EVERY_TIME, permissionChoice, type PermissionChoice } from '../../agentUi/permissionModes.ts';
import { Button, Text, ownerOnly, type UiElement } from '../../ui/elements.ts';
import { grid } from './model.ts';

/** What can be chosen where the agent has not said yet which modes it has: the one chosen, and that it asks. */
export function modesToChoose(known: readonly PermissionChoice[] | undefined, chosen: string | null): PermissionChoice[] {
  if (known && known.length > 0) return [...known];
  const ask: PermissionChoice = { ...permissionChoice(ASK_EVERY_TIME), name: 'Ask every time' };
  return chosen === null || chosen === ask.id ? [ask] : [ask, permissionChoice(chosen)];
}

/** The one of `modes` that holds: the chosen one, else the one that asks. */
export const modeNow = (modes: readonly PermissionChoice[], chosen: string | null): PermissionChoice => modes.find((m) => m.id === chosen) ?? modes.find((m) => !m.confirm) ?? modes[0]!;

/**
 * `chosen`: the agent's id of the mode, null for one that asks. `pick` is absent while it cannot be pressed.
 * Under the buttons, what the chosen one does.
 */
export function permissionPicker(known: readonly PermissionChoice[] | undefined, chosen: string | null, pick?: (mode: PermissionChoice) => void): UiElement[] {
  const modes = modesToChoose(known, chosen);
  const now = modeNow(modes, chosen);
  return [
    ...grid(2, modes.map((m) => ownerOnly(Button(m.name, pick ? () => pick(m) : undefined, m === now ? 'primary' : 'normal')))),
    Text(now.does ? `${now.name}: it ${now.does}.` : `${now.name}.`, now.confirm ? 'warn' : 'muted'),
  ];
}
