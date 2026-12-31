import { ownerOnly, type BarButton, type UiContent, type UiElement } from '../ui/elements.ts';
import { fitText, type Measure } from '../ui/text.ts';
import { SPACE, TYPE, type Tone } from '../ui/theme.ts';
import { autoApproveAsk, canAutoApprove, canRestart, canResume } from './hostedView.ts';
import {
  PANEL_WIDTH,
  formatValue,
  type AgentStatus,
  type Change,
  type Format,
  type HostedAgent,
  type PanelDoc,
  type PanelNode,
  type PanelState,
  type ProvidersState,
  type Scalar,
  type Tone as PanelTone,
} from './types.ts';

/**
 * What the agent panel's window shows: a pure function of the document, the state and the host's own
 * state, with the width of text supplied from outside. It is built from the elements of `ui/`, which lay
 * it out and draw it as they do every window.
 *
 * The frame belongs to the host: the bar, the row of chips, the line under them, the Keep/Undo and error
 * footer, and the question over it all. The agent's widgets are the content only, which is clipped and
 * scrolls, so they can neither cover nor imitate any of that; nothing the agent wrote is more than the
 * text, numbers and tones of those widgets.
 */

/** The window's canvas across. The agent's lengths are of a panel `PANEL_WIDTH` across and are scaled to it. */
export const PANEL_PX = 1216;
export const SCALE = PANEL_PX / PANEL_WIDTH;
/** At most this much of the content shows; the rest scrolls. */
export const VIEW_PX = Math.round(1100 * SCALE);
/** So many choices stand on one page of a picker, and so many conversations on the panel; the page's list has them all. */
export const PICKER_ROWS = 6;
export const MAX_SESSION_ROWS = 6;

const INNER_PX = PANEL_PX - 2 * SPACE.pad;
const DIALOG_PX = INNER_PX - 2 * SPACE.cardPad;
/** Room for all of an ordinary question (8 lines of 200 characters); only wide letters can need more. */
const DETAIL_LINES = 32;
const TITLE_LINES = 5;
/** A conversation's title on its chip is cut to this. */
const CHOOSER_PX = 500;

/** `mode`: the agent's permission modes, which only its owner chooses among. */
export type PickerKind = 'provider' | 'model' | 'effort' | 'mode';
/** What a press on a row of the list of conversations does: opens it, puts it away, or brings one back. */
export type SessionsMode = 'pick' | 'archive' | 'restore';

/** Something of the host's own that was pressed. */
export type HostTarget =
  | 'stop'
  | 'resume'
  | 'restart'
  | 'keep'
  | 'undo'
  | 'close'
  | 'auto-approve'
  | `confirm:${'on' | 'on-waiting' | 'cancel'}`
  | 'cancel-permission'
  | `permission:${string}`
  | 'sessions'
  | 'sessions:close'
  | 'session:new'
  | `session:${string}`
  | `sessions:${SessionsMode}`
  | `archive:${string}`
  | `restore:${string}`
  | `pick:${PickerKind}`
  | 'picker:prev'
  | 'picker:next'
  | 'picker:close'
  | `select:${PickerKind}:${string}`;

/** What the player does on the panel. */
export interface PanelActs {
  host(target: HostTarget): void;
  press(widget: string, node: string): void;
  toggle(widget: string, node: string, bind: string, value: boolean): void;
  /** A slider is held at `value`. */
  slide(widget: string, node: string, bind: string, value: number): void;
  /** It was let go (true), or what was held is gone (false). */
  slid(kept: boolean): void;
}

export interface Session {
  id: string;
  title: string;
  mark?: string;
}

export interface Sessions {
  items: readonly Session[];
  current: string | null;
  archived?: readonly Session[];
  canArchive?: boolean;
}

