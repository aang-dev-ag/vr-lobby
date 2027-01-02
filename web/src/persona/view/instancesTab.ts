/** The Instances tab of a persona in Personas Studio (standing, put away, memory notes, and friend's). */
import { Button, Card, Item, Label, Text, type UiElement } from '../../ui/elements.ts';
import type { RunningPersona } from '../../agents/linkFrames.ts';
import type { PutAway } from '../instances.ts';
import type { Persona } from '../messages.ts';
import { deleteConfirm, field, side, type PanelActions, type PanelModel } from './model.ts';

function memoryList(m: PanelModel, a: PanelActions, convo: string): UiElement[] {
  if (m.memories === null) return [];
  const notes = m.memories.find((x) => x.instance === convo)?.notes ?? [];
  if (notes.length === 0) return [Text('No memory notes saved.', 'muted')];
  return notes.map((n) => side(Item(n.name, `${n.about}\n${n.text}`), [Button('Delete', () => a.forget(convo, n.name), 'danger'), 180]));
}

function actionRow(children: UiElement[]): UiElement {
  return { type: 'Flex', direction: 'row', gap: 12, padding: 0, justify: 'start', align: 'stretch', wrap: true, children };
}

function noteSummary(m: PanelModel, convo: string | undefined): string {
  const notes = convo !== undefined ? (m.memories?.find((x) => x.instance === convo)?.notes.length ?? 0) : 0;
  return notes > 0 ? `${notes} memory note${notes === 1 ? '' : 's'}` : '';
}

function theirsInstances(m: PanelModel, a: PanelActions, p: Persona): UiElement[] {
  const out: UiElement[] = [];
  if (m.yours !== null) {
    for (const one of m.yours.filter((x) => x.id === p.id)) {
      out.push(Item(one.name, one.away ? 'Yours, put away' : 'Yours, in the room', () => a.open({ at: 'theirs', id: p.id, convo: one.convo })));
    }
    out.push(Button(`Add one of yours on ${m.friend!.name}’s computer`, () => a.theirs('add', p)));
  }
  const granted = m.granted.some((g) => g.id === p.id && g.rev === p.rev);
  if (granted && m.friendRunning.some((r) => r.id === p.id)) {
    out.push(field(m, a, 'say', `Say to ${p.name}`, m.say), Button('Send', () => a.send(p), 'primary'));
  } else {
    out.push(Button(granted ? `${m.friend!.name} has not started it` : `Ask ${m.friend!.name} to talk to it`, () => a.askFriend(p), 'primary'));
  }
  for (const l of m.lines) if (l.id === p.id) out.push(Text(l.text));
  return out;
}

function runningInstanceCard(
  m: PanelModel,
  a: PanelActions,
  p: Persona,
  r: RunningPersona,
  removing: string | undefined,
  stay: (instance?: string) => void,
): UiElement {
  const outdated = r.rev !== p.rev;
  const convo = r.convo;
  const hasStores = m.putAway !== null;
  const detail = [outdated ? 'Outdated · edited since started' : 'Up to date', noteSummary(m, convo)].filter(Boolean).join(' · ');
  const body: UiElement[] = [Text(detail, outdated ? 'warn' : 'muted')];
  if (convo !== undefined) {
    const controls: UiElement[] = [
      { ...Button('Chat', () => a.openChat(convo)), sizing: { width: 160, grow: 1 } },
      { ...Button('Call here', () => a.callHere(convo)), sizing: { width: 180, grow: 1 } },
      ...(hasStores ? [{ ...Button('Refresh…', () => a.openRefresh(p.id, convo), outdated ? 'primary' : 'normal'), sizing: { width: 190, grow: 1 } }] : []),
      { ...Button('Put away', () => a.stop(p.id, hasStores ? convo : undefined)), sizing: { width: 190, grow: 1 } },
      ...(hasStores ? [{ ...Button('Delete', () => stay(convo), 'danger'), sizing: { width: 160, grow: 1 } }] : []),
    ];
    body.push(actionRow(controls));
    if (hasStores) body.push(Button('Inspect & rename', () => a.open({ at: 'instance', id: p.id, convo, bring: { memory: true, history: false } })));
    body.push(...memoryList(m, a, convo));
    if (removing === convo) body.push(...deleteConfirm(r.name, () => (a.deleteInstance(convo), stay()), () => stay()));
  } else {
    body.push(Button('Put away', () => a.stop(p.id)));
  }
  return Card(r.name, body);
}

function awayInstanceCard(
  m: PanelModel,
  a: PanelActions,
  p: Persona,
  x: PutAway,
  removing: string | undefined,
  stay: (instance?: string) => void,
): UiElement {
  const outdated = x.persona.rev !== p.rev;
  const about = [outdated ? 'Outdated' : 'Up to date', x.title, noteSummary(m, x.instance)].filter(Boolean).join(' · ');
  const body: UiElement[] = [
    Text(about, outdated ? 'warn' : 'muted'),
    ...(x.why ? [Text(x.why, 'warn')] : []),
    actionRow([
      { ...Button('Bring back', () => a.start(x.persona, { instance: x.instance }), 'primary'), sizing: { width: 200, grow: 1 } },
      { ...Button('Refresh…', () => a.openRefresh(p.id, x.instance)), sizing: { width: 190, grow: 1 } },
      { ...Button('Delete', () => stay(x.instance), 'danger'), sizing: { width: 160, grow: 1 } },
    ]),
    ...memoryList(m, a, x.instance),
    ...(removing === x.instance ? deleteConfirm(x.name, () => (a.deleteInstance(x.instance), stay()), () => stay()) : []),
  ];
  return Card(x.name, body);
}

export function instancesTab(m: PanelModel, a: PanelActions, p: Persona, removing?: string): UiElement[] {
  if (m.friend !== null && p.agent.owner === m.friend.key) return theirsInstances(m, a, p);
  if (p.agent.owner !== m.me && p !== m.assistant) return [Text('Whoever’s computer it runs on is not here.', 'muted')];

  const here = m.running.filter((r) => r.id === p.id);
  const away = m.putAway?.filter((x) => x.persona.id === p.id) ?? [];
  const stay = (instance?: string): void => a.open({ at: 'edit', id: p.id, tab: 'instances', ...(instance !== undefined ? { removing: instance } : {}) });
  const out: UiElement[] = [];

  if (here.length > 0) out.push(Label('In the room'), ...here.map((r) => runningInstanceCard(m, a, p, r, removing, stay)));
  if (away.length > 0) out.push(Label('Put away'), ...away.map((x) => awayInstanceCard(m, a, p, x, removing, stay)));
  if (here.length === 0 && away.length === 0) {
    out.push(Text(`No ${p.name} instances yet. Use the button below to bring one into the room.`, 'muted'));
  }
  return out;
}
