/** One persona in four tabs. Changes to it apply to the instances made from then on. */
import { Button, Card, Label, Text, Toggle, Window, ownerOnly, type BarButton, type UiContent, type UiElement } from '../../ui/elements.ts';
import { CHARACTER_PRESETS, readInstructions } from '../character.ts';
import { PERSONA_COLORS } from '../colors.ts';
import { isGuppiPersona } from '../guppiTemplate.ts';
import { ASSISTANT_ID, type PersonaV2 } from '../instances.ts';
import { chosen, field, grid, isMine, offered, side, unasked, type PanelActions, type PanelModel, type Tab } from './model.ts';

/** One choice of a few short words, the chosen one lit. */
const pick = (on: boolean, label: string, press: () => void): UiElement => Button(label, press, on ? 'primary' : 'normal');

function who(m: PanelModel, a: PanelActions, p: PersonaV2): UiElement[] {
  const said = readInstructions(p.instructions);
  const out: UiElement[] = [
    ...(isGuppiPersona(p) ? [Button('Update from GUPPI template', () => a.updateFromGuppi(p.id))] : []),
    field(m, a, 'name', 'Name', p.name),
    Card('Character', [
      ...grid(3, CHARACTER_PRESETS.map((c) => pick(said.presets.includes(c.id), c.label, () => a.trait(p.id, c.id, !said.presets.includes(c.id))))),
      field(m, a, 'character', 'In your own words', said.own),
    ]),
    field(m, a, 'instructions', 'Instructions', said.task),
  ];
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
  if (m.putAway !== null) {
    const { color: _, ...plain } = p;
    out.push(Card('Colour', grid(3, [
      pick(p.color === undefined, 'Default', () => a.edit(plain)),
      ...PERSONA_COLORS.map((swatch) => pick(p.color === swatch.hex, swatch.label, () => a.edit({ ...plain, color: swatch.hex }))),
    ])));
  }
  return out;
}

function brain(m: PanelModel, a: PanelActions, p: PersonaV2): UiElement[] {
  const own = p.id === ASSISTANT_ID;
  // The Assistant runs on this player's own alone.
  const agents = offered(m, 'agents').filter((o) => !own || o.owner === m.me);
  const agent = agents.find((o) => (o.owner === p.agent.owner || (own && o.owner === m.me)) && o.offer.id === p.agent.offer);
  const out: UiElement[] = [
    Card('Agent and machine', [
      ...agents.map((o) => chosen(o === agent, o.offer.name, o.whose, () => a.edit({ ...p, agent: { owner: o.owner, offer: o.offer.id } }))),
      ...(agents.length === 0 ? [Text('Nobody offers an agent yet: lend one under Bridge ▸ Configure on the wrist menu.', 'muted')] : []),
    ]),
  ];
  if (agent && agent.offer.models.length > 0) {
    const { model: _, ...usual } = p.agent;
    out.push(Card('Model', [
      chosen(p.agent.model === undefined, 'Its usual model', '', () => a.edit({ ...p, agent: usual })),
      ...agent.offer.models.map((model) => chosen(p.agent.model === model, model, '', () => a.edit({ ...p, agent: { ...usual, model } }))),
    ]));
  }
  if (agent?.offer.efforts && agent.offer.efforts.length > 0) {
    const { effort: _, ...usual } = p.agent;
    out.push(Card('Effort', grid(3, [
      pick(p.agent.effort === undefined, 'Its usual', () => a.edit({ ...p, agent: usual })),
      ...agent.offer.efforts.map((effort) => pick(p.agent.effort === effort, effort, () => a.edit({ ...p, agent: { ...usual, effort } }))),
    ])));
  }
  // What it is there to do and what it has is the page's own: only what it runs on is chosen.
  if (own) return out;
  const groups = (p.agent.owner === m.me ? m.mine : m.theirs)?.room_tools ?? m.mine?.room_tools ?? [];
  if (groups.length > 0) {
    out.push(Card('Room tools', groups.map((g) =>
      Toggle(g.label, p.room_tools.includes(g.id), (on) =>
        a.edit({ ...p, room_tools: on ? [...p.room_tools, g.id] : p.room_tools.filter((id) => id !== g.id) })),
    )));
  }
  for (const o of offered(m, 'mcp')) {
    const picked = p.mcp.find((x) => x.owner === o.owner && x.offer === o.offer.id);
    const set = (tool: string, on: boolean): void => {
      const tools = on ? [...(picked?.tools ?? []), tool] : (picked?.tools ?? []).filter((t) => t !== tool);
      const others = p.mcp.filter((x) => x !== picked);
      a.edit({ ...p, mcp: tools.length > 0 ? [...others, { owner: o.owner, offer: o.offer.id, tools }] : others });
    };
    out.push(Card(`${o.offer.name} (${o.whose})`, [
      ...o.offer.tools.map((t) => Toggle(t.name, picked?.tools.includes(t.name) ?? false, (on) => set(t.name, on))),
      ...(o.offer.tools.length === 0 ? [Text(o.offer.error ?? 'Its tools are not listed yet.', 'muted')] : []),
    ]));
  }
  out.push(Label('Room and offered tools are limited to what is picked here. The agent’s own shell and file tools are held back only as far as it asks permission.', 'warn'));
  return out;
}

