/**
 * What the persona windows show, from the state alone: the reusable parts (ui/elements.ts) and what
 * pressing them asks for. Every string from a persona, an offer or the other player is drawn as text.
 */
import { Badge, Button, Card, Divider, Item, Label, Row, Text, Title, Toggle, Window, Field, ownerOnly, type UiContent, type UiElement } from '../ui/elements.ts';
import type { Grant, Prompt, RunningPersona } from '../world/bridgeV2.ts';
import { CHARACTER_PRESETS, readInstructions } from './character.ts';
import { PERSONA_COLORS } from './colors.ts';
import { isGuppiPersona } from './guppiTemplate.ts';
import type {
  ApprovalPromptExt,
  AutoApproveGrant,
  Bring,
  InstanceMemory,
  MoveGrant,
  MoveQuestion,
  OffersV2,
  PersonaV2,
  PutAway,
  StartWish,
} from './instances.ts';

export type Screen =
  | { at: 'list' }
  | { at: 'edit'; id: string }
  | { at: 'approvals' }
  | { at: 'memory' }
  /** Before one is refreshed: what its successor brings along. */
  | { at: 'refresh'; id: string; instance: string; name: string; bring: Bring };
export type FieldId = 'name' | 'character' | 'instructions' | 'say';

export interface PanelModel {
  screen: Screen;
  /** This player's person key id; null until the key is there. */
  me: string | null;
  friend: { key: string; name: string } | null;
  /** The bridge is connected and knows personas. */
  bridge: boolean;
  mine: OffersV2 | null;
  theirs: OffersV2 | null;
  /** The default persona every player has; null where there is none. */
  assistant: PersonaV2 | null;
  personas: readonly PersonaV2[];
  /** The personas the own bridge runs, each with a body in the room; several where it knows of instances. */
  running: readonly RunningPersona[];
  /** The instances that can be brought back; null where the bridge runs each persona once. */
  putAway: readonly PutAway[] | null;
  /** The notes the instances keep; null where the bridge has no such thing. */
  memories: readonly InstanceMemory[] | null;
  approvals: readonly Grant[];
  friendRunning: readonly (RunningPersona & { bodies?: readonly string[] })[];
  /** What the other player's bridge lets this player use. */
  granted: ReadonlyArray<{ id: string; rev: number }>;
  field: { id: FieldId; value: string; selection: readonly [number, number] } | null;
  say: string;
  /** What was said to and by each persona, the other player's included. */
  lines: ReadonlyArray<{ id: string; text: string }>;
  notice: string;
}

export interface PanelActions {
  open(screen: Screen): void;
  create(): void;
  createGuppi(): void;
  updateFromGuppi(id: string): void;
  edit(persona: PersonaV2): void;
  /** Gives a persona a ready-made trait, or takes it away. */
  trait(id: string, preset: string, on: boolean): void;
  remove(id: string): void;
  field(id: FieldId, value: string, selection?: readonly [number, number]): void;
  clearField(id: FieldId): void;
  doneField(): void;
  start(persona: PersonaV2, wish?: StartWish): void;
  /** Puts away one instance by the key of its conversation, or all of the persona's. */
  stop(id: string, instance?: string): void;
  /** Lets the other player talk to it, or use what of ours it uses. */
  allowFriend(persona: PersonaV2): void;
  /** Asks the other player for what of theirs it uses. */
  askFriend(persona: PersonaV2): void;
  send(persona: PersonaV2): void;
  revoke(grant: Grant): void;
  /** Turns auto-approve on or off on an existing grant (Minimal Bridge). */
  setAutoApprove(grant: Grant, on: boolean): void;
  /** Deletes a note of an instance. */
  forget(instance: string, note: string): void;
  /** Starts the default assistant. */
  callAssistant(): void;
}

interface Owned<T> {
  owner: string;
  whose: string;
  offer: T;
}

/** The offers of both players, each with whose it is. */
function offered<K extends 'agents' | 'voices' | 'mcp'>(m: PanelModel, kind: K): Array<Owned<OffersV2[K][number]>> {
  const of = (offers: OffersV2 | null, owner: string | null, whose: string): Array<Owned<OffersV2[K][number]>> =>
    owner === null ? [] : (offers?.[kind] ?? []).map((offer) => ({ owner, whose, offer }));
  return [...of(m.mine, m.me, 'yours'), ...of(m.theirs, m.friend?.key ?? null, `${m.friend?.name ?? 'friend'}'s`)];
}

