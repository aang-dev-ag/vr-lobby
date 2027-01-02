/** What the persona windows are made from and what pressing in them asks for, with the parts they share. */
import type { PermissionChoice } from '../../agentUi/permissionModes.ts';
import { Button, Field, Item, Label, type BarButton, type UiElement } from '../../ui/elements.ts';
import type { Grant, RunningPersona } from '../../agents/linkFrames.ts';
import type { GuestChat, GuestInstance, Offers, Persona } from '../messages.ts';
import type { ActivityLine, Inspection, WireLine } from '../agentSetup.ts';
import type { Bring, InstanceMemory, PutAway, StartWish } from '../instances.ts';

/** Four consolidated tabs of a persona in Personas Studio. */
export type Tab = 'identity' | 'brain' | 'permissions' | 'instances';
export const TAB_LABELS: Readonly<Record<Tab, string>> = {
  identity: 'Identity',
  brain: 'Brain & Tools',
  permissions: 'Permissions',
  instances: 'Instances',
};

/** Which lines of the activity log are shown, and which part of what a persona is given. */
export const ACTIVITY_PAGE = 40;
export type ActivityShow = 'all' | 'talk' | 'did' | 'wire';
export type InspectTab = 'told' | 'tools' | 'settings';

export type Screen =
  | { at: 'list' }
  /** What a new persona starts from. */
  | { at: 'new' }
  /** `removing`: the instance whose deletion waits for the second press. */
  | { at: 'edit'; id: string; tab?: Tab; deleting?: boolean; removing?: string }
  /** One instance, by the key of its conversation, and what an update of it would bring along. */
  | { at: 'instance'; id: string; convo: string; bring: Bring; removing?: boolean }
  /** One instance of this player's on the other player's computer. */
  | { at: 'theirs'; id: string; convo: string; removing?: boolean }
  | { at: 'cleanup'; keepTemplates: boolean; confirm?: CleanUp }
  /** `limit`: how many lines are shown, the newest first. */
  | { at: 'activity'; show: ActivityShow; limit: number }
  /** What a persona, or with `convo` one instance of it, is given. `open`: the part that shows whole. */
  | { at: 'inspect'; id: string; tab: InspectTab; convo?: string; open?: number };

/** What can be done to everything at once. */
export type CleanUp = 'scratch' | 'room' | 'personas' | 'approvals';
export type FieldId = 'name' | 'character' | 'instructions' | 'say' | 'told_all' | 'told_program' | 'var_name' | 'var_value' | 'instance_name';

export interface RefreshDialogState {
  id: string;
  convo: string;
  name: string;
  outdated: boolean;
  memoryCount: number;
  bring: Bring;
}

export interface PanelModel {
  screen: Screen;
  /** This player's person key id; null until the key is there. */
  me: string | null;
  friend: { key: string; name: string } | null;
  /** The bridge is connected and knows personas. */
  bridge: boolean;
  mine: Offers | null;
  theirs: Offers | null;
  /** The default persona every player has; null where there is none. */
  assistant: Persona | null;
  /** The permission mode the owner allowed the Assistant, as it is now; null: it asks. */
  assistantMode: string | null;
  /** The permission modes of this player's agents, by offer. */
  modes: Readonly<Record<string, PermissionChoice[]>>;
  personas: readonly Persona[];
  /** The personas the own bridge runs, each with a body in the room; several where it knows of instances. */
  running: readonly RunningPersona[];
  /** The instances that can be brought back; null where the bridge runs each persona once. */
  putAway: readonly PutAway[] | null;
  /** The notes the instances keep; null where the bridge has no such thing. */
  memories: readonly InstanceMemory[] | null;
  approvals: readonly Grant[];
  friendRunning: readonly (RunningPersona & { bodies?: readonly string[] })[];
  /** This player's instances on the other player's computer; null where their page cannot act on them. */
  yours: readonly GuestInstance[] | null;
  /** The conversation of one of them, as last told. */
  theirChat: GuestChat | null;
  /** What the other player's bridge lets this player use. */
  granted: ReadonlyArray<{ id: string; rev: number }>;
  field: { id: FieldId; value: string; selection: readonly [number, number] } | null;
  say: string;
  /** What was said to and by each persona, the other player's included. */
  lines: ReadonlyArray<{ id: string; text: string }>;
  notice: string;
  /** Inline modal for refreshing any instance without navigating away. */
  refreshDialog: RefreshDialogState | null;
  /** For the screen `inspect`; null where the page's own persona host is not there. */
  inspection: Inspection | null;
  /** For the screen `activity`, the newest first; `activityMore`: there are older ones. */
  activity: readonly ActivityLine[];
  activityMore: boolean;
  wire: readonly WireLine[];
  /** The variable being written on the screen `inspect`. */
  draft: { name: string; value: string };
}

