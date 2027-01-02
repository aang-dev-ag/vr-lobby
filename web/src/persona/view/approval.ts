/** The question only the player answers. */
import { ASKS_EVERY_TIME, type PermissionChoice } from '../../agentUi/permissionModes.ts';
import { Button, Divider, Label, Text, Title, Window, type UiContent, type UiElement } from '../../ui/elements.ts';
import type { Prompt } from '../../agents/linkFrames.ts';
import type { ApprovalPromptExt, MoveQuestion } from '../instances.ts';
import { wholeText } from './model.ts';
import { permissionPicker } from './permissions.ts';

/** The question the owner's bridge asks. `answer` is absent while the buttons are not yet armed. */
export function approvalWindow(
  prompt: Prompt & MoveQuestion & ApprovalPromptExt,
  answer?: (allow: boolean, session: boolean) => void,
  permissions?: { modes?: readonly PermissionChoice[] | undefined; chosen: string | null; set: (mode: string | null) => void },
): UiContent {
  const press = (allow: boolean, session: boolean): (() => void) | undefined => (answer ? () => answer(allow, session) : undefined);
  if (prompt.moves) {
    return Window('Your approval', [
      Title(prompt.title, 'warn'),
      ...prompt.lines.map((l) => Text(l)),
      Button('Allow once', press(true, true), 'primary'),
      Button(prompt.moves === 'guest' ? 'Always while it is connected' : 'Always for this persona', press(true, false)),
      Button('No', press(false, false), 'danger'),
    ]);
  }
  const buttons =
    prompt.kind === 'call'
      ? [Button('Run it once', press(true, true), 'primary'), Button('No', press(false, false), 'danger')]
      : [
          Button('Allow until I revoke it', press(true, false), 'primary'),
          Button('Allow for this session', press(true, true)),
          Button('No', press(false, false), 'danger'),
        ];
  // Allowing it with a mode chosen here is the yes to that mode too.
  const modeControls: UiElement[] =
    prompt.can_choose_mode && permissions
      ? [Label('Permissions: how much it does without asking you'), ...permissionPicker(permissions.modes, permissions.chosen, answer ? (m) => permissions.set(m.confirm || m.does !== ASKS_EVERY_TIME ? m.id : null) : undefined)]
      : [];
  return Window('Your approval', [
    Title(prompt.title, 'warn'),
    ...prompt.lines.map((l) => Text(l)),
    ...prompt.warnings.map((w) => Text(w, 'warn')),
    ...modeControls,
    ...buttons,
    Divider(),
    Label(prompt.kind === 'call' ? 'With:' : 'Its instructions, in full:'),
    ...wholeText(prompt.detail || '(none)').map((t) => Text(t, 'muted')),
  ]);
}