const chosen = (on: boolean, label: string, detail: string, press: () => void): UiElement => Item(on ? `✓ ${label}` : label, detail, press);

function field(m: PanelModel, a: PanelActions, id: FieldId, label: string, value: string): UiElement {
  const active = m.field?.id === id;
  const shown = active ? m.field!.value : value;
  return Field(label, shown, active, () => a.field(id, shown), {
    key: `field:${id}`,
    ...(active ? { selection: m.field!.selection } : {}),
    onSelect: (start, end) => a.field(id, shown, [start, end]),
    onClear: () => a.clearField(id),
    onDone: () => a.doneField(),
  });
}

function summary(m: PanelModel, p: PersonaV2): string {
  const agent = offered(m, 'agents').find((o) => o.owner === p.agent.owner && o.offer.id === p.agent.offer);
  return agent ? `${agent.offer.name} (${agent.whose})` : 'its agent is not on offer here';
}

function status(m: PanelModel, p: PersonaV2): UiElement[] {
  const out: UiElement[] = [];
  const here = m.running.filter((r) => r.id === p.id);
  const earlier = here.every((r) => r.rev !== p.rev) ? 'An earlier version runs here' : 'Running here';
  if (here.length > 0) out.push(Badge(here.length > 1 ? `${here.length} in the room` : earlier, 'good'));
  if (m.friendRunning.some((r) => r.id === p.id)) out.push(Badge(`Running at ${m.friend?.name ?? 'your friend'}'s`, 'good'));
  return out;
}

function list(m: PanelModel, a: PanelActions): UiElement[] {
  const out: UiElement[] = [];
  if (!m.bridge) out.push(Text('Your lobby bridge is not connected, or is too old for personas. You can still edit them and talk to your friend’s.', 'muted'));
  const helper = m.assistant;
  if (helper) {
    const here = m.running.some((r) => r.id === helper.id);
    out.push(Item(helper.name, `${here ? 'Running · ' : ''}changes your settings for you, by talking`, () => a.callAssistant()));
    if (here) out.push(Button(`Put ${helper.name} away`, () => a.stop(helper.id)));
  }
  for (const p of m.personas) out.push(Item(p.name, `${m.running.some((r) => r.id === p.id) ? 'Running · ' : ''}${summary(m, p)}`, () => a.open({ at: 'edit', id: p.id })));
  if (m.personas.length === 0) out.push(Text('No personas yet. Make one, and pick who runs it.', 'muted'));
  out.push(Row([Button('New persona', () => a.create(), 'primary'), Button('What I allowed', () => a.open({ at: 'approvals' }))]));
  out.push(Button('New from template: GUPPI', () => a.createGuppi()));
  if (m.memories?.length) out.push(Button('What they remember', () => a.open({ at: 'memory' })));
  return out;
}

function voiceChoices(m: PanelModel, a: PanelActions, p: PersonaV2): UiElement[] {
  const out: UiElement[] = [];
  const voices = offered(m, 'voices');
  if (voices.length > 0) {
    const { voice: _, ...silent } = p;
    out.push(Card('Voice, and where it is made', [
      chosen(!p.voice, 'The usual voice', '', () => a.edit(silent)),
      ...voices.flatMap((o) =>
        (o.offer.voices.length > 0 ? o.offer.voices : [undefined]).map((name) =>
          chosen(
            p.voice?.owner === o.owner && p.voice.offer === o.offer.id && p.voice.voice === name,
            name ?? 'Usual voice',
            `${o.offer.name} (${o.whose})`,
            () => a.edit({ ...p, voice: { owner: o.owner, offer: o.offer.id, ...(name !== undefined ? { voice: name } : {}) } }),
          ),
        ),
      ),
    ]));
  }
  return out;
}

const STANDS = 'It stands in the room. Face it, or its window, to talk to it.';

/** Where the bridge runs a persona once. */
function single(m: PanelModel, a: PanelActions, p: PersonaV2): UiElement[] {
  const here = m.running.find((r) => r.id === p.id);
  return [
    ...(here?.rev !== p.rev ? [Button('Start it', () => a.start(p), 'primary')] : []),
    ...(here ? [Button('Stop it', () => a.stop(p.id)), Text(STANDS, 'muted')] : []),
  ];
}

