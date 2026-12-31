/** One of this player's instances that runs on the other player's computer: what was said, and what to do with it. */
import { Button, Text, Window, type UiContent, type UiElement } from '../../ui/elements.ts';
import type { GuestState } from '../guestInstances.ts';
import type { PersonaV2 } from '../instances.ts';
import { deleteConfirm, field, type PanelActions, type PanelModel, type Screen } from './model.ts';

const DOING: Partial<Record<GuestState, string>> = { working: 'Working', starting: 'Starting', error: 'Stopped with a fault' };

export function theirs(m: PanelModel, a: PanelActions, p: PersonaV2, at: Extract<Screen, { at: 'theirs' }>): UiContent | null {
  const one = m.yours?.find((x) => x.id === p.id && x.convo === at.convo);
  if (!one || !m.friend) return null;
  const whose = m.friend.name;
  const chat = m.theirChat?.convo === at.convo ? m.theirChat : null;
  const back = (): void => a.open({ at: 'edit', id: p.id, tab: 'room' });
  const out: UiElement[] = m.notice === '' ? [] : [Text(m.notice, 'warn')];
  if (chat === null) out.push(Text('Asking for what was said…', 'muted'));
  else if (chat.lines.length === 0) out.push(Text('Nothing has been said yet.', 'muted'));
  for (const l of chat?.lines ?? []) out.push(Text(l.from === 'agent' ? `${one.name}: ${l.text}` : l.text, l.from === 'agent' ? undefined : 'muted'));
  if (chat?.state === 'asking') out.push(Text(`It is waiting for ${whose} to allow something.`, 'warn'));
  else if (chat?.state && DOING[chat.state]) out.push(Text(DOING[chat.state]!, 'muted'));
  if (!one.away) out.push(field(m, a, 'say', `Say to ${one.name}`, m.say), Button('Send', () => a.send(p, at.convo), 'primary'));
  return {
    ...Window(one.name, out),
    subtitle: `Yours, on ${whose}’s computer · ${one.away ? 'put away' : 'in the room'}`,
    bar: [{ id: 'back', label: `‹ ${p.name}`, press: back }],
    footer: at.removing
      ? deleteConfirm(one.name, () => {
        a.theirs('delete', at.convo);
        back();
      }, () => a.open({ ...at, removing: false }))
      : [
        one.away
          ? Button('Bring back', () => a.theirs('back', at.convo), 'primary')
          : Button('Put away', () => {
            a.theirs('away', at.convo);
            back();
          }),
        Button('Delete for good', () => a.open({ ...at, removing: true }), 'danger'),
      ],
  };
}
