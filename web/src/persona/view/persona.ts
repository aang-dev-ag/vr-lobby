/** One persona in six tabs. Changes to it apply to the instances made from then on. */
import { Button, Item, Card, Label, Text, Toggle, Window, ownerOnly, type BarButton, type UiContent, type UiElement } from '../../ui/elements.ts';
import { CHARACTER_PRESETS, readInstructions } from '../character.ts';
import { PERSONA_COLORS } from '../colors.ts';
import { isGuppiPersona } from '../guppiTemplate.ts';
import type { ModeGrant, MoveGrant } from '../instances.ts';
import type { Persona } from '../messages.ts';
import { chosen, deleteConfirm, field, grid, offered, side, TAB_LABELS, type PanelActions, type PanelModel, type Tab } from './model.ts';
import { permissionPicker } from './permissions.ts';

/** One choice of a few short words, the chosen one lit. */
const pick = (on: boolean, label: string, press: () => void): UiElement => Button(label, press, on ? 'primary' : 'normal');

function character(m: PanelModel, a: PanelActions, p: Persona): UiElement[] {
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
  if (m.putAway !== null) {
    const { color: _, ...plain } = p;
    out.push(Card('Colour', grid(3, [
      pick(p.color === undefined, 'Default', () => a.edit(plain)),
      ...PERSONA_COLORS.map((swatch) => pick(p.color === swatch.hex, swatch.label, () => a.edit({ ...plain, color: swatch.hex }))),
    ])));
  }
  return out;
}

function voice(m: PanelModel, a: PanelActions, p: Persona): UiElement[] {
  const voices = offered(m, 'voices');
  const { voice: _, ...silent } = p;
  return [
    ...(voices.length === 0 ? [Text('There is no other voice yet: your bridge offers none. Setup, under All settings, shows how to add one.', 'muted')] : []),
    Card('Its voice, and where it is made', [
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
      ...(m.bridge && a.recordVoice ? [Button('Record a voice template…', () => a.recordVoice?.())] : []),
    ]),
  ];
}