/** Where it has instances: those in the room, those put away, and one more. */
function instances(m: PanelModel, a: PanelActions, p: PersonaV2, putAway: readonly PutAway[]): UiElement[] {
  const here = m.running.filter((r) => r.id === p.id);
  const away = putAway.filter((x) => x.persona.id === p.id);
  const out: UiElement[] = [];
  if (here.length === 0) out.push(Button('Start it', () => a.start(p), 'primary'));
  // With none here and none put away, starting it is already a new one.
  if (here.length > 0 || away.length > 0) out.push(Button('Start a new one', () => a.start(p, { fresh: true })));
  const refresh = (instance: string, name: string): UiElement =>
    Button(`Refresh ${name}`, () => a.open({ at: 'refresh', id: p.id, instance, name, bring: { memory: true, history: false } }), 'primary');
  for (const r of here) {
    const version = r.rev === p.rev ? '' : ' (an earlier version)';
    out.push(Button(`Put ${r.name} away${version}`, () => a.stop(p.id, r.convo)));
  }
  if (here.length > 0) out.push(Text(STANDS, 'muted'));
  if (away.length > 0) {
    out.push(Card('Put away', away.map((x) => {
      const version = x.persona.rev === p.rev ? '' : 'an earlier version · ';
      return Item(`Bring back ${x.name}`, `${version}${x.title}`, () => a.start(x.persona, { instance: x.instance }));
    })));
    for (const x of away) if (x.persona.rev !== p.rev) out.push(refresh(x.instance, x.name));
  }
  return out;
}

/** Starting it, asking for it and talking to it. */
function running(m: PanelModel, a: PanelActions, p: PersonaV2): UiElement[] {
  const out: UiElement[] = [];
  const mineRuns = p.agent.owner === m.me;
  const theirsRuns = m.friend !== null && p.agent.owner === m.friend.key;
  const borrowsTheirs = m.friend !== null && mineRuns && (p.voice?.owner === m.friend.key || p.mcp.some((x) => x.owner === m.friend!.key));
  const lendsMine = theirsRuns && (p.voice?.owner === m.me || p.mcp.some((x) => x.owner === m.me));
  if (mineRuns) {
    out.push(...(m.putAway === null ? single(m, a, p) : instances(m, a, p, m.putAway)));
    if (m.friend) out.push(ownerOnly(Button(`Let ${m.friend.name} talk to it`, () => a.allowFriend(p))));
    if (borrowsTheirs) out.push(ownerOnly(Button(`Ask ${m.friend!.name} for what is theirs`, () => a.askFriend(p))));
  } else if (theirsRuns) {
    const granted = m.granted.some((g) => g.id === p.id && g.rev === p.rev);
    if (granted && m.friendRunning.some((r) => r.id === p.id)) {
      out.push(field(m, a, 'say', `Say to ${p.name}`, m.say));
      out.push(Button('Send', () => a.send(p), 'primary'));
    } else {
      out.push(Button(granted ? `${m.friend!.name} has not started it` : `Ask ${m.friend!.name} to talk to it`, () => a.askFriend(p), 'primary'));
    }
    if (lendsMine) out.push(ownerOnly(Button('Let it use what is yours', () => a.allowFriend(p))));
  } else {
    out.push(Text('Whoever offers its agent is not here.', 'muted'));
  }
  return out;
}

