/** What concerns everything at once, each only after a second press. */
import { Button, Card, Text, Toggle, Window, type UiContent, type UiElement } from '../../ui/elements.ts';
import { isGuppiPersona } from '../guppiTemplate.ts';
import { cardsGrid, side, studioNav, type CleanUp, type PanelActions, type PanelModel, type Screen } from './model.ts';

export function cleanUp(m: PanelModel, a: PanelActions, at: Extract<Screen, { at: 'cleanup' }>): UiContent {
  const doomed = m.personas.filter((p) => !at.keepTemplates || !isGuppiPersona(p)).length;
  const task = (what: CleanUp, title: string, about: string, label: string, count: number | null, ...options: UiElement[]): UiElement =>
    Card(title, [
      Text(about, 'muted'),
      ...options,
      at.confirm === what
        ? side(Button(`Yes: ${label.toLowerCase()}`, () => a.cleanUp(what, at.keepTemplates), 'danger'), [Button('No', () => a.open({ at: 'cleanup', keepTemplates: at.keepTemplates })), 200])
        : Button(count === null ? label : `${label} (${count})`, count !== 0 ? () => a.open({ ...at, confirm: what }) : undefined, 'danger'),
    ]);
  const tasks: UiElement[] = [
    // Only the page's own persona host knows of instances, and can delete them.
    ...(m.putAway === null ? [] : [task('scratch', 'Start from scratch',
      'Deletes every instance and conversation, in the room and put away, with what each gathered: memory, what was said, its panel and pictures, wake-ups, thread watches and the activity log. Your personas, your settings, what you allowed, what was built in the room and the programs’ own files on the computer stay. There is no undo. Your agent then opens one fresh conversation, with its puppet.',
      'Start from scratch', null)]),
    task('room', 'The room', 'Every instance is put away. Each can be brought back.', 'Put all away', m.running.length),
    task('personas', 'Personas', m.friend ? `Deleted for you and ${m.friend.name}. There is no undo.` : 'There is no undo.', 'Delete personas', doomed,
      Toggle('Keep those made from a template', at.keepTemplates, (keepTemplates) => a.open({ at: 'cleanup', keepTemplates }))),
    task('approvals', 'What you allowed', 'Every persona asks again.', 'Take everything back', m.approvals.length),
  ];
  return {
    ...Window('Clean up', [
      ...(m.notice === '' ? [] : [Text(m.notice, 'warn')]),
      cardsGrid(tasks),
    ]),
    subtitle: 'Bulk actions with confirmation',
    chips: studioNav('cleanup', a),
  };
}
