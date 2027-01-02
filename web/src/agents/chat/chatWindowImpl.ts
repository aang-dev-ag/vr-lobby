import * as THREE from 'three';
import { CHAT_WINDOW_COLS, CHAT_WINDOW_ROWS, type ChatWindowLine } from '../../protocol/controlMessages.ts';
import { Transcript, Window, type BarButton, type TranscriptLine, type UiContent } from '../../ui/elements.ts';
import { SPACE, TYPE } from '../../ui/theme.ts';
import { TRANSCRIPT_ROW_PX } from '../../ui/transcript.ts';
import { UiWindow } from '../../ui/window.ts';
import { chatLine, type ChatMessage } from '../agentChat.ts';
import type { TraceEntry } from '../agentTrace.ts';
import type { ChatShow, ChatWindowView } from './chatWindowTypes.ts';

/**
 * One conversation as a window in the room: a read-only `UiWindow` with a `Transcript` in it (ui/).
 * Fetched when there is a first conversation to show; chatWindow.ts is what the page has from the start.
 */

/** The height of a letter of what was said. */
const TEXT_HEIGHT_M = 0.03;
/** A window's size is counted in letters' heights across and in rows of text, as the other player is told it. */
const WIDTH_EM = 28;
/** Rows of conversation that show at once; the rest is scrolled to. */
export const WINDOW_ROWS = 14;
/** Of one entry of thoughts or of the log, the last rows. */
const TRACE_ROWS = 24;
/** For so long after the reader scrolled, what the other player's window does is not followed: they are still at it. */
const OWN_SCROLL_MS = 500;
const REFRESH_DIVIDER = 'Refreshed: what stands above was said with the earlier version.';

const DEFAULT_SHOW: Readonly<ChatShow> = { chat: true, thoughts: true, log: true };

const widthPxOf = (cols: number): number => cols * TYPE.body.size + 2 * SPACE.pad;
const clock = (ms: number | undefined): string | undefined =>
  ms !== undefined && ms > 0 ? new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }) : undefined;

/** A size a window can have, nearest to the one asked for. */
export function windowSize(cols: number, rows: number): [number, number] {
  const within = (n: number, [lo, hi]: readonly [number, number]): number => Math.min(hi, Math.max(lo, Math.round(Number.isFinite(n) ? n : lo)));
  return [within(cols, CHAT_WINDOW_COLS), within(rows, CHAT_WINDOW_ROWS)];
}

/** A trace entry formatted with status tone, prefix and right-aligned badge. */
function traceLine(e: TraceEntry): TranscriptLine {
  const at = clock(e.at_ms);
  if (e.kind === 'thought') {
    const text = e.text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    return { kind: 'thought', text, keep: TRACE_ROWS, markdown: true, ...(at ? { at } : {}) };
  }
  const clean = e.text.split('\n').filter((l) => l.trim()).join('\n');
  if (e.kind === 'error' || clean.endsWith(' · failed')) {
    const base = clean.endsWith(' · failed') ? clean.slice(0, -9) : clean;
    return { kind: 'log', text: `✕ ${base}`, keep: TRACE_ROWS, tone: 'warn', badge: 'failed', ...(at ? { at } : {}) };
  }
  if (clean.endsWith(' · completed')) {
    return { kind: 'log', text: `✓ ${clean.slice(0, -12)}`, keep: TRACE_ROWS, tone: 'good', badge: 'done', ...(at ? { at } : {}) };
  }
  if (e.kind === 'tool') {
    return { kind: 'log', text: `⟳ ${clean}`, keep: TRACE_ROWS, tone: 'accent', badge: 'running', ...(at ? { at } : {}) };
  }
  if (/^(asked you:|allowed by you:|blocked)/i.test(clean)) {
    return { kind: 'log', text: `✋ ${clean}`, keep: TRACE_ROWS, tone: 'warn', ...(at ? { at } : {}) };
  }
  return { kind: 'log', text: clean, keep: TRACE_ROWS, ...(at ? { at } : {}) };
}

interface TimelineMsg {
  id: number | undefined;
  atMs: number | undefined;
  who: string;
  text: string;
  tone: TranscriptLine['tone'];
  markdown: boolean;
  muted?: boolean;
  divider?: boolean;
}