export interface ContentInput {
  panel: PanelDoc | null;
  /** The document's revision, and how often what was held had to be let go: both make a control another one. */
  revision: number;
  epoch?: number;
  state: PanelState;
  agent: HostedAgent | null;
  change: Change | null;
  /** What is wrong with the agent's files, from the `ui` frame. */
  errors: readonly string[];
  /** One line over the content: what the agent is doing or saying. `tail` keeps the end when it is too long. */
  status?: { text: string; dim: boolean; tail: boolean };
  /** The player pressed Restart and the bridge has not answered yet. */
  restarting?: boolean;
  /** Configured ACP providers for the chips and the picker. */
  providers?: ProvidersState;
  /** The open selector (never over a permission or auto-approve question). */
  picker?: { kind: PickerKind; page: number } | null;
  /** Leaves the close button out, where the surroundings have one of their own. */
  noClose?: boolean;
  /**
   * The agent's conversations to choose from, newest first; absent when it has none to offer. A chip then
   * names the open one and opens the list. Titles are the agent's words.
   */
  sessions?: Sessions & { open: boolean; mode?: SessionsMode };
}

/** A key such as `constructor` that is not set must not be found on `Object.prototype`. */
const valueOf = (state: PanelState, key: string): Scalar | undefined => (Object.hasOwn(state, key) ? state[key] : undefined);
const truthy = (v: unknown): boolean => v !== undefined && v !== false && v !== 0 && v !== '';

const TONE: Record<PanelTone, Tone> = { ink: 'plain', muted: 'muted', live: 'good', warn: 'warn', danger: 'bad' };
const ALIGN = { start: 'left', center: 'center', end: 'right' } as const;

const column = (children: readonly UiElement[], gap: number = SPACE.gap, padding = 0): UiElement => ({ type: 'Flex', direction: 'column', children, gap, padding, justify: 'start', align: 'stretch' });
const line = (children: readonly UiElement[], justify: 'start' | 'between' = 'start'): UiElement => ({ type: 'Flex', direction: 'row', children, gap: SPACE.gap, padding: 0, justify, align: 'center' });
type Words = Extract<UiElement, { type: 'Title' | 'Text' | 'Label' | 'Badge' }>;
const words = (type: 'Title' | 'Text' | 'Label' | 'Badge', text: string, tone: Tone, extra: Partial<Omit<Words, 'type' | 'text' | 'tone'>> = {}): UiElement => ({ ...extra, type, text, tone }) as UiElement;

interface Build {
  state: PanelState;
  acts: PanelActs;
  widget: string;
  /** Names the controls of this document. */
  revision: number;
  epoch: number;
}

/** A node of the agent's document as an element. */
function element(b: Build, n: PanelNode): UiElement {
  const sizing = {
    ...(n.grow === undefined ? {} : { grow: n.grow }),
    ...(n.width === undefined ? {} : { width: n.width * SCALE }),
    ...(n.height === undefined ? {} : { height: n.height * SCALE }),
  };
  return { ...shape(b, n), ...(Object.keys(sizing).length > 0 ? { sizing } : {}) };
}

function shown(state: PanelState, n: { text?: string; bind?: string; format: Format }): string {
  return n.text !== undefined ? n.text : formatValue(n.bind === undefined ? undefined : valueOf(state, n.bind), n.format);
}