/** The Assistant needs no approval and is nobody else's: there is one thing to allow it. */
function allowedAssistant(m: PanelModel, a: PanelActions): UiElement[] {
  return [
    Text('It asks before it runs commands or changes files.', 'muted'),
    ownerOnly(Toggle('Commands and files without asking', m.assistantUnasked, (on) => a.setAssistantUnasked(on))),
    ...m.approvals.filter((g) => g.persona_id === ASSISTANT_ID && (g as typeof g & { moves?: true }).moves).map((g) =>
      Card('It may move the bodies of others', [ownerOnly(Button('Take it back', () => a.revoke(g), 'danger'))])),
  ];
}

/** What it may do without asking, and what the other player may do with it. */
function allowed(m: PanelModel, a: PanelActions, p: PersonaV2): UiElement[] {
  if (p.id === ASSISTANT_ID) return allowedAssistant(m, a);
  const out: UiElement[] = [];
  const mineRuns = p.agent.owner === m.me;
  const theirsRuns = m.friend !== null && p.agent.owner === m.friend.key;
  if (m.putAway === null) {
    const { auto_approve: auto, ...asking } = p;
    out.push(ownerOnly(Toggle('Auto-approve', auto === true, (on) => a.edit(on ? { ...asking, auto_approve: true } : asking))));
    if (auto) out.push(Label('It does what it asks to without asking, once its owner has allowed it so: commands and file changes on their computer too.', 'warn'));
  }
  for (const g of m.approvals.filter((g) => g.persona_id === p.id)) {
    const { moves, auto_approve: auto } = g as typeof g & { moves?: true; auto_approve?: true };
    const whom = g.peer === 'self' ? 'you' : g.peer_name;
    out.push(Card(`For ${whom}`, [
      Text(`${moves ? 'May move other bodies in the room. ' : `May be run${auto ? ', and runs commands and changes files without asking' : ''}. `}${g.session ? 'For this session.' : 'Until you take it back.'}`, 'muted'),
      ...(!moves && m.putAway !== null ? [ownerOnly(Toggle('Commands and files without asking', auto === true, (on) => a.setAutoApprove(g, on)))] : []),
      ownerOnly(Button('Take it back', () => a.revoke(g), 'danger')),
    ]));
  }
  if (!m.approvals.some((g) => g.persona_id === p.id)) out.push(Text('You have not allowed it anything yet. It asks, in a window only you can press.', 'muted'));
  if (mineRuns) {
    if (m.friend) out.push(ownerOnly(Button(`Let ${m.friend.name} talk to it`, () => a.allowFriend(p))));
    const borrows = m.friend !== null && (p.voice?.owner === m.friend.key || p.mcp.some((x) => x.owner === m.friend!.key));
    if (borrows) out.push(ownerOnly(Button(`Ask ${m.friend!.name} for what is theirs`, () => a.askFriend(p))));
  } else if (theirsRuns && (p.voice?.owner === m.me || p.mcp.some((x) => x.owner === m.me))) {
    out.push(ownerOnly(Button('Let it use what is yours', () => a.allowFriend(p))));
  }
  return out;
}

