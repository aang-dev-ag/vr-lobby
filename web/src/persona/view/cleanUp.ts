/** What concerns everything at once, each only after a second press. */
import { Button, Card, Text, Toggle, Window, type UiContent, type UiElement } from '../../ui/elements.ts';
import { isGuppiPersona } from '../guppiTemplate.ts';
import { side, type CleanUp, type PanelActions, type PanelModel, type Screen } from './model.ts';

export function cleanUp(m: PanelModel, a: PanelActions, at: Extract<Screen, { at: 'cleanup' }>): UiContent {
  const doomed = m.personas.filter((p) => !at.keepTemplates || !isGuppiPersona(p)).length;
  const task = (what: CleanUp, title: string, about: string, label: string, count: number, ...options: UiElement[]): UiElement =>
    Card(title, [
      Text(about, 'muted'),
      ...options,
      at.confirm === what
        ? side(Button(`Yes: ${label.toLowerCase()}`, () => a.cleanUp(what, at.keepTemplates), 'danger'), [Button('No', () => a.open({ at: 'cleanup', keepTemplates: at.keepTemplates })), 200])
        : Button(`${label} (${count})`, count > 0 ? () => a.open({ ...at, confirm: what }) : undefined, 'danger'),
    ]);
  return {
    // All of it deletes or takes back.
    guestReadOnly: true,
    ...Window('Clean up', [
      ...(m.notice === '' ? [] : [Text(m.notice, 'warn')]),
      task('room', 'The room', 'Every instance is put away. Each can be brought back.', 'Put all away', m.running.length),
      task('personas', 'Personas', m.friend ? `Deleted for you and ${m.friend.name}. There is no undo.` : 'There is no undo.', 'Delete personas', doomed,
        Toggle('Keep those made from a template', at.keepTemplates, (keepTemplates) => a.open({ at: 'cleanup', keepTemplates }))),
      task('approvals', 'What you allowed', 'Every persona asks again.', 'Take everything back', m.approvals.length),
    ]),
    bar: [{ id: 'back', label: '‹ All', press: () => a.open({ at: 'list' }) }],
  };
}
