/** One instance: quick actions, refresh dialog trigger, rename, and what it remembers. */
import { Button, Card, Item, Text, Window, type UiContent, type UiElement } from '../../ui/elements.ts';
import type { Persona } from '../messages.ts';
import { deleteConfirm, field, side, type PanelActions, type PanelModel, type Screen } from './model.ts';

export function instance(m: PanelModel, a: PanelActions, p: Persona, at: Extract<Screen, { at: 'instance' }>): UiContent | null {
  const run = m.running.find((r) => r.id === p.id && r.convo === at.convo);
  const away = run ? undefined : m.putAway?.find((x) => x.instance === at.convo);
  const name = run?.name ?? away?.name;
  if (name === undefined) return null;
  const outdated = run ? run.rev !== p.rev : (away?.persona.rev ?? p.rev) !== p.rev;
  const out: UiElement[] = m.notice === '' ? [] : [Text(m.notice, 'warn')];
  const back = (): void => a.open({ at: 'edit', id: p.id, tab: 'instances' });
  if (away?.why) out.push(Text(away.why, 'warn'));
  if (m.putAway !== null) out.push(field(m, a, 'instance_name', 'Name', name));
  const quick: UiElement[] = [];
  if (run) {
    quick.push(Button('Chat', () => a.openChat(at.convo), 'primary'));
    quick.push(Button('Call here', () => a.callHere(at.convo)));
  }
  if (m.putAway !== null) {
    quick.push(Button('Refresh…', () => a.openRefresh(p.id, at.convo), outdated ? 'primary' : 'normal'));
  }
  if (quick.length > 0) {
    out.push(Card(outdated ? `${p.name} has changed since this one was made` : 'Instance actions', [
      Text(outdated ? 'Refresh replaces this instance with the latest persona settings. The old one is kept put away.' : 'Chat with it, call it over, or start a fresh copy with current settings.', outdated ? 'warn' : 'muted'),
      {
        type: 'Flex',
        direction: 'row',
        gap: 12,
        padding: 0,
        justify: 'start',
        align: 'stretch',
        wrap: true,
        children: quick.map((b) => ({ ...b, sizing: { width: 190, grow: 1 } })),
      },
    ]));
  }
  const memory = m.memories?.find((x) => x.instance === at.convo);
  if (m.memories !== null) {
    out.push(Card('What it remembers', memory?.notes.length
      ? memory.notes.map((n) => side(Item(n.name, `${n.about}\n${n.text}`), [Button('Delete', () => a.forget(at.convo, n.name), 'danger'), 190]))
      : [Text('It has kept no note.', 'muted')]));
  }
  const there = run
    ? Button('Put away', () => {
      a.stop(p.id, at.convo);
      back();
    })
    : Button('Bring back', () => a.start(away!.persona, { instance: at.convo }), 'primary');
  return {
    ...Window(name, out),
    subtitle: `One of ${p.name} · ${run ? 'in the room' : 'put away'}`,
    bar: [
      { id: 'inspect', label: 'Inspect', press: () => a.open({ at: 'inspect', id: p.id, convo: at.convo, tab: 'told' }) },
      { id: 'back', label: `‹ ${p.name}`, press: back },
    ],
    footer: at.removing
      ? deleteConfirm(name, () => {
        a.deleteInstance(at.convo);
        back();
      }, () => a.open({ ...at, removing: false }))
      : [there, ...(m.putAway === null ? [] : [Button('Delete for good', () => a.open({ ...at, removing: true }), 'danger')])],
  };
}
