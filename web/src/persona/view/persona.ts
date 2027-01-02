/** One persona in Personas Studio: 4 consolidated tabs, sticky outdated banner, and safe Danger Zone delete. */
import { Button, Card, Label, Text, Toggle, Window, ownerOnly, type BarButton, type UiContent, type UiElement } from '../../ui/elements.ts';
import { CHARACTER_PRESETS, readInstructions } from '../character.ts';
import { PERSONA_COLORS } from '../colors.ts';
import { isGuppiPersona } from '../guppiTemplate.ts';
import type { ModeGrant, MoveGrant } from '../instances.ts';
import type { Persona } from '../messages.ts';
import { instancesTab } from './instancesTab.ts';
import { cardsGrid, chosen, field, grid, offered, side, TAB_LABELS, type PanelActions, type PanelModel, type Tab } from './model.ts';
import { permissionPicker } from './permissions.ts';

const pick = (on: boolean, label: string, press: () => void): UiElement => Button(label, press, on ? 'primary' : 'normal');

function identityTab(m: PanelModel, a: PanelActions, p: Persona): UiElement[] {
  const said = readInstructions(p.instructions);
  const left = Card('Identity & Character', [
    ...(isGuppiPersona(p) ? [Button('Update from GUPPI template', () => a.updateFromGuppi(p.id))] : []),
    field(m, a, 'name', 'Name', p.name),
    ...grid(3, CHARACTER_PRESETS.map((c) => pick(said.presets.includes(c.id), c.label, () => a.trait(p.id, c.id, !said.presets.includes(c.id))))),
    field(m, a, 'character', 'In your own words', said.own),
    field(m, a, 'instructions', 'Instructions', said.task),
  ]);
  const voices = offered(m, 'voices');
  const { voice: _, color: _c, ...plain } = p;
  const voiceItems: UiElement[] = [
    ...(voices.length === 0 ? [Text('No extra voice offered yet. Setup under All settings shows how to add one.', 'muted')] : []),
    chosen(!p.voice, 'The usual voice', '', () => a.edit(plain)),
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
  ];
  const rightChildren: UiElement[] = [Card('Voice', voiceItems)];
  if (m.putAway !== null) {
    const swatches: UiElement[] = [
      { type: 'Tile', label: 'Default', selected: p.color === undefined, swatch: ['#dfe6ee', '#94a3b8'], press: () => a.edit(plain) },
      ...PERSONA_COLORS.map((swatch) => ({
        type: 'Tile' as const,
        label: swatch.label,
        selected: p.color === swatch.hex,
        swatch: [swatch.hex, swatch.hex],
        press: () => a.edit({ ...plain, color: swatch.hex }),
      })),
    ];
    rightChildren.push(Card('Body colour', grid(3, swatches)));
  }
  return [cardsGrid([left, { type: 'Flex', direction: 'column', gap: 18, padding: 0, justify: 'start', align: 'stretch', children: rightChildren }])];
}