function ownerTone(m: ChatMessage): { tone: TranscriptLine['tone']; failed: boolean } {
  const line = chatLine(m);
  if (line.failed) return { tone: 'warn', failed: true };
  if (m.from === 'agent') return { tone: 'agent', failed: false };
  if (m.speaker_side === 'friend') return { tone: 'friend', failed: false };
  if (m.rules) return { tone: 'accent', failed: false };
  return { tone: 'user', failed: false };
}

function friendTone(l: ChatWindowLine): TranscriptLine['tone'] {
  if (l.speaker === 'friend') return 'friend';
  if (l.speaker === 'rules') return 'accent';
  if (l.speaker === 'event') return 'muted';
  return l.agent ? 'agent' : 'user';
}

function msgLines(m: TimelineMsg): TranscriptLine[] {
  if (m.divider) return [{ kind: 'divider', text: 'Refreshed · earlier messages above', ...(m.id !== undefined ? { id: m.id } : {}) }];
  const at = clock(m.atMs);
  const mark = m.id === undefined ? {} : { id: m.id };
  return [
    { kind: 'who', text: m.who, ...(m.tone !== undefined ? { tone: m.tone } : {}), ...(at ? { at } : {}), ...mark },
    { kind: 'text', text: m.text, ...(m.muted ? { tone: 'muted' as const } : {}), ...(m.markdown ? { markdown: true } : {}), ...mark },
  ];
}

function interleave(messages: readonly TimelineMsg[], trace: readonly TraceEntry[], show: Partial<ChatShow>, noThoughts = false): TranscriptLine[] {
  const wantChat = show.chat !== false;
  const shown = trace.filter((e) => (e.kind === 'thought' ? show.thoughts === true : show.log === true));
  const lines: TranscriptLine[] = [];
  let next = 0;
  const flush = (upToMs: number): void => {
    for (; next < shown.length; next++) {
      const e = shown[next]!;
      if (e.at_ms > upToMs) break;
      lines.push(traceLine(e));
    }
  };
  for (const m of messages) {
    if (m.atMs !== undefined) flush(m.atMs);
    if (wantChat || m.divider) lines.push(...msgLines(m));
  }
  flush(Infinity);
  // Only show explicit empty placeholder when user toggled thoughts/log on and chat is off or nothing matches.
  if (!wantChat && show.thoughts && !shown.some((e) => e.kind === 'thought')) {
    lines.push({ kind: 'thought', text: noThoughts ? 'This agent does not say what it thinks.' : 'No thoughts heard from this agent yet.' });
  }
  if (!wantChat && show.log && !shown.some((e) => e.kind !== 'thought')) {
    lines.push({ kind: 'log', text: 'Nothing in the log yet.' });
  }
  return lines;
}

/** The conversation, with what the agent thought and did between its lines where the reader asked for that. */
export function windowLines(
  chat: readonly ChatMessage[],
  trace: readonly TraceEntry[],
  show: { chat?: boolean; thoughts: boolean; log: boolean },
  noThoughts = false,
): TranscriptLine[] {
  const messages: TimelineMsg[] = chat.map((m) => {
    const line = chatLine(m);
    const { tone, failed } = ownerTone(m);
    return {
      id: m.id,
      atMs: m.at_ms,
      who: line.status ? `${line.who} · ${line.status}` : line.who,
      text: line.text,
      tone,
      markdown: m.from === 'agent',
      muted: failed,
      divider: m.from === 'agent' && m.text === REFRESH_DIVIDER,
    };
  });
  return interleave(messages, trace, show, noThoughts);
}

/** What is said in another player's window, interleaved with their streamed traces. */
const sentLines = (lines: readonly ChatWindowLine[], trace: readonly TraceEntry[], show: ChatShow): TranscriptLine[] => {
  const messages: TimelineMsg[] = lines.map((l) => ({
    id: l.id,
    atMs: l.at_ms,
    who: l.past ? `${l.who} · earlier` : l.who,
    text: l.text,
    tone: friendTone(l),
    markdown: l.agent,
    divider: l.agent && l.text === REFRESH_DIVIDER,
  }));
  return interleave(messages, trace, show, false);
};

type ChipId = 'chat' | 'thoughts' | 'log' | 'share' | 'sync' | 'refresh' | 'come' | 'panel';

