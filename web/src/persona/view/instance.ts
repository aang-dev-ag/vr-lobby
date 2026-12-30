/** One instance: whether its persona has changed since, and what it remembers. */
import { Button, Card, Item, Text, Toggle, Window, ownerOnly, type UiContent, type UiElement } from '../../ui/elements.ts';
import type { PersonaV2 } from '../instances.ts';
import { deleteConfirm, field, side, unasked, type PanelActions, type PanelModel, type Screen } from './model.ts';

export function instance(m: PanelModel, a: PanelActions, p: PersonaV2, at: Extract<Screen, { at: 'instance' }>): UiContent | null {
  const run = m.running.find((r) => r.id === p.id && r.convo === at.convo);
  const away = run ? undefined : m.putAway?.find((x) => x.instance === at.convo);
  const name = run?.name ?? away?.name;
  if (name === undefined) return null;
  const out: UiElement[] = m.notice === '' ? [] : [Text(m.notice, 'warn')];
  const back = (): void => a.open({ at: 'edit', id: p.id, tab: 'room' });
  if (away?.why) out.push(Text(away.why, 'warn'));
  if (m.putAway !== null) out.push(ownerOnly(field(m, a, 'instance_name', 'Name', name)));
  if (run && run.rev !== p.rev && m.putAway !== null) {
    const bring = (part: Partial<typeof at.bring>): void => a.open({ ...at, bring: { ...at.bring, ...part } });
    out.push(Card(`${p.name} has changed since this one was made`, [
      Text('A new one takes its name and spot. This one is put away, so you can bring it back.', 'muted'),
      Toggle('Keep its memory', at.bring.memory, (memory) => bring({ memory })),
      Toggle('Keep what was said', at.bring.history, (history) => bring({ history })),
      Button(`Update to today’s ${p.name}`, () => {
        a.start(p, { refresh: at.convo, bring: at.bring });
        back();
      }, 'primary'),
    ]));
  }
  const memory = m.memories?.find((x) => x.instance === at.convo);
  if (m.memories !== null) {
    out.push(Card('What it remembers', memory?.notes.length
      ? memory.notes.map((n) => side(Item(n.name, `${n.about}\n${n.text}`), [ownerOnly(Button('Delete', () => a.forget(at.convo, n.name), 'danger')), 190]))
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
    ...(unasked(m, p) ? { guestReadOnly: true } : {}),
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
      : [there, ...(m.putAway === null ? [] : [ownerOnly(Button('Delete for good', () => a.open({ ...at, removing: true }), 'danger'))])],
  };
}