function shape(b: Build, n: PanelNode): UiElement {
  const { state, acts, widget } = b;
  switch (n.type) {
    case 'column':
    case 'row':
      return { type: 'Flex', direction: n.type, children: n.children.map((kid) => element(b, kid)), gap: n.gap * SCALE, padding: n.padding * SCALE, justify: n.justify, align: n.align };
    case 'spacer':
      return { type: 'Spacer', ...(n.size === undefined ? {} : { size: n.size * SCALE }) };
    case 'divider':
      return { type: 'Divider' };
    case 'label':
      return words('Label', n.text.toUpperCase(), 'muted', { lines: 1, cut: 'end' });
    case 'text': {
      const label = n.style === 'label';
      const text = label ? shown(state, n).toUpperCase() : shown(state, n);
      const tone = label && n.tone === 'ink' ? 'muted' : TONE[n.tone];
      const font = n.style === 'display' ? 'display' : n.style;
      return words('Text', text, tone, { font, lines: n.lines, align: ALIGN[n.align] });
    }
    case 'value':
      return { type: 'Value', value: shown(state, n), caption: '', tone: TONE[n.tone], font: n.style === 'display' ? 'display' : 'figure', align: ALIGN[n.align] };
    case 'status': {
      const on = truthy(valueOf(state, n.bind));
      const word = on ? n.on_text : n.off_text;
      // Without a word for one of its two sides it says nothing on that side; without any it is a lamp.
      if (word === '' && (n.on_text !== '' || n.off_text !== '')) return { type: 'Spacer', size: TYPE.body.line };
      return { type: 'Status', activity: 'dot', detail: '', word, tone: TONE[on ? n.on : n.off] };
    }
    case 'badge':
      return words('Badge', shown(state, n), TONE[n.tone]);
    case 'progress': {
      const value = valueOf(state, n.bind);
      const max = typeof n.max === 'number' ? n.max : valueOf(state, n.max.bind);
      const frac = typeof value === 'number' && typeof max === 'number' && max > 0 ? Math.min(1, Math.max(0, value / max)) : 0;
      return { type: 'Progress', value: frac, caption: '', tone: n.tone === 'ink' ? 'accent' : TONE[n.tone] };
    }
    case 'button': {
      const style = n.tone === 'default' ? 'normal' : n.tone;
      return { type: 'Button', label: n.label, style, key: `node:${b.revision}:${widget}/${n.id}`, press: () => acts.press(widget, n.id) };
    }
    case 'toggle':
      return { type: 'Toggle', label: n.label, on: truthy(valueOf(state, n.bind)), key: `node:${b.revision}:${widget}/${n.id}`, set: (on) => acts.toggle(widget, n.id, n.bind, on) };
    case 'slider': {
      const raw = valueOf(state, n.bind);
      const value = typeof raw === 'number' ? Math.min(n.max, Math.max(n.min, raw)) : n.min;
      return {
        type: 'Slider',
        label: n.label,
        value,
        min: n.min,
        max: n.max,
        step: n.step,
        shown: formatValue(value, n.format),
        // Not of the revision: a slider that is held goes on with a new document that has it where it was.
        key: `slider:${b.epoch}:${widget}/${n.id}:${n.bind}`,
        set: (to) => acts.slide(widget, n.id, n.bind, to),
        done: (kept) => acts.slid(kept),
      };
    }
  }
}

/** The agent's widgets: rows of cards of equal width. */
function widgets(input: ContentInput, panel: PanelDoc, acts: PanelActs): UiElement {
  const gap = panel.layout.gap * SCALE;
  // The window has a margin of its own, which is part of the panel's.
  const padding = Math.max(0, panel.layout.padding * SCALE - SPACE.pad);
  const rows: UiElement[] = [];
  for (const ids of panel.layout.rows) {
    const width = (INNER_PX - 2 * padding - gap * (ids.length - 1)) / ids.length;
    const cards: UiElement[] = [];
    for (const id of ids) {
      const widget = panel.widgets.find((w) => w.id === id);
      if (!widget) continue;
      const root = element({ state: input.state, acts, widget: widget.id, revision: input.revision, epoch: input.epoch ?? 0 }, widget.root);
      cards.push({ type: 'Card', title: widget.title ?? '', children: [column([root], 0)], sizing: { width } });
    }
    if (cards.length > 0) rows.push({ type: 'Flex', direction: 'row', children: cards, gap, padding: 0, justify: 'start', align: 'stretch' });
  }
  return column(rows, gap, padding);
}

const PLACEHOLDER: UiElement = column(
  [
    words('Title', 'Ask your agent to build a panel', 'plain', { align: 'center' }),
    words('Text', 'Timers, counters, buttons: say what you want here.', 'muted', { font: 'small', align: 'center' }),
  ],
  SPACE.gap,
  SPACE.pad,
);