export interface PanelActions {
  open(screen: Screen): void;
  create(): void;
  createGuppi(): void;
  updateFromGuppi(id: string): void;
  edit(persona: Persona): void;
  /** Gives a persona a ready-made trait, or takes it away. */
  trait(id: string, preset: string, on: boolean): void;
  remove(id: string): void;
  field(id: FieldId, value: string, selection?: readonly [number, number]): void;
  clearField(id: FieldId): void;
  doneField(): void;
  start(persona: Persona, wish?: StartWish): void;
  /** Puts away one instance by the key of its conversation, or all of the persona's. */
  stop(id: string, instance?: string): void;
  /** Inline Refresh modal controls. */
  openRefresh(id: string, convo: string): void;
  closeRefresh(): void;
  setRefreshBring(patch: Partial<Bring>): void;
  confirmRefresh(): void;
  refreshAllOutdated(): void;
  /** Live instance controls (delegated to `AgentWindows` when present). */
  openChat(convo: string): void;
  callHere(convo: string): void;
  togglePause(convo: string): void;
  togglePanel(convo: string): void;
  /** Lets the other player talk to it, or use what of ours it uses. */
  allowFriend(persona: Persona): void;
  /** Asks the other player for what of theirs it uses. */
  askFriend(persona: Persona): void;
  /** `instance`: the one of this player's on the other's computer that hears it. */
  send(persona: Persona, instance?: string): void;
  /** Adds one of this player's on the other player's computer, or does something with one of them. */
  theirs(op: 'add' | 'back' | 'away' | 'delete', of: Persona | string): void;
  revoke(grant: Grant): void;
  /** Chooses a permission mode of the agent `offer` on an existing grant (Minimal Bridge); null: it asks again. */
  setPermissions(grant: Grant, mode: string | null, offer: string): void;
  /** Deletes an instance for good, with everything it gathered. */
  deleteInstance(instance: string): void;
  /** Deletes a note of an instance. */
  forget(instance: string, note: string): void;
  /** Starts the default assistant. */
  callAssistant(): void;
  /** Opens the Voice recorder window to record a custom voice template. */
  recordVoice?: () => void;
  /** Does one of the things that concern everything; `keepTemplates` spares the personas made from a template. */
  cleanUp(what: CleanUp, keepTemplates: boolean): void;
  /** Puts a variable into the two fields, to be changed. */
  draft(name: string, value: string): void;
  /** Saves the variable in the fields for the program of the persona `id`, or takes one away. */
  saveVariable(id: string): void;
  removeVariable(id: string, name: string): void;
}

interface Owned<T> {
  owner: string;
  whose: string;
  offer: T;
}

/** The offers of both players, each with whose it is. */
export function offered<K extends 'agents' | 'voices' | 'mcp'>(m: PanelModel, kind: K): Array<Owned<Offers[K][number]>> {
  const of = (offers: Offers | null, owner: string | null, whose: string): Array<Owned<Offers[K][number]>> =>
    owner === null ? [] : (offers?.[kind] ?? []).map((offer) => ({ owner, whose, offer }));
  return [...of(m.mine, m.me, 'yours'), ...of(m.theirs, m.friend?.key ?? null, `${m.friend?.name ?? 'friend'}'s`)];
}

export const recipeOf = (m: PanelModel, id: string): Persona | undefined =>
  m.assistant?.id === id ? m.assistant : m.personas.find((p) => p.id === id);

export function studioNav(active: 'list' | 'activity' | 'cleanup', a: PanelActions): BarButton[] {
  return [
    { id: 'nav:list', label: 'Personas', on: active === 'list', press: () => a.open({ at: 'list' }) },
    { id: 'nav:activity', label: 'Activity log', on: active === 'activity', press: () => a.open({ at: 'activity', show: 'all', limit: ACTIVITY_PAGE }) },
    { id: 'nav:cleanup', label: 'Clean up', on: active === 'cleanup', press: () => a.open({ at: 'cleanup', keepTemplates: true }) },
  ];
}

export const chosen = (on: boolean, label: string, detail: string, press: () => void): UiElement => Item(on ? `✓ ${label}` : label, detail, press);

export function field(m: PanelModel, a: PanelActions, id: FieldId, label: string, value: string): UiElement {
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

/** Things side by side; the first takes what the others leave. */
export function side(first: UiElement, ...rest: Array<[UiElement, number]>): UiElement {
  return {
    type: 'Flex', direction: 'row', gap: 14, padding: 0, justify: 'start', align: 'stretch',
    children: [{ ...first, sizing: { grow: 1 } }, ...rest.map(([el, width]) => ({ ...el, sizing: { width } }))],
  };
}

/** Cards arranged in a responsive wrapping grid inside the 1600px reflowing Studio window. */
export const STUDIO_CARD_W = 680;
export function cardsGrid(cards: readonly UiElement[]): UiElement {
  return {
    type: 'Flex',
    direction: 'row',
    gap: 18,
    padding: 0,
    justify: 'start',
    align: 'stretch',
    wrap: true,
    children: cards.map((card): UiElement => ({ ...card, sizing: { width: STUDIO_CARD_W, grow: 1 } })),
  };
}

/** The second press before an instance is deleted, and the way out of it. */
export function deleteConfirm(name: string, yes: () => void, no: () => void): UiElement[] {
  return [
    Label(`Delete ${name} for good? Its memory, what was said, its panel and wake-ups go too.`, 'warn'),
    side(Button(`Yes, delete ${name}`, yes, 'danger'), [Button('Keep it', no), 260]),
  ];
}

/** Short choices side by side, `per` to a row. */
export function grid(per: number, items: readonly UiElement[]): UiElement[] {
  const rows: UiElement[] = [];
  for (let i = 0; i < items.length; i += per) {
    rows.push({
      type: 'Flex', direction: 'row', gap: 14, padding: 0, justify: 'start', align: 'stretch',
      children: items.slice(i, i + per).map((el) => ({ ...el, sizing: { grow: 1, width: Math.floor(640 / per) } })),
    });
  }
  return rows;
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