/** Its instances: those in the room, those put away, and for the other player's, talking to it. */
function room(m: PanelModel, a: PanelActions, p: PersonaV2): UiElement[] {
  const mineRuns = isMine(m, p.agent.owner);
  const theirsRuns = m.friend !== null && p.agent.owner === m.friend.key;
  const out: UiElement[] = [];
  if (theirsRuns) {
    const granted = m.granted.some((g) => g.id === p.id && g.rev === p.rev);
    if (granted && m.friendRunning.some((r) => r.id === p.id)) {
      out.push(field(m, a, 'say', `Say to ${p.name}`, m.say), Button('Send', () => a.send(p), 'primary'));
    } else {
      out.push(Button(granted ? `${m.friend!.name} has not started it` : `Ask ${m.friend!.name} to talk to it`, () => a.askFriend(p), 'primary'));
    }
    for (const l of m.lines) if (l.id === p.id) out.push(Text(l.text));
    return out;
  }
  if (!mineRuns) return [Text('Whoever offers its agent is not here.', 'muted')];
  const here = m.running.filter((r) => r.id === p.id);
  const away = m.putAway?.filter((x) => x.persona.id === p.id) ?? [];
  if (here.length > 0) {
    out.push(Label('In the room'));
    for (const r of here) {
      const earlier = r.rev === p.rev ? 'In the room' : 'Made before your last change';
      const convo = r.convo;
      out.push(side(
        convo === undefined
          ? Text(`${r.name} · ${earlier.toLowerCase()}`)
          : { type: 'Item', title: r.name, detail: earlier, press: () => a.open({ at: 'instance', id: p.id, convo, bring: { memory: true, history: false } }) },
        // A bridge that runs each persona once knows of no instances to name.
        [Button('Put away', () => a.stop(p.id, m.putAway === null ? undefined : convo)), 290],
      ));
    }
    out.push(Label('Face it, or its window, to talk to it.'));
  }
  if (away.length > 0) {
    out.push(Label('Put away'));
    for (const x of away) {
      const about = `${x.persona.rev === p.rev ? '' : 'Made before your last change · '}${x.title}`;
      out.push(side({ type: 'Item', title: x.name, detail: about }, [Button('Bring back', () => a.start(x.persona, { instance: x.instance })), 360]));
    }
  }
  if (here.length === 0 && away.length === 0) out.push(Text(`No ${p.name} is in the room.`, 'muted'));
  return out;
}

const TABS = { who, brain, allowed, room } satisfies Record<Tab, unknown>;

export function persona(m: PanelModel, a: PanelActions, p: PersonaV2, tab: Tab, deleting: boolean): UiContent {
  const here = m.running.filter((r) => r.id === p.id).length;
  const chip = (id: Tab, label: string): BarButton => ({
    id, label, on: tab === id, ...(tab === id ? { style: 'primary' as const } : {}), press: () => a.open({ at: 'edit', id: p.id, tab: id }),
  });
  const notice = m.notice === '' ? [] : [Text(m.notice, 'warn')];
  const mineRuns = isMine(m, p.agent.owner);
  const own = p.id === ASSISTANT_ID;
  const add = !mineRuns || (m.putAway === null && m.running.some((r) => r.id === p.id && r.rev === p.rev))
    ? []
    : [Button(here > 0 && m.putAway !== null ? `+ Add another ${p.name} to the room` : `+ Add ${p.name} to the room`, () => a.start(p, m.putAway === null ? {} : { fresh: true }), 'primary')];
  const remove = deleting
    ? side(ownerOnly(Button(`Yes, delete ${p.name}`, () => a.remove(p.id), 'danger')), [Button('Keep it', () => a.open({ at: 'edit', id: p.id, tab })), 260])
    : ownerOnly(Button('Delete persona', () => a.open({ at: 'edit', id: p.id, tab, deleting: true }), 'danger'));
  return {
    ...Window(`Persona: ${p.name}`, [...notice, ...TABS[tab](m, a, p), ...(tab === 'who' ? [remove] : [])]),
    bar: [{ id: 'back', label: '‹ All', press: () => a.open({ at: 'list' }) }],
    chips: [...(own ? [] : [chip('who', 'Who it is')]), chip('brain', 'Runs on'), chip('allowed', 'Allowed'), chip('room', here > 0 ? `In the room · ${here}` : 'In the room')],
    ...(add.length > 0 ? { footer: add } : {}),
    ...(unasked(m, p) ? { guestReadOnly: true } : {}),
  };
}
