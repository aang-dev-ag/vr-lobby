/** Everything one persona, or one instance of it, is given, in three tabs; what is yours can be written there. */
import { Button, Card, Label, Text, Transcript, Window, ownerOnly, type BarButton, type TranscriptLine, type UiContent, type UiElement } from '../../ui/elements.ts';
import type { Inspection, Part, Variable } from '../agentSetup.ts';
import type { PersonaV2 } from '../instances.ts';
import { field, side, wholeText, type InspectTab, type PanelActions, type PanelModel, type Screen } from './model.ts';

type At = Extract<Screen, { at: 'inspect' }>;

const SHORT = 160;

function part(m: PanelModel, a: PanelActions, at: At, p: Part, index: number): UiElement {
  const whole = at.open === index;
  const out: UiElement[] = [];
  if (p.edit === 'all' || p.edit === 'program') {
    out.push(field(m, a, p.edit === 'all' ? 'told_all' : 'told_program', 'Press to write', p.text));
  } else if (p.text === '') {
    out.push(Text('Nothing.', 'muted'));
  } else if (whole) {
    out.push(...wholeText(p.text).map((text) => Text(text)));
  } else {
    out.push({ type: 'Text', text: p.text, tone: 'plain', font: 'small', lines: 3 });
  }
  if (p.edit === 'persona') out.push(ownerOnly(Button('Edit', () => a.open({ at: 'edit', id: at.id, tab: 'who' }))));
  else if (p.edit === undefined && p.text.length > SHORT) {
    const { open: _, ...closed } = at;
    out.push(Button(whole ? 'Show less' : 'Show all', () => a.open(whole ? closed : { ...at, open: index })));
  }
  return Card(`${index + 1} · ${p.from}`, out);
}

function toolLines(of: Inspection): TranscriptLine[] {
  return of.tools.flatMap((s) => {
    const lines: TranscriptLine[] = [{ kind: 'who', text: s.on ? s.group : `${s.group} · off`, tone: 'user' }];
    if (!s.on) lines.push({ kind: 'thought', text: `✕ ${s.asked.join(' · ')}` });
    else {
      if (s.free.length > 0) lines.push({ kind: 'log', text: `✓ ${s.free.join(' · ')}` });
      if (s.asked.length > 0) lines.push({ kind: 'log', text: `? ${s.asked.join(' · ')}`, tone: 'warn' });
    }
    return lines;
  });
}

const BY = { lobby: 'set by the lobby', yours: 'yours', secret: 'yours, secret: not shown' } as const;

function variable(a: PanelActions, at: At, v: Variable): UiElement {
  const shown = v.by === 'secret' ? '••••••' : v.value;
  const item: UiElement = { type: 'Item', title: v.name, detail: `${shown}\n${BY[v.by]}`, press: () => a.draft(v.name, v.by === 'secret' ? '' : v.value) };
  return v.by === 'lobby' ? item : side(item, [ownerOnly(Button('Remove', () => a.removeVariable(at.id, v.name), 'danger')), 200]);
}

function settings(m: PanelModel, a: PanelActions, at: At, of: Inspection): UiElement[] {
  const row = ([name, value]: readonly [string, string]): UiElement => ({
    type: 'Flex', direction: 'row', gap: 14, padding: 0, justify: 'start', align: 'start',
    children: [
      { type: 'Text', text: name, tone: 'muted', font: 'small', sizing: { width: 300 } },
      { type: 'Text', text: value, tone: 'plain', font: 'small', sizing: { grow: 1, width: 600 } },
    ],
  });
  const out: UiElement[] = of.settings.map((s) => Card(s.title, s.rows.map(row)));
  if (of.program === '') return out;
  out.push(Card(`Variables ${of.program} is started with`, [
    ...of.variables.map((v) => variable(a, at, v)),
    ...(of.variables.length === 0 ? [Text('None from the page.', 'muted')] : []),
  ]));
  out.push(Card('Set one', [
    field(m, a, 'var_name', 'Name', m.draft.name),
    field(m, a, 'var_value', 'Value', m.draft.value),
    ownerOnly(Button('Save it', m.draft.name !== '' && m.draft.value !== '' ? () => a.saveVariable(at.id) : undefined, 'primary')),
    Label('It counts for instances started from then on. Where the bridge’s configuration sets one, that stays.'),
  ]));
  return out;
}

export function inspectView(m: PanelModel, a: PanelActions, p: PersonaV2, at: At): UiContent {
  const of = m.inspection;
  const chip = (id: InspectTab, label: string): BarButton => ({
    id, label, on: at.tab === id, ...(at.tab === id ? { style: 'primary' as const } : {}), press: () => a.open({ ...at, tab: id }),
  });
  const out: UiElement[] = m.notice === '' ? [] : [Text(m.notice, 'warn')];
  if (!of) out.push(Text('Your lobby bridge is not connected, so there is nothing to show of how it is set up.', 'muted'));
  else if (at.tab === 'told') out.push(Label('Given to it in this order'), ...of.told.map((t, i) => part(m, a, at, t, i)));
  else if (at.tab === 'tools') out.push(Label('✓ runs without asking · ? asks you · ✕ not there'), Transcript(toolLines(of)), Label('The program’s own shell and file tools are held back only as far as it asks permission.'));
  else out.push(...settings(m, a, at, of));
  const run = m.running.find((r) => r.convo === at.convo);
  return {
    ...Window(`Inspect: ${run?.name ?? p.name}`, out),
    // Paths, variables and what was written for the agents: its owner's to change.
    guestReadOnly: true,
    subtitle: run ? 'What this one is given' : `What a new ${p.name} is given`,
    bar: [{ id: 'back', label: '‹ Back', press: () => a.open(run?.convo === undefined ? { at: 'edit', id: p.id } : { at: 'instance', id: p.id, convo: run.convo, bring: { memory: true, history: false } }) }],
    chips: [chip('told', 'What it is told'), chip('tools', 'Tools'), chip('settings', 'Settings')],
  };
}