const STATUS_WORDS: Record<AgentStatus, { text: string; tone: Tone }> = {
  starting: { text: 'starting…', tone: 'muted' },
  idle: { text: 'ready', tone: 'good' },
  working: { text: 'working…', tone: 'accent' },
  'waiting-permission': { text: 'needs your OK', tone: 'warn' },
  error: { text: 'error', tone: 'bad' },
  stopped: { text: 'stopped', tone: 'muted' },
};

/** A question over the panel, with the colour of the line round it. */
interface Dialog {
  tone: Tone;
  children: UiElement[];
}

const heading = (text: string, tone: Tone): UiElement => words('Label', text.toUpperCase(), tone, { lines: 1, cut: 'end' });
const question = (text: string): UiElement => words('Title', text, 'plain', { lines: TITLE_LINES, cut: 'middle' });
const host = (acts: PanelActs, target: HostTarget, label: string, style: 'normal' | 'primary' = 'normal', enabled = true, key: string = target): UiElement => ({
  type: 'Button',
  label,
  style,
  ...(enabled ? { press: () => acts.host(target) } : {}),
  key: `host:${key}`,
});

/** The list of conversations, which the player called up. */
function sessionList(agent: HostedAgent | null, sessions: NonNullable<ContentInput['sessions']>, acts: PanelActs, measure: Measure): Dialog {
  const mode = sessions.mode ?? 'pick';
  const away = sessions.archived ?? [];
  const name = agent?.name ?? 'Your agent';
  const room = DIALOG_PX - 32;
  const rows: UiElement[] = [];
  if (mode !== 'pick') {
    // The same rows, but a press puts one away or brings it back; the list stays up for the next.
    const restore = mode === 'restore';
    const verb = restore ? 'restore' : 'archive';
    for (const s of (restore ? away : sessions.items).slice(0, MAX_SESSION_ROWS)) rows.push(host(acts, `${verb}:${s.id}`, fitText(s.title || 'Untitled conversation', TYPE.button, room, measure)));
    rows.push(host(acts, 'sessions:pick', '‹ Back', 'primary'));
    const ask = restore ? 'Which conversation do you want back in your list?' : 'Which conversation do you want to put away? It is kept, and you can bring it back.';
    return { tone: 'warn', children: [heading(`${name} · ${restore ? 'archived' : 'archive'}`, 'warn'), question(ask), column(rows)] };
  }
  for (const s of sessions.items.slice(0, MAX_SESSION_ROWS)) {
    const here = s.id === sessions.current;
    // What one that is open does stands behind its title, where it is not cut off with it.
    const mark = s.mark && !here ? ` · ${s.mark}` : '';
    const title = fitText(`${here ? '● ' : ''}${s.title || 'Untitled conversation'}`, TYPE.button, room - (mark === '' ? 0 : measure(mark, TYPE.button)), measure);
    rows.push(host(acts, `session:${s.id}`, `${title}${mark}`, here ? 'primary' : 'normal', !here));
  }
  const fresh = sessions.current === null;
  rows.push(host(acts, 'session:new', fresh ? '● New conversation' : '+ New conversation', fresh ? 'primary' : 'normal', !fresh));
  // A bridge from before archiving does not answer: said here, not found out by pressing.
  if (sessions.canArchive === false) rows.push(host(acts, 'sessions:archive', 'To archive, restart the lobby bridge', 'normal', false));
  else if (sessions.items.length > 0) rows.push(host(acts, 'sessions:archive', 'Archive a conversation…'));
  if (away.length > 0) rows.push(host(acts, 'sessions:restore', `Archived (${away.length})…`));
  rows.push(host(acts, 'sessions:close', 'Close'));
  return { tone: 'warn', children: [heading(`${name} · conversations`, 'warn'), question('Which conversation do you want to talk to?'), column(rows)] };
}

/**
 * The permission the agent asks for, or the host's own question before the agent's: it was the player who
 * called that up, and it names the one below. Two buttons to a row; an odd one out has its row to itself.
 */