function edit(m: PanelModel, a: PanelActions, p: PersonaV2): UiElement[] {
  const agents = offered(m, 'agents');
  const agent = agents.find((o) => o.owner === p.agent.owner && o.offer.id === p.agent.offer);
  const said = readInstructions(p.instructions);
  const out: UiElement[] = [
    ...status(m, p),
    ...(p.agent.owner === m.me && m.putAway !== null
      ? m.running.flatMap((r) => {
          const convo = r.convo;
          if (r.id !== p.id || r.rev === p.rev || convo === undefined) return [];
          return [Button(`Refresh ${r.name}`, () => a.open({ at: 'refresh', id: p.id, instance: convo, name: r.name, bring: { memory: true, history: false } }), 'primary')];
        })
      : []),
    ...(isGuppiPersona(p) ? [Button('Update from GUPPI template', () => a.updateFromGuppi(p.id))] : []),
    field(m, a, 'name', 'Name', p.name),
    Card('Character', [
      ...CHARACTER_PRESETS.map((c) => Toggle(c.label, said.presets.includes(c.id), (on) => a.trait(p.id, c.id, on))),
      field(m, a, 'character', 'In your own words', said.own),
    ]),
    field(m, a, 'instructions', 'Instructions', said.task),
  ];

  out.push(Card('Agent and machine', [
    ...agents.map((o) => chosen(o === agent, o.offer.name, o.whose, () => a.edit({ ...p, agent: { owner: o.owner, offer: o.offer.id } }))),
    ...(agents.length === 0 ? [Text('Nobody offers an agent yet: lend one under Bridge ▸ Configure on the wrist menu.', 'muted')] : []),
  ]));
  if (agent && agent.offer.models.length > 0) {
    const { model: _, ...usual } = p.agent;
    out.push(Card('Model', [
      chosen(p.agent.model === undefined, 'Its usual model', '', () => a.edit({ ...p, agent: usual })),
      ...agent.offer.models.map((model) => chosen(p.agent.model === model, model, '', () => a.edit({ ...p, agent: { ...usual, model } }))),
    ]));
  }
  if (agent && agent.offer.efforts && agent.offer.efforts.length > 0) {
    const { effort: _, ...usualEffort } = p.agent;
    out.push(Card('Effort', [
      chosen(p.agent.effort === undefined, 'Its usual effort', '', () => a.edit({ ...p, agent: usualEffort })),
      ...agent.offer.efforts.map((effort) => chosen(p.agent.effort === effort, effort, '', () => a.edit({ ...p, agent: { ...usualEffort, effort } }))),
    ]));
  }

  out.push(...voiceChoices(m, a, p));

  if (m.putAway !== null) {
    const { color: _, ...plainColor } = p;
    out.push(Card('Colour', [
      chosen(p.color === undefined, 'Default', '', () => a.edit(plainColor)),
      ...PERSONA_COLORS.map((swatch) => chosen(p.color === swatch.hex, swatch.label, swatch.hex, () => a.edit({ ...plainColor, color: swatch.hex }))),
    ]));
  }

  const groups = (p.agent.owner === m.me ? m.mine : m.theirs)?.room_tools ?? m.mine?.room_tools ?? [];
  if (groups.length > 0) {
    out.push(Card('Room tools', groups.map((g) =>
      Toggle(g.label, p.room_tools.includes(g.id), (on) =>
        a.edit({ ...p, room_tools: on ? [...p.room_tools, g.id] : p.room_tools.filter((id) => id !== g.id) })),
    )));
  }

  for (const o of offered(m, 'mcp')) {
    const pick = p.mcp.find((x) => x.owner === o.owner && x.offer === o.offer.id);
    const set = (tool: string, on: boolean): void => {
      const tools = on ? [...(pick?.tools ?? []), tool] : (pick?.tools ?? []).filter((t) => t !== tool);
      const others = p.mcp.filter((x) => x !== pick);
      a.edit({ ...p, mcp: tools.length > 0 ? [...others, { owner: o.owner, offer: o.offer.id, tools }] : others });
    };
    out.push(Card(`${o.offer.name} (${o.whose})`, [
      ...o.offer.tools.map((t) => Toggle(t.name, pick?.tools.includes(t.name) ?? false, (on) => set(t.name, on))),
      ...(o.offer.tools.length === 0 ? [Text(o.offer.error ?? 'Its tools are not listed yet.', 'muted')] : []),
    ]));
  }
  out.push(Label('Room and offered tools are limited to what is picked here. The agent’s own shell and file tools are held back only as far as it asks permission.', 'warn'));
  if (m.putAway === null) {
    const { auto_approve: auto, ...asking } = p;
    out.push(ownerOnly(Toggle('Auto-approve', auto === true, (on) => a.edit(on ? { ...asking, auto_approve: true } : asking))));
    if (auto) out.push(Label('It does what it asks to without asking, once its owner has allowed it so: commands and file changes on their computer too.', 'warn'));
  } else {
    out.push(Label('Auto-approve is chosen by the owner when allowing this persona, or under What I allowed.', 'muted'));
  }
  out.push(Divider());

  out.push(...running(m, a, p));
  if (m.friendRunning.some((r) => r.id === p.id)) for (const l of m.lines) if (l.id === p.id) out.push(Text(l.text));
  out.push(Row([Button('Back', () => a.open({ at: 'list' })), ownerOnly(Button('Delete', () => a.remove(p.id), 'danger'))]));
  return out;
}