function brain(m: PanelModel, a: PanelActions, p: Persona): UiElement[] {
  const agents = offered(m, 'agents');
  const agent = agents.find((o) => o.owner === p.agent.owner && o.offer.id === p.agent.offer);
  const out: UiElement[] = [
    Card('What it runs on, and whose computer', [
      ...agents.map((o) => chosen(o === agent, o.offer.name, o.whose, () => a.edit({ ...p, agent: { owner: o.owner, offer: o.offer.id } }))),
      ...(agents.length === 0 ? [Text('Nothing to run it on yet: turn AI personas on under All settings, Personas.', 'muted')] : []),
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
  return out;
}

function tools(m: PanelModel, a: PanelActions, p: Persona): UiElement[] {
  const out: UiElement[] = [];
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
  out.push(Label('Room and offered tools are limited to what is picked here. Its own shell and file tools are held back only as far as it asks permission.', 'warn'));
  return out;
}

/** What its owner allowed it, with the permission mode for each person, and what the other player may do with it. */
/** `chosen`: how much it does for its owner is chosen above this already. */
export function allowed(m: PanelModel, a: PanelActions, p: Persona, chosen = false): UiElement[] {
  const out: UiElement[] = [];
  const mineRuns = p.agent.owner === m.me;
  const theirsRuns = m.friend !== null && p.agent.owner === m.friend.key;
  for (const g of m.approvals.filter((g) => g.persona_id === p.id)) {
    const { moves, mode } = g as typeof g & MoveGrant & ModeGrant;
    // Its permission mode is its owner's to choose, for each person.
    const modes = !moves && !(chosen && g.peer === 'self') ? permissionPicker(m.modes[p.agent.offer], mode ?? null, (to) => a.setPermissions(g, to.id, p.agent.offer)) : [];
    const whom = g.peer === 'self' ? 'you' : g.peer_name;
    out.push(Card(`For ${whom}`, [
      Text(`${moves ? 'May move the bodies of others. ' : 'May be run. '}${g.session ? 'For this session.' : 'Until you take it back.'}`, 'muted'),
      ...modes,
      ownerOnly(Button('Take it back', () => a.revoke(g), 'danger')),
    ]));
  }
  if (!m.approvals.some((g) => g.persona_id === p.id)) out.push(Text('You have not allowed it anything yet. It asks, in a window only you can press.', 'muted'));
  if (mineRuns) {
    // The friend talks to it as its owner does. What it may do on its owner's computer at their word is asked apart;
    // a bridge that keeps the personas itself also asks for the talking.
    if (m.friend && !m.approvals.some((g) => g.persona_id === p.id && g.peer === m.friend!.key)) {
      out.push(ownerOnly(Button(m.putAway === null ? `Let ${m.friend.name} talk to it` : `Commands and files when ${m.friend.name} talks to it…`, () => a.allowFriend(p))));
    }
    const borrows = m.friend !== null && (p.voice?.owner === m.friend.key || p.mcp.some((x) => x.owner === m.friend!.key));
    if (borrows) out.push(Button(`Ask ${m.friend!.name} for what is theirs`, () => a.askFriend(p)));
  } else if (theirsRuns && (p.voice?.owner === m.me || p.mcp.some((x) => x.owner === m.me))) {
    out.push(ownerOnly(Button('Let it use what is yours', () => a.allowFriend(p))));
  }
  return out;
}

/** Its instances: those in the room, those put away, and for the other player's, talking to it. */
export function room(m: PanelModel, a: PanelActions, p: Persona, removing?: string): UiElement[] {
  // The Assistant is its player's own, whatever its recipe calls its owner.
  const mineRuns = p.agent.owner === m.me || p === m.assistant;
  const theirsRuns = m.friend !== null && p.agent.owner === m.friend.key;
  const out: UiElement[] = [];
  if (theirsRuns) {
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
  if (!mineRuns) return [Text('Whoever’s computer it runs on is not here.', 'muted')];
  const here = m.running.filter((r) => r.id === p.id);
  const away = m.putAway?.filter((x) => x.persona.id === p.id) ?? [];
  const stay = (instance?: string): void => a.open({ at: 'edit', id: p.id, tab: 'room', ...(instance !== undefined ? { removing: instance } : {}) });
  // Where instances are known of: a press to delete one, and a second to mean it.
  const row = (first: UiElement, then: UiElement, width: number, instance: string | undefined, name: string): void => {
    if (instance === undefined || m.putAway === null) return void out.push(side(first, [then, width]));
    out.push(side(first, [then, width], [Button('Delete', () => stay(instance), 'danger'), 180]));
    if (removing !== instance) return;
    out.push(...deleteConfirm(name, () => {
      a.deleteInstance(instance);
      stay();
    }, () => stay()));
  };
  if (here.length > 0) {
    out.push(Label('In the room'));
    for (const r of here) {
      const earlier = r.rev === p.rev ? 'In the room' : 'Made before your last change';
      const convo = r.convo;
      row(
        convo === undefined
          ? Text(`${r.name} · ${earlier.toLowerCase()}`)
          : { type: 'Item', title: r.name, detail: earlier, press: () => a.open({ at: 'instance', id: p.id, convo, bring: { memory: true, history: false } }) },
        // A bridge that runs each persona once knows of no instances to name.
        Button('Put away', () => a.stop(p.id, m.putAway === null ? undefined : convo)),
        230, convo, r.name,
      );
    }
    out.push(Label('Face it, or its window, to talk to it.'));
  }
  if (away.length > 0) {
    out.push(Label('Put away'));
    for (const x of away) {
      const about = `${x.persona.rev === p.rev ? '' : 'Made before your last change · '}${x.title}`;
      row({ type: 'Item', title: x.name, detail: about }, Button('Bring back', () => a.start(x.persona, { instance: x.instance })), 260, x.instance, x.name);
    }
  }
  if (here.length === 0 && away.length === 0) out.push(Text(`No ${p.name} is in the room.`, 'muted'));
  return out;
}

const TABS = { voice, character, brain, tools, allowed } satisfies Record<Exclude<Tab, 'room'>, unknown>;

export function persona(m: PanelModel, a: PanelActions, p: Persona, tab: Tab, deleting: boolean, removing?: string): UiContent {
  const here = m.running.filter((r) => r.id === p.id).length;
  const chip = (id: Tab, label: string): BarButton => ({
    id, label, on: tab === id, ...(tab === id ? { style: 'primary' as const } : {}), press: () => a.open({ at: 'edit', id: p.id, tab: id }),
  });
  const notice = m.notice === '' ? [] : [Text(m.notice, 'warn')];
  const mineRuns = p.agent.owner === m.me;
  const add = !mineRuns || (m.putAway === null && m.running.some((r) => r.id === p.id && r.rev === p.rev))
    ? []
    : [Button(here > 0 && m.putAway !== null ? `+ Add another ${p.name} to the room` : `+ Add ${p.name} to the room`, () => a.start(p, m.putAway === null ? {} : { fresh: true }), 'primary')];
  const remove = deleting
    ? side(Button(`Yes, delete ${p.name}`, () => a.remove(p.id), 'danger'), [Button('Keep it', () => a.open({ at: 'edit', id: p.id, tab })), 260])
    : Button('Delete persona', () => a.open({ at: 'edit', id: p.id, tab, deleting: true }), 'danger');
  return {
    ...Window(`Persona: ${p.name}`, [...notice, ...(tab === 'room' ? room(m, a, p, removing) : TABS[tab](m, a, p))]),
    bar: [
      ...(mineRuns ? [{ id: 'inspect', label: 'Inspect', press: () => a.open({ at: 'inspect', id: p.id, tab: 'told' }) }] : []),
      { id: 'back', label: '‹ All', press: () => a.open({ at: 'list' }) },
    ],
    chips: (Object.keys(TAB_LABELS) as Tab[]).map((id) => chip(id, id === 'room' && here > 0 ? `${TAB_LABELS.room} · ${here}` : TAB_LABELS[id])),
    // On every tab: at the end of one, nobody found it.
    footer: [...add, remove],
  };
}