function asking(agent: HostedAgent | null, acts: PanelActs): Dialog | null {
  const permission = agent?.status === 'waiting-permission' ? agent.permission : undefined;
  const confirm = agent ? autoApproveAsk(agent) : null;
  const ask = confirm ?? permission;
  if (!ask) return null;
  // What it asks for is done on its owner's computer, so its owner answers.
  const buttons: UiElement[] = [];
  if (confirm) {
    for (const { key, label } of confirm.buttons) buttons.push(host(acts, `confirm:${key}`, label, key === 'on' ? 'primary' : 'normal', true, `confirm:${agent!.confirm!.id}:${permission?.id ?? ''}:${key}`));
  } else if (permission) {
    // Only the smaller of the two promises stands out.
    for (const o of permission.options) buttons.push({ ...host(acts, `permission:${o.id}`, o.name, o.kind === 'allow_once' ? 'primary' : 'normal', true, `permission:${permission.id}:${o.id}`), cut: 'middle' } as UiElement);
    buttons.push(host(acts, 'cancel-permission', 'Cancel', 'normal', true, `cancel-permission:${permission.id}`));
  }
  const rows: UiElement[] = [];
  for (let i = 0; i < buttons.length; i += 2) rows.push({ type: 'Row', children: buttons.slice(i, i + 2).map(ownerOnly) });
  const each = Math.floor(DETAIL_LINES / Math.max(1, ask.detail.length));
  const detail = ask.detail.map((text) => words('Text', text, 'muted', { font: 'small', lines: each, cut: 'middle' }));
  const head = confirm ? confirm.heading : permission?.kind ? `Permission needed · ${permission.kind}` : 'Permission needed';
  return {
    tone: 'warn',
    children: [heading(head, 'warn'), question(ask.title || 'The agent asks for permission'), ...(detail.length > 0 ? [column(detail, 0)] : []), column(rows)],
  };
}

interface Choice {
  value: string;
  label: string;
  selected: boolean;
}

function choices(kind: PickerKind, providers: ProvidersState | undefined, agent: HostedAgent | null): Choice[] {
  if (kind === 'provider') return (providers?.providers ?? []).map((p) => ({ value: p.id, label: p.name, selected: p.id === providers?.active }));
  const selector = kind === 'model' ? agent?.model : kind === 'effort' ? agent?.effort : agent?.permissions;
  // A permission mode says what it does.
  return selector?.options.map((o) => ({ value: o.value, label: o.note ? `${o.name} · ${o.note}` : o.name, selected: o.value === selector.current })) ?? [];
}

function picking(input: ContentInput, acts: PanelActs): Dialog | null {
  const { picker } = input;
  if (!picker) return null;
  const items = choices(picker.kind, input.providers, input.agent);
  if (items.length === 0) return null;
  const pages = Math.max(1, Math.ceil(items.length / PICKER_ROWS));
  const page = Math.min(pages - 1, Math.max(0, picker.page));
  const rows = items.slice(page * PICKER_ROWS, (page + 1) * PICKER_ROWS).map((item) => {
    const row = host(acts, `select:${picker.kind}:${item.value}`, item.selected ? `✓ ${item.label}` : item.label, item.selected ? 'primary' : 'normal');
    // What the agent may do on its owner's computer is its owner's to choose.
    return picker.kind === 'mode' ? ownerOnly(row) : row;
  });
  const title = picker.kind === 'provider' ? 'SELECT ACP PROVIDER' : picker.kind === 'model' ? 'SELECT MODEL' : picker.kind === 'effort' ? 'SELECT EFFORT' : 'PERMISSIONS';
  const close = host(acts, 'picker:close', 'Close');
  const foot = pages > 1 ? [host(acts, 'picker:prev', '◀ Prev', 'normal', page > 0), close, host(acts, 'picker:next', 'Next ▶', 'normal', page < pages - 1)] : [close];
  const head = line([heading(title, 'accent'), ...(pages > 1 ? [words('Label', `${page + 1} / ${pages}`, 'muted', { lines: 1, cut: 'end' })] : [])], 'between');
  return { tone: 'accent', children: [head, column(rows), { type: 'Row', children: foot }] };
}

