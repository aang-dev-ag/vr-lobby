/** The question only the player answers. */
import { Button, Divider, Label, Text, Title, Toggle, Window, type UiContent, type UiElement } from '../../ui/elements.ts';
import type { Prompt } from '../../world/linkFrames.ts';
import type { ApprovalPromptExt, MoveQuestion } from '../instances.ts';
import { wholeText } from './model.ts';

/** The question the owner's bridge asks. `answer` is absent while the buttons are not yet armed. */
export function approvalWindow(
  prompt: Prompt & MoveQuestion & ApprovalPromptExt,
  answer?: (allow: boolean, session: boolean) => void,
  autoApprove?: { on: boolean; set: (on: boolean) => void },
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
  const autoControls: UiElement[] =
    prompt.can_auto_approve && autoApprove
      ? [
          Toggle('Auto-approve its tool calls', autoApprove.on, answer ? autoApprove.set : undefined),
          ...(autoApprove.on
            ? [Label('Commands and file changes it asks for will run without asking you.', 'warn')]
            : []),
        ]
      : [];
  return Window('Your approval', [
    Title(prompt.title, 'warn'),
    ...prompt.lines.map((l) => Text(l)),
    ...prompt.warnings.map((w) => Text(w, 'warn')),
    ...autoControls,
    ...buttons,
    Divider(),
    Label(prompt.kind === 'call' ? 'With:' : 'Its instructions, in full:'),
    ...wholeText(prompt.detail || '(none)').map((t) => Text(t, 'muted')),
  ]);
}
