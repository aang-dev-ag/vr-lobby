/** Studio Dashboard: live instances right now, your personas, friend's personas, and global outdated banner. */
import { Button, Card, Text, Window, type UiContent, type UiElement } from '../../ui/elements.ts';
import { CHARACTER_PRESETS, readInstructions } from '../character.ts';
import type { Persona } from '../messages.ts';
import { cardsGrid, offered, recipeOf, side, studioNav, type PanelActions, type PanelModel } from './model.ts';

export { studioNav } from './model.ts';

export function runsOn(m: PanelModel, p: Persona): string {
  const agent = offered(m, 'agents').find((o) => o.owner === p.agent.owner && o.offer.id === p.agent.offer);
  if (!agent) return 'not on offer here';
  return [agent.whose === 'yours' ? agent.offer.name : `${agent.offer.name} (${agent.whose})`, p.agent.model].filter(Boolean).join(' · ');
}

function voiceLabel(m: PanelModel, p: Persona): string {
  if (!p.voice) return 'Usual voice';
  return p.voice.voice ?? offered(m, 'voices').find((o) => o.owner === p.voice!.owner && o.offer.id === p.voice!.offer)?.offer.name ?? 'Voice';
}

function counts(m: PanelModel, p: Persona): string {
  const theirs = m.friend !== null && p.agent.owner === m.friend.key;
  const here = (theirs ? m.friendRunning : m.running).filter((r) => r.id === p.id).length;
  const away = m.putAway?.filter((x) => x.persona.id === p.id).length ?? 0;
  return [here > 0 ? `${here} in room` : 'not in room', ...(away > 0 ? [`${away} saved`] : [])].join(' · ');
}

function personaCard(m: PanelModel, a: PanelActions, p: Persona, isAssistant = false): UiElement {
  const traits = CHARACTER_PRESETS.filter((c) => readInstructions(p.instructions).presets.includes(c.id)).map((c) => c.label.toLowerCase());
  const summary = isAssistant
    ? `Plain assistant with all room tools · ${counts(m, p)}`
    : [runsOn(m, p), voiceLabel(m, p), ...traits, counts(m, p)].filter(Boolean).join(' · ');
  const mineRuns = isAssistant || p.agent.owner === m.me;
  const here = m.running.filter((r) => r.id === p.id).length;
  const away = m.putAway?.filter((x) => x.persona.id === p.id) ?? [];
  const canSpawn = mineRuns && !(m.putAway === null && here > 0);
  const actButtons: UiElement[] = [
    Button('Edit', () => a.open({ at: 'edit', id: p.id, tab: isAssistant ? 'brain' : 'identity' })),
  ];
  if (isAssistant) {
    actButtons.push(here > 0 ? Button('Put away', () => a.stop(p.id)) : Button('Call', () => a.callAssistant(), 'primary'));
  } else if (here === 0 && away.length > 0 && mineRuns) {
    actButtons.push(Button('Bring back', () => a.start(away[0]!.persona, { instance: away[0]!.instance }), 'primary'));
  } else if (canSpawn) {
    actButtons.push(Button('+ Spawn', () => a.start(p, m.putAway === null ? {} : { fresh: true }), 'primary'));
  }
  return Card(p.name, [
    Text(summary, 'muted'),
    { type: 'Flex', direction: 'row', gap: 12, padding: 0, justify: 'start', align: 'stretch', children: actButtons.map((b) => ({ ...b, sizing: { grow: 1 } })) },
  ]);
}

function runningCard(m: PanelModel, a: PanelActions): UiElement | null {
  if (m.running.length === 0) return null;
  const items = m.running.map((r): UiElement => {
    const def = recipeOf(m, r.id);
    const outdated = def !== undefined && def.rev !== r.rev;
    const notes = r.convo !== undefined ? (m.memories?.find((x) => x.instance === r.convo)?.notes.length ?? 0) : 0;
    const meta = [outdated ? 'Outdated' : 'In the room', ...(notes > 0 ? [`${notes} note${notes === 1 ? '' : 's'}`] : [])].join(' · ');
    const convo = r.convo;
    const controls: UiElement[] = convo !== undefined
      ? [
          Button('Chat', () => a.openChat(convo), 'primary'),
          ...(m.putAway !== null ? [Button('Refresh', () => a.openRefresh(r.id, convo), outdated ? 'primary' : 'normal')] : []),
          Button('Put away', () => a.stop(r.id, m.putAway === null ? undefined : convo)),
        ]
      : [Button('Put away', () => a.stop(r.id))];
    return Card(r.name, [
      Text(meta, outdated ? 'warn' : 'muted'),
      { type: 'Flex', direction: 'row', gap: 10, padding: 0, justify: 'start', align: 'stretch', children: controls.map((b) => ({ ...b, sizing: { grow: 1 } })) },
    ]);
  });
  return Card(`In the room right now (${m.running.length})`, [cardsGrid(items)]);
}

/** A new persona starts empty, or from a ready-made one. */
export function newPersona(a: PanelActions): UiContent {
  return {
    ...Window('New persona', [
      cardsGrid([
        Card('Empty', [Text('Start blank and pick name, character, voice and tools.', 'muted'), Button('Create empty', () => a.create(), 'primary')]),
        Card('GUPPI', [Text('A ready-made ship’s computer template.', 'muted'), Button('Create GUPPI', () => a.createGuppi(), 'primary')]),
      ]),
    ]),
    subtitle: 'What it starts from',
    bar: [{ id: 'back', label: '‹ Personas', press: () => a.open({ at: 'list' }) }],
  };
}

export function list(m: PanelModel, a: PanelActions): UiContent {
  const outdated = m.running.filter((r) => {
    const def = recipeOf(m, r.id);
    return def !== undefined && def.rev !== r.rev && r.convo !== undefined;
  });
  const header: UiElement[] = [];
  if (m.notice !== '') header.push(Text(m.notice, 'warn'));
  if (!m.bridge) header.push(Text('Your lobby bridge is not connected, or is too old for personas. You can still edit them and talk to your friend’s.', 'muted'));
  if (outdated.length > 0 && m.putAway !== null) {
    header.push(
      side(
        Text(`⚠ ${outdated.length} running instance${outdated.length === 1 ? ' is' : 's are'} outdated (${outdated.map((r) => r.name).join(', ')}).`, 'warn'),
        [Button('Refresh all outdated', () => a.refreshAllOutdated(), 'primary'), 320],
      ),
    );
  }
  const theirs = m.friend === null ? [] : m.personas.filter((p) => p.agent.owner === m.friend!.key);
  const mineCards: UiElement[] = [
    ...(m.assistant ? [personaCard(m, a, m.assistant, true)] : []),
    ...m.personas.filter((p) => !theirs.includes(p)).map((p) => personaCard(m, a, p)),
  ];
  const out: UiElement[] = [];
  const live = runningCard(m, a);
  if (live) out.push(live);
  out.push(Card('Your personas', mineCards.length > 0 ? [cardsGrid(mineCards)] : [Text('No personas yet. Make one, and pick what it runs on.', 'muted')]));
  if (theirs.length > 0) out.push(Card(`${m.friend!.name}’s personas`, [cardsGrid(theirs.map((p) => personaCard(m, a, p)))]));
  return {
    ...Window('Personas', out),
    subtitle: 'Manage live instances & persona recipes',
    chips: studioNav('list', a),
    ...(header.length > 0 ? { header } : {}),
    footer: [Button('+ New persona', () => a.open({ at: 'new' }), 'primary')],
  };
}