function filterChips(show: ChatShow, trace: readonly TraceEntry[], press: (chip: ChipId) => void): BarButton[] {
  const thoughts = trace.filter((e) => e.kind === 'thought').length;
  const logs = trace.filter((e) => e.kind !== 'thought').length;
  const hasErr = trace.some((e) => e.kind === 'error');
  return [
    { id: 'chat', label: 'Chat', on: show.chat, press: () => press('chat') },
    { id: 'thoughts', label: thoughts > 0 ? `Thoughts · ${thoughts}` : 'Thoughts', on: show.thoughts, press: () => press('thoughts') },
    { id: 'log', label: logs > 0 ? `Logs · ${logs}` : 'Logs', on: show.log, ...(hasErr ? { tone: 'warn' as const } : {}), press: () => press('log') },
  ];
}

function ownerChips(view: ChatWindowView, show: ChatShow, shared: boolean, sharedScroll: boolean, press: (chip: ChipId) => void): BarButton[] {
  const chip = (id: ChipId, label: string, more: Partial<BarButton> = {}): BarButton => ({ id, label, press: () => press(id), ...more });
  return [
    ...filterChips(show, view.trace ?? [], press),
    ...(shared ? [chip('sync', 'Shared scroll', { on: sharedScroll, hint: 'scroll together with your friend' })] : []),
    ...(view.canRefresh
      ? [chip('refresh', view.outdated ? '↻ Refresh' : 'Refresh', { ...(view.outdated ? { tone: 'warn' as const, edged: true } : {}), hint: 'start fresh with latest persona' })]
      : []),
    chip('come', 'Call here'),
    ...(view.panel
      ? [chip('panel', view.panel === 'changed' ? '● Panel' : 'Panel', { on: view.panel === 'open', ...(view.panel === 'changed' ? { tone: 'warn' as const } : {}) })]
      : []),
  ];
}

function barOf(view: ChatWindowView, shared: boolean, onBar: { stop(): void; resume(): void; share(): void }): BarButton[] {
  const out: BarButton[] = [
    { id: 'share', label: shared ? 'Shared' : 'Private', on: shared, hint: shared ? 'click to make private' : 'click to share with friend', press: () => onBar.share() },
  ];
  switch (view.control) {
    case 'stop':
      out.push({ id: 'stop', label: 'Stop', style: 'danger', hint: 'stop the agent and hold queued turns', press: () => onBar.stop() });
      break;
    case 'stopping':
      out.push({ id: 'stopping', label: 'Stopping…', style: 'danger', hint: 'stopping the current turn' });
      break;
    case 'resume':
      out.push({ id: 'resume', label: 'Resume', style: 'primary', hint: 'continue where the agent left off', press: () => onBar.resume() });
      break;
    case 'resuming':
      out.push({ id: 'resuming', label: 'Resuming…', style: 'primary', hint: 'resuming the agent' });
      break;
    default:
      break;
  }
  return out;
}

function contentOf(
  view: ChatWindowView,
  show: ChatShow,
  shared: boolean,
  sharedScroll: boolean,
  press: (chip: ChipId) => void,
  onBar: { stop(): void; resume(): void; share(): void },
): UiContent {
  const theirs = view.owner !== undefined;
  const trace = view.trace ?? [];
  const lines = view.lines ? sentLines(view.lines, trace, show) : windowLines(view.chat, trace, show, view.noThoughts);
  const empty = theirs ? 'Nothing said here yet.' : 'Nothing said here yet. Hold A or X and speak,\nor talk from the wrist menu.';
  const content = Window(view.title, [Transcript(lines, empty, !theirs)]);
  if (theirs) {
    const chips: BarButton[] = [
      ...filterChips(show, trace, press),
      ...(view.sharedScroll ? [{ id: 'synced', label: 'Shared scroll', on: true }] : []),
    ];
    return {
      ...content,
      ...(view.mark ? { subtitle: view.mark } : {}),
      tag: { text: `Shared by ${view.owner}`, tone: 'other' },
      edge: 'other',
      chips,
    };
  }
  const tagTone =
    view.mark === 'asks you' || view.mark === 'paused' || view.mark === 'stopping…'
      ? 'warn'
      : view.mark === 'stopped'
        ? 'bad'
        : view.mark === 'working'
          ? 'accent'
          : 'muted';
  return {
    ...content,
    bar: barOf(view, shared, onBar),
    chips: ownerChips(view, show, shared, sharedScroll, press),
    ...(view.selected
      ? { subtitle: view.mark ? `talking to this · ${view.mark}` : 'talking to this', edge: 'selected' }
      : { tag: { text: view.mark, tone: tagTone }, hint: 'press to talk to this' }),
  };
}