function brainAndToolsTab(m: PanelModel, a: PanelActions, p: Persona): UiElement[] {
  const agents = offered(m, 'agents');
  const agent = agents.find((o) => o.owner === p.agent.owner && o.offer.id === p.agent.offer);
  const leftCards: UiElement[] = [
    Card('Agent', [
      ...agents.map((o) => chosen(o === agent, o.offer.name, o.whose, () => a.edit({ ...p, agent: { owner: o.owner, offer: o.offer.id } }))),
      ...(agents.length === 0 ? [Text('Nothing to run it on yet: turn AI personas on under All settings, Personas.', 'muted')] : []),
    ]),
  ];
  if (agent && agent.offer.models.length > 0) {
    const { model: _, ...usual } = p.agent;
    leftCards.push(Card('Model', [
      chosen(p.agent.model === undefined, 'Its usual model', '', () => a.edit({ ...p, agent: usual })),
      ...agent.offer.models.map((model) => chosen(p.agent.model === model, model, '', () => a.edit({ ...p, agent: { ...usual, model } }))),
    ]));
  }
  if (agent?.offer.efforts && agent.offer.efforts.length > 0) {
    const { effort: _, ...usual } = p.agent;
    leftCards.push(Card('Effort', grid(3, [
      pick(p.agent.effort === undefined, 'Its usual', () => a.edit({ ...p, agent: usual })),
      ...agent.offer.efforts.map((effort) => pick(p.agent.effort === effort, effort, () => a.edit({ ...p, agent: { ...usual, effort } }))),
    ])));
  }
  const rightCards: UiElement[] = [];
  const groups = (p.agent.owner === m.me ? m.mine : m.theirs)?.room_tools ?? m.mine?.room_tools ?? [];
  if (groups.length > 0) {
    rightCards.push(Card('Room tools', groups.map((g) =>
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
    rightCards.push(Card(`${o.offer.name} (${o.whose})`, [
      ...o.offer.tools.map((t) => Toggle(t.name, picked?.tools.includes(t.name) ?? false, (on) => set(t.name, on))),
      ...(o.offer.tools.length === 0 ? [Text(o.offer.error ?? 'Its tools are not listed yet.', 'muted')] : []),
    ]));
  }
  rightCards.push(Label('Room and offered tools are limited to what is picked here. Its own shell and file tools are held back only as far as it asks permission.', 'warn'));
  return [
    cardsGrid([
      { type: 'Flex', direction: 'column', gap: 18, padding: 0, justify: 'start', align: 'stretch', children: leftCards },
      { type: 'Flex', direction: 'column', gap: 18, padding: 0, justify: 'start', align: 'stretch', children: rightCards },
    ]),
  ];
}

/** What its owner allowed it, with the permission mode for each person, and what the other player may do with it. */
export function allowed(m: PanelModel, a: PanelActions, p: Persona, chosenAbove = false): UiElement[] {
  const out: UiElement[] = [];
  const mineRuns = p.agent.owner === m.me;
  const theirsRuns = m.friend !== null && p.agent.owner === m.friend.key;
  for (const g of m.approvals.filter((g) => g.persona_id === p.id)) {
    const { moves, mode } = g as typeof g & MoveGrant & ModeGrant;
    const modes = !moves && !(chosenAbove && g.peer === 'self') ? permissionPicker(m.modes[p.agent.offer], mode ?? null, (to) => a.setPermissions(g, to.id, p.agent.offer)) : [];
    const whom = g.peer === 'self' ? 'you' : g.peer_name;
    out.push(Card(`For ${whom}`, [
      Text(`${moves ? 'May move the bodies of others. ' : 'May be run. '}${g.session ? 'For this session.' : 'Until you take it back.'}`, 'muted'),
      ...modes,
      ownerOnly(Button('Take it back', () => a.revoke(g), 'danger')),
    ]));
  }
  if (!m.approvals.some((g) => g.persona_id === p.id)) out.push(Text('You have not allowed it anything yet. It asks, in a window only you can press.', 'muted'));
  if (mineRuns) {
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

function permissionsTab(m: PanelModel, a: PanelActions, p: Persona, tab: Tab): UiElement[] {
  return [
    ...allowed(m, a, p),
    Card('Danger zone', [
      Text('Deletes this persona recipe for you and your friend. Its saved instances stay until deleted separately.', 'muted'),
      Button('Delete persona', () => a.open({ at: 'edit', id: p.id, tab, deleting: true }), 'danger'),
    ]),
  ];
}

export function outdatedHeader(m: PanelModel, a: PanelActions, p: Persona): UiElement[] {
  const outdated = m.running.filter((r) => r.id === p.id && r.rev !== p.rev && r.convo !== undefined);
  if (outdated.length === 0 || m.putAway === null) return [];
  const first = outdated[0]!;
  return [
    side(
      Text(`⚠ ${p.name} was edited — ${outdated.length} running instance${outdated.length === 1 ? '' : 's'} still use earlier settings.`, 'warn'),
      [Button(`Refresh ${first.name} now…`, () => a.openRefresh(p.id, first.convo!), 'primary'), 320],
    ),
  ];
}

export function persona(m: PanelModel, a: PanelActions, p: Persona, tab: Tab, deleting: boolean, removing?: string): UiContent {
  const here = m.running.filter((r) => r.id === p.id);
  const away = m.putAway?.filter((x) => x.persona.id === p.id) ?? [];
  const outdated = here.filter((r) => r.rev !== p.rev && r.convo !== undefined);
  const totalInstances = here.length + away.length;
  const chip = (id: Tab, label: string): BarButton => ({
    id,
    label,
    on: tab === id,
    ...(tab === id ? { style: 'primary' as const } : {}),
    press: () => a.open({ at: 'edit', id: p.id, tab: id }),
  });
  const header = [...(m.notice === '' ? [] : [Text(m.notice, 'warn')]), ...outdatedHeader(m, a, p)];
  const mineRuns = p.agent.owner === m.me;
  const firstConvo = here.find((r) => r.convo !== undefined)?.convo;
  const footer: UiElement[] = [];
  if (mineRuns) {
    if (here.length === 0) {
      footer.push(Button(`Bring ${p.name} into the room`, () => a.start(p, m.putAway === null ? {} : { fresh: true }), 'primary'));
    } else {
      if (outdated.length > 0 && m.putAway !== null) {
        footer.push(Button(`Refresh running (${outdated.length})`, () => a.openRefresh(p.id, outdated[0]!.convo!), 'primary'));
      }
      if (firstConvo !== undefined) {
        footer.push(Button(`Open ${here[0]!.name}’s chat`, () => a.openChat(firstConvo), outdated.length > 0 ? 'normal' : 'primary'));
      }
      if (m.putAway !== null) {
        footer.push(Button(`+ Spawn another`, () => a.start(p, { fresh: true })));
      }
    }
  }
  const body =
    tab === 'identity'
      ? identityTab(m, a, p)
      : tab === 'brain'
        ? brainAndToolsTab(m, a, p)
        : tab === 'permissions'
          ? permissionsTab(m, a, p, tab)
          : instancesTab(m, a, p, removing);
  const deleteDialog = deleting
    ? [
        Text(`Delete ${p.name}?`, 'warn'),
        Text('Deletes this persona for you and your friend. Its copies stay until you delete those.', 'muted'),
        side(Button(`Yes, delete ${p.name}`, () => a.remove(p.id), 'danger'), [Button('Keep it', () => a.open({ at: 'edit', id: p.id, tab })), 240]),
      ]
    : undefined;
  return {
    ...Window(p.name, body),
    subtitle: [offered(m, 'agents').find((o) => o.owner === p.agent.owner && o.offer.id === p.agent.offer)?.offer.name, p.agent.model, here.length > 0 ? `${here.length} in room` : 'not in room'].filter(Boolean).join(' · '),
    bar: [
      ...(mineRuns ? [{ id: 'inspect', label: 'Inspect', press: () => a.open({ at: 'inspect', id: p.id, tab: 'told' }) }] : []),
      { id: 'back', label: '‹ All personas', press: () => a.open({ at: 'list' }) },
    ],
    chips: (Object.keys(TAB_LABELS) as Tab[]).map((id) => chip(id, id === 'instances' && totalInstances > 0 ? `${TAB_LABELS.instances} · ${totalInstances}` : TAB_LABELS[id])),
    ...(header.length > 0 ? { header } : {}),
    ...(footer.length > 0 ? { footer } : {}),
    ...(deleteDialog ? { dialog: deleteDialog, dialogTone: 'bad' as const } : {}),
  };
}