function approvals(m: PanelModel, a: PanelActions): UiElement[] {
  return [
    ...m.approvals.flatMap((g) => {
      const ext = g as Grant & MoveGrant & AutoApproveGrant;
      const autoOn = ext.auto_approve === true;
      return [
        Title(g.persona_name),
        Text(
          `${ext.moves ? 'May move the bodies of other agents. ' : ''}${autoOn ? 'Auto-approve is on. ' : ''}For ${g.peer === 'self' ? 'you' : g.peer_name}${g.session ? ', this session' : ', until revoked'}.`,
          'muted',
        ),
        Row([
          ...(!ext.moves && m.putAway !== null
            ? [ownerOnly(Button(autoOn ? 'Turn off auto-approve' : 'Allow auto-approve', () => a.setAutoApprove(g, !autoOn)))]
            : []),
          ownerOnly(Button('Revoke', () => a.revoke(g), 'danger')),
        ]),
      ];
    }),
    ...(m.approvals.length === 0 ? [Text('You have not allowed any persona to use what you offer.', 'muted')] : []),
    Button('Back', () => a.open({ at: 'list' })),
  ];
}

function refreshing(a: PanelActions, at: Extract<Screen, { at: 'refresh' }>, p: PersonaV2): UiElement[] {
  const bring = (part: Partial<Bring>): void => a.open({ ...at, bring: { ...at.bring, ...part } });
  return [
    Text(`A new ${at.name} is made from the persona as it is now, in the same spot. The one there now is put away, so you can bring it back.`),
    Toggle('Bring its memory', at.bring.memory, (memory) => bring({ memory })),
    Toggle('Bring what was said', at.bring.history, (history) => bring({ history })),
    Button('Refresh', () => {
      a.start(p, { refresh: at.instance, bring: at.bring });
      a.open({ at: 'edit', id: p.id });
    }, 'primary'),
    Button('Back', () => a.open({ at: 'edit', id: p.id })),
  ];
}

function memories(m: PanelModel, a: PanelActions): UiElement[] {
  return [
    ...(m.memories ?? []).flatMap((memory) => [
      Title(memory.name),
      ...memory.notes.flatMap((note) => [
        Label(`${note.name}: ${note.about}`),
        ...wholeText(note.text).map((t) => Text(t, 'muted')),
        ownerOnly(Button(`Delete ${note.name}`, () => a.forget(memory.instance, note.name), 'danger')),
      ]),
    ]),
    ...(m.memories?.length ? [] : [Text('None of your agents has kept a note.', 'muted')]),
    Button('Back', () => a.open({ at: 'list' })),
  ];
}

export function personaPanel(m: PanelModel, a: PanelActions): UiContent {
  const notice = m.notice === '' ? [] : [Text(m.notice, 'warn')];
  const at = m.screen;
  if (at.at === 'approvals') return Window('What I allowed', [...notice, ...approvals(m, a)]);
  if (at.at === 'memory') return Window('What they remember', [...notice, ...memories(m, a)]);
  if (at.at === 'refresh') {
    const of = m.personas.find((p) => p.id === at.id);
    if (of) return Window(`Refresh ${at.name}`, [...notice, ...refreshing(a, at, of)]);
  }
  const persona = at.at === 'edit' ? m.personas.find((p) => p.id === at.id) : undefined;
  if (!persona) return Window('Personas', [...notice, ...list(m, a)]);
  // One that acts without asking is its owner's alone to change or start: the friend's words would run unasked.
  const unasked = persona.auto_approve === true || m.approvals.some((g) => g.persona_id === persona.id && (g as Grant & AutoApproveGrant).auto_approve === true);
  return { ...Window(`Persona: ${persona.name}`, [...notice, ...edit(m, a, persona)]), ...(unasked ? { guestReadOnly: true } : {}) };
}

/** Long text in pieces that each show whole: a `Text` is cut off after 40 lines. */
export function wholeText(text: string): string[] {
  const out: string[] = [];
  let piece: string[] = [];
  let lines = 0;
  for (const paragraph of text.split('\n')) {
    for (let at = 0; at === 0 || at < paragraph.length; at += 600) {
      const part = paragraph.slice(at, at + 600);
      const needs = Math.ceil(part.length / 30) + 1;
      if (lines + needs > 36 && piece.length > 0) {
        out.push(piece.join('\n'));
        piece = [];
        lines = 0;
      }
      piece.push(part);
      lines += needs;
    }
  }
  if (piece.length > 0) out.push(piece.join('\n'));
  return out;
}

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