const sameItems = <T>(a: readonly T[] = [], b: readonly T[] = []): boolean => a === b || (a.length === b.length && a.every((item, i) => item === b[i]));
/** What of a view shows besides what is said. */
const SHOWN = ['title', 'mark', 'control', 'selected', 'owner', 'panel', 'noThoughts', 'outdated', 'canRefresh', 'sharedScroll'] as const;

// What reads the windows' kept places comes with what draws them: the page's first download has no room for it.
export { keptChatWindows } from '../../live/keptWindows.ts';

/** What a window asks of who holds it. Another player's window only tells of its scrolling and older requests. */
export interface ChatWindowHost {
  shared(key: string): boolean;
  onToggleShare?(key: string): void;
  onSharedScroll?(key: string, on: boolean): void;
  onSelect(key: string): void;
  onClose(key: string): void;
  onStop(key: string): void;
  onResume(key: string): void;
  onCome(key: string): void;
  onPanel(key: string): void;
  onRefresh?(key: string): void;
  /** The reader scrolled it; `up`: rows from the newest line. */
  onScroll(key: string, up: number): void;
  /** Independent friend scrolling reached near the oldest line they have. */
  onNeedOlder?(key: string): void;
  /** The reader pressed a clickable link in the conversation. */
  onLink?(href: string, label: string): void;
  /** Its player let go of the corner they sized it by. */
  onResize?(key: string): void;
}

/** What the player made of a window, which it has again when it comes back. */
export interface ChatWindowKept {
  size?: [number, number] | undefined;
  show?: Partial<ChatShow> | undefined;
  sharedScroll?: boolean | undefined;
}

export class ChatWindow {
  readonly window: UiWindow;
  /** Which parts of the conversation the reader asked to see (all on by default). */
  readonly show: ChatShow;
  private scrolledAt = -Infinity;
  private lastShared = false;

  constructor(private view: ChatWindowView, private readonly host: ChatWindowHost, kept: ChatWindowKept = {}) {
    this.show = {
      chat: kept.show?.chat ?? DEFAULT_SHOW.chat,
      thoughts: kept.show?.thoughts ?? DEFAULT_SHOW.thoughts,
      log: kept.show?.log ?? DEFAULT_SHOW.log,
    };
    const [cols, rows] = windowSize(...(view.size ?? kept.size ?? [WIDTH_EM, WINDOW_ROWS]));
    const { key } = view;
    this.lastShared = view.owner === undefined ? host.shared(key) : false;
    this.window = new UiWindow({
      metresPerPx: TEXT_HEIGHT_M / TYPE.body.size,
      widthPx: widthPxOf(cols),
      viewPx: rows * TRANSCRIPT_ROW_PX,
      fixedHeight: true,
      stickToEnd: true,
      sharedScroll: kept.sharedScroll === true,
      onSharedScroll: (on) => {
        this.refresh();
        host.onSharedScroll?.(key, on);
      },
      limits: {
        width: [widthPxOf(CHAT_WINDOW_COLS[0]), widthPxOf(CHAT_WINDOW_COLS[1])],
        view: [CHAT_WINDOW_ROWS[0] * TRANSCRIPT_ROW_PX, CHAT_WINDOW_ROWS[1] * TRANSCRIPT_ROW_PX],
      },
      ...(host.onLink ? { onLink: (href: string, label: string) => host.onLink?.(href, label) } : {}),
      ...(view.owner === undefined
        ? {
            resizable: 'reflow',
            // Opts out of video mirroring: conversations sync natively via chat_window + chat_trace.
            sharing: { shared: () => host.shared(key) },
            onClose: () => host.onClose(key),
            onSelect: () => host.onSelect(key),
            onResize: () => host.onResize?.(key),
          }
        : {
            // Read-only view of the friend's window; scrolls locally unless owner turned shared scroll on.
            resizable: 'reflow',
            onScroll: () => {
              this.scrolledAt = performance.now();
              if (this.view.sharedScroll) host.onScroll(key, this.scrollUp);
              else host.onNeedOlder?.(key);
            },
          }),
    });
    this.window.group.name = `agent-chat-${key}`;
    this.refresh();
    if (view.owner !== undefined && view.sharedScroll && view.up !== undefined) this.setScroll(view.up);
  }