/** The row of chips: the conversation, the player's switch, and the agent's selectors. */
function chips(input: ContentInput, acts: PanelActs, measure: Measure, permission: boolean, ask: string): BarButton[] {
  const { agent, sessions } = input;
  if (!agent) return [];
  const out: BarButton[] = [];
  const chip = (id: string, label: string, target: HostTarget | null, extra: Partial<BarButton> = {}): void => {
    // Its id changes with the question that is up, so that a press begun before it came or went does nothing.
    out.push({ ...extra, id: `${id}${ask}`, label, ...(target ? { press: () => acts.host(target) } : {}) });
  };
  if (sessions && !agent.confirm && agent.status !== 'waiting-permission') {
    const open = sessions.items.find((s) => s.id === sessions.current)?.title || (sessions.current === null ? 'New conversation' : 'Untitled conversation');
    const up = sessions.open;
    chip('sessions', `${fitText(open, TYPE.label, CHOOSER_PX, measure)} ▾`, up ? 'sessions:close' : 'sessions', { overDialog: up });
    // Beside the title: a new conversation without going through the list.
    chip('plus', '+', sessions.current === null ? null : 'session:new', { overDialog: up });
  }
  // The player's switch, and while it is on the sign that it is. It keeps its place: at the right end, and there
  // also while it can not be used, so that nothing moves into it under a pointer. Only of a bridge whose agent
  // has no permission modes to choose among, which are among the selectors below.
  const on = agent.auto_approve === true;
  if (!agent.permissions) chip('auto', on ? 'auto-approve ON' : 'auto-approve off', 'auto-approve', {
    tone: on ? 'warn' : 'muted',
    edged: on,
    right: true,
    overDialog: true,
    // It lets the agent run commands on its owner's computer.
    ownerOnly: true,
    // Not under the host's own question, which is about it.
    gone: !canAutoApprove(agent) || !!agent.confirm,
  });

  const list = input.providers?.providers ?? [];
  const selectors: Array<{ kind: PickerKind; label: string; enabled: boolean; mine?: true }> = [];
  if (list.length > 1) selectors.push({ kind: 'provider', label: `ACP: ${list.find((p) => p.id === input.providers?.active)?.name ?? agent.name}`, enabled: true });
  const idle = agent.status === 'idle';
  for (const [kind, name, selector] of [['model', 'Model', agent.model], ['effort', 'Effort', agent.effort]] as const) {
    if (!selector || selector.options.length === 0) continue;
    selectors.push({ kind, label: `${name}: ${selector.options.find((o) => o.value === selector.current)?.name ?? selector.current}`, enabled: idle });
  }
  // Chosen also while it works: the next thing it does goes by it.
  const modes = agent.permissions;
  if (modes && canAutoApprove(agent) && !agent.confirm) {
    selectors.push({ kind: 'mode', label: `Permissions: ${modes.options.find((o) => o.value === modes.current)?.name ?? modes.current}`, enabled: true, mine: true });
  }
  const picker = input.picker && choices(input.picker.kind, input.providers, agent).length > 0 ? input.picker.kind : null;
  selectors.forEach(({ kind, label, enabled, mine }, i) => {
    const pressable = enabled && !permission && !sessions?.open;
    chip(`pick:${kind}`, label, pressable ? `pick:${kind}` : null, { on: picker === kind, newRow: i === 0, overDialog: picker !== null, ...(mine ? { ownerOnly: true } : {}) });
  });
  return out;
}