  get key(): string {
    return this.view.key;
  }

  /** As the other player is told it: with what its agent is doing, on the one that is talked to. */
  get title(): string {
    const { title, mark, selected } = this.view;
    return selected && mark ? `${title} · ${mark}` : title;
  }

  get status(): string {
    return this.view.mark;
  }

  get chat(): readonly ChatMessage[] {
    return this.view.chat;
  }

  get trace(): readonly TraceEntry[] {
    return this.view.trace ?? [];
  }

  get oldestLineId(): number | null {
    return this.view.lines?.[0]?.id ?? null;
  }

  /** Its width in letters' heights and its rows of text. */
  get size(): [number, number] {
    const { widthPx, viewPx } = this.window.size;
    return windowSize((widthPx - 2 * SPACE.pad) / TYPE.body.size, viewPx / TRANSCRIPT_ROW_PX);
  }

  /** The id of the message at the top of what shows; null when there is none. */
  get topId(): number | null {
    return this.window.topMark;
  }

  /** Rows scrolled up from the newest line; a fraction while the stick is held. */
  get scrollUp(): number {
    return this.window.scrollFromEnd / TRANSCRIPT_ROW_PX;
  }

  setScroll(up: number): void {
    this.window.scrollFromEnd = up * TRANSCRIPT_ROW_PX;
  }

  /** Where it stands: in the frame of its parent, turned by `yaw` about the vertical. */
  pose(): { pos: [number, number, number]; yaw: number } {
    const { position, quaternion } = this.window.group;
    const normal = new THREE.Vector3(0, 0, 1).applyQuaternion(quaternion);
    return { pos: [position.x, position.y, position.z], yaw: Math.atan2(normal.x, normal.z) };
  }

  set(view: ChatWindowView): void {
    const before = this.view;
    this.view = view;
    if (view.size) {
      const [cols, rows] = windowSize(...view.size);
      this.window.resize(widthPxOf(cols), rows * TRANSCRIPT_ROW_PX);
    }
    const nowShared = view.owner === undefined ? this.host.shared(this.key) : false;
    const said = view.lines !== before.lines || !sameItems(view.chat, before.chat) || !sameItems(view.trace, before.trace);
    if (said || nowShared !== this.lastShared || SHOWN.some((field) => view[field] !== before[field])) this.refresh();
    // Follow the owner's scroll only when they enabled shared scrolling on this window.
    if (
      view.sharedScroll &&
      view.up !== undefined &&
      (view.up !== before.up || view.lines !== before.lines) &&
      performance.now() - this.scrolledAt > OWN_SCROLL_MS
    ) {
      this.setScroll(view.up);
    }
  }

  refresh(): void {
    this.lastShared = this.view.owner === undefined ? this.host.shared(this.key) : false;
    this.window.setContent(
      contentOf(this.view, this.show, this.lastShared, this.window.sharedScroll, (chip) => this.press(chip), {
        stop: () => this.host.onStop(this.key),
        resume: () => this.host.onResume(this.key),
        share: () => {
          this.host.onToggleShare?.(this.key);
          this.refresh();
        },
      }),
    );
  }

  /** Shows or hides chat, thoughts, or log entries; keeps at least one enabled. */
  setShow(which: keyof ChatShow, on: boolean): void {
    if (this.show[which] === on) return;
    if (!on) {
      const other = (['chat', 'thoughts', 'log'] as const).some((k) => k !== which && this.show[k]);
      if (!other) return;
    }
    this.show[which] = on;
    this.refresh();
    this.setScroll(0);
  }

  private press(chip: ChipId): void {
    if (chip === 'chat' || chip === 'thoughts' || chip === 'log') this.setShow(chip, !this.show[chip]);
    else if (chip === 'sync') this.window.setSharedScroll(!this.window.sharedScroll);
    else if (chip === 'refresh') this.host.onRefresh?.(this.key);
    else if (chip === 'come') this.host.onCome(this.key);
    else if (chip === 'panel') this.host.onPanel(this.key);
  }

  dispose(): void {
    this.window.dispose();
  }
}