/** Keep or undo what the agent changed in its last turn, then what went wrong with it and with its files. */
function footer(input: ContentInput, acts: PanelActs): UiElement[] {
  const { agent, change, errors } = input;
  const out: UiElement[] = [];
  if (change) {
    const button = (target: 'undo' | 'keep', label: string, style: 'normal' | 'primary'): UiElement => ({
      ...host(acts, target, label, style, true, `${target}:${change.label}`),
      sizing: { width: 180 },
    });
    const what = words('Text', change.label, 'plain', { lines: 1, cut: 'end' });
    out.push({ type: 'Divider' }, line([{ ...what, sizing: { grow: 1 } }, button('undo', 'Undo', 'normal'), button('keep', 'Keep', 'primary')]));
  }
  // Also of an agent that is ready again: a turn that failed leaves it idle, with the reason.
  const failed = agent?.error ? [words('Text', agent.error.message || agent.error.code || 'The agent failed', 'bad', { font: 'small', lines: 2 })] : [];
  const more = errors.length > 1 ? ` (+${errors.length - 1} more)` : '';
  const files = errors.length > 0 ? [words('Text', errors[0] + more, 'warn', { font: 'small', lines: 2 })] : [];
  // The mode chosen for it is not the one it is in: said here, so that the choice is not taken for more.
  const mode = agent?.permission_note ? [words('Text', agent.permission_note, 'warn', { font: 'small', lines: 2 })] : [];
  if (failed.length + files.length + mode.length > 0) out.push({ type: 'Divider' }, column([...failed, ...files, ...mode], 0));
  return out;
}

function statusWordOf(agent: HostedAgent | null): { text: string; tone: Tone } {
  if (!agent) return { text: 'not connected', tone: 'muted' };
  if (agent.paused) {
    if (agent.status === 'working' || agent.status === 'waiting-permission' || agent.status === 'starting') return { text: 'stopping…', tone: 'warn' };
    if (agent.status === 'idle') return { text: 'paused', tone: 'warn' };
  }
  return STATUS_WORDS[agent.status];
}

function barButtons(hasDialog: boolean, agent: HostedAgent | null, restarting: boolean | undefined, acts: PanelActs): BarButton[] {
  if (hasDialog || !agent) return [];
  if (!agent.paused && agent.status === 'working') return [{ id: 'stop', label: 'Stop', style: 'danger', press: () => acts.host('stop') }];
  if (canResume(agent)) return [{ id: 'resume', label: 'Resume', style: 'primary', press: () => acts.host('resume') }];
  if (canRestart(agent)) return [{ id: 'restart', label: 'Restart', style: 'primary', ...(restarting ? {} : { press: () => acts.host('restart') }) }];
  return [];
}

/** The whole panel: frame and content. Deterministic; the same input gives the same content. */
export function panelContent(input: ContentInput, measure: Measure, acts: PanelActs): UiContent {
  const { panel, agent, sessions } = input;
  const permission = asking(agent, acts);
  // A question goes before the list, which goes before the pickers: it waits for an answer.
  const dialog = permission ?? (sessions?.open ? sessionList(agent, sessions, acts, measure) : picking(input, acts));
  const ask = agent?.confirm ? ` ${agent.confirm.id} ${agent.permission?.id ?? ''}` : agent?.permission ? ` ${agent.permission.id}` : '';
  const word = statusWordOf(agent);
  const bar = barButtons(dialog !== null, agent, input.restarting, acts);

  const status = input.status && input.status.text !== '' ? input.status : null;
  const header = status
    ? words('Text', status.text, status.dim ? 'muted' : 'plain', { lines: 1, cut: status.tail ? 'start' : 'end' })
    : words('Text', panel?.title ?? '', 'muted', { lines: 1, cut: 'end' });
  const under = footer(input, acts);

  return {
    title: agent?.name ?? 'Your agent',
    tag: word,
    bar,
    noClose: input.noClose === true || dialog !== null,
    chips: chips(input, acts, measure, permission !== null, ask),
    header: [header],
    children: [panel ? widgets(input, panel, acts) : PLACEHOLDER],
    ...(under.length > 0 ? { footer: under } : {}),
    ...(dialog ? { dialog: dialog.children, dialogTone: dialog.tone } : {}),
  };
}
