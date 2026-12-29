import * as THREE from 'three';
import { CHAT_WINDOW_COLS, CHAT_WINDOW_ROWS, type ChatWindowLine } from '../protocol/packets.ts';
import { Transcript, Window, type BarButton, type TranscriptLine, type UiContent } from '../ui/elements.ts';
import { SPACE, TYPE } from '../ui/theme.ts';
import { TRANSCRIPT_ROW_PX } from '../ui/transcript.ts';
import { UiWindow } from '../ui/window.ts';
import { chatLine, type ChatMessage } from './agentChat.ts';
import type { TraceEntry } from './agentTrace.ts';
import type { ChatWindowView } from './chatWindowTypes.ts';

/**
 * One conversation as a window in the room: a `UiWindow` with a `Transcript` in it (ui/). Fetched when there is a
 * first conversation to show; chatWindow.ts is what the page has from the start.
 */

/** The height of a letter of what was said. */
const TEXT_HEIGHT_M = 0.03;
/** A window's size is counted in letters' heights across and in rows of text, as the other player is told it. */
const WIDTH_EM = 26;
/** Rows of conversation that show at once; the rest is scrolled to. */
export const WINDOW_ROWS = 12;
/** Of one entry of thoughts or of the log, the last rows. */
const TRACE_ROWS = 40;
/** For so long after the reader scrolled, what the other player's window does is not followed: they are still at it. */
const OWN_SCROLL_MS = 500;

const widthPxOf = (cols: number): number => cols * TYPE.body.size + 2 * SPACE.pad;

/** A size a window can have, nearest to the one asked for. */
export function windowSize(cols: number, rows: number): [number, number] {
  const within = (n: number, [lo, hi]: readonly [number, number]): number => Math.min(hi, Math.max(lo, Math.round(Number.isFinite(n) ? n : lo)));
  return [within(cols, CHAT_WINDOW_COLS), within(rows, CHAT_WINDOW_ROWS)];
}

/** A message as it is read: who and where it is, then all of its text. */
function messageLines(message: ChatMessage): TranscriptLine[] {
  const line = chatLine(message);
  const { id } = message;
  return [
    { kind: 'who', text: line.status ? `${line.who} · ${line.status}` : line.who, tone: line.failed ? 'warn' : message.from === 'agent' ? 'agent' : 'user', id },
    { kind: 'text', text: line.text, ...(line.failed ? { tone: 'muted' as const } : {}), ...(message.from === 'agent' ? { markdown: true } : {}), id },
  ];
}

/** The conversation, with what the agent thought and did between its lines where the reader asked for that. */
export function windowLines(chat: readonly ChatMessage[], trace: readonly TraceEntry[], show: { thoughts: boolean; log: boolean }, noThoughts = false): TranscriptLine[] {
  const shown = trace.filter((e) => (e.kind === 'thought' ? show.thoughts : show.log));
  const lines: TranscriptLine[] = [];
  let next = 0;
  const upTo = (atMs: number): void => {
    for (; next < shown.length && shown[next]!.at_ms <= atMs; next++) {
      const e = shown[next]!;
      const thought = e.kind === 'thought';
      const text = thought
        ? e.text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
        : e.text.split('\n').filter((line) => line.trim()).join('\n');
      lines.push({
        kind: thought ? 'thought' : 'log',
        text,
        keep: TRACE_ROWS,
        ...(thought ? { markdown: true } : {}),
        ...(e.kind === 'error' ? { tone: 'warn' as const } : {}),
      });
    }
  };
  for (const message of chat) {
    upTo(message.at_ms);
    lines.push(...messageLines(message));
  }
  upTo(Infinity);
  // Asked for and not there: said, so that the button does not seem to do nothing.
  const none = (kind: 'thought' | 'log', text: string): void => {
    if (!lines.some((l) => l.kind === kind)) lines.push({ kind, text });
  };
  if (show.thoughts) none('thought', noThoughts ? 'This agent does not say what it thinks.' : 'No thoughts heard from this agent yet.');
  if (show.log) none('log', 'Nothing in the log yet.');
  return lines;
}

/** What is said in another player's window, as they sent it. */
const sentLines = (lines: readonly ChatWindowLine[]): TranscriptLine[] =>
  lines.flatMap(({ agent, who, text, id }) => {
    const mark = id === undefined ? {} : { id };
    return [
      { kind: 'who' as const, text: who, tone: agent ? ('agent' as const) : ('user' as const), ...mark },
      { kind: 'text' as const, text, ...(agent ? { markdown: true } : {}), ...mark },
    ];
  });

type ChipId = 'thoughts' | 'log' | 'come' | 'panel' | 'desktop';

/** The buttons under the bar of one's own window. */
function chipsOf(view: ChatWindowView, show: { thoughts: boolean; log: boolean }, press: (chip: ChipId) => void): BarButton[] {
  const chip = (id: ChipId, label: string, more: Partial<BarButton> = {}): BarButton => ({ id, label, press: () => press(id), ...more });
  return [
    chip('thoughts', 'thoughts', { on: show.thoughts }),
    chip('log', 'log', { on: show.log }),
    chip('come', 'call here'),
    ...(view.panel
      ? [chip('panel', view.panel === 'changed' ? '● panel' : 'panel', { on: view.panel === 'open', ...(view.panel === 'changed' ? { tone: 'warn' as const } : {}) })]
      : []),
    ...(view.canDesktop
      ? [chip('desktop', view.desktop ? 'on desktop' : 'to desktop', { on: view.desktop === true, hint: view.desktop ? 'archive it there to have it back' : 'press to open it in the Claude app' })]
      : []),
  ];
}

function barOf(view: ChatWindowView, onBar: { stop(): void; resume(): void }): BarButton[] {
  switch (view.control) {
    case 'stop':
      return [{ id: 'stop', label: 'Stop', style: 'danger', hint: 'stop the agent and hold queued turns', press: () => onBar.stop() }];
    case 'stopping':
      return [{ id: 'stopping', label: 'Stopping…', style: 'danger', hint: 'stopping the current turn' }];
    case 'resume':
      return [{ id: 'resume', label: 'Resume', style: 'primary', hint: 'continue where the agent left off', press: () => onBar.resume() }];
    case 'resuming':
      return [{ id: 'resuming', label: 'Resuming…', style: 'primary', hint: 'resuming the agent' }];
    default:
      return [];
  }
}

function contentOf(
  view: ChatWindowView,
  show: { thoughts: boolean; log: boolean },
  press: (chip: ChipId) => void,
  onBar: { stop(): void; resume(): void },
): UiContent {
  const theirs = view.owner !== undefined;
  const lines = view.lines ? sentLines(view.lines) : windowLines(view.chat, view.trace ?? [], show, view.noThoughts);
  const empty = theirs ? 'Nothing said here yet.' : 'Nothing said here yet. Hold A or X and speak,\nor talk from the wrist menu.';
  const content = Window(view.title, [Transcript(lines, empty, !theirs)]);
  if (theirs) return { ...content, tag: { text: `shared by ${view.owner}`, tone: 'other' }, edge: 'other' };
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
    bar: barOf(view, onBar),
    chips: chipsOf(view, show, press),
    ...(view.selected
      ? // Under the name, which then has the bar's whole width: the one looked for is told apart by its edge.
        { subtitle: view.mark ? `talking to this · ${view.mark}` : 'talking to this', edge: 'selected' }
      : { tag: { text: view.mark, tone: tagTone }, hint: 'press to talk to this' }),
  };
}

const sameItems = <T>(a: readonly T[] = [], b: readonly T[] = []): boolean => a === b || (a.length === b.length && a.every((item, i) => item === b[i]));
/** What of a view shows besides what is said. */
const SHOWN = ['title', 'mark', 'control', 'selected', 'owner', 'desktop', 'canDesktop', 'panel', 'noThoughts'] as const;

/** What a window asks of who holds it. Another player's window only tells of its scrolling. */
export interface ChatWindowHost {
  shared(key: string): boolean;
  onSelect(key: string): void;
  onClose(key: string): void;
  onStop(key: string): void;
  onResume(key: string): void;
  onDesktop(key: string): void;
  onCome(key: string): void;
  onPanel(key: string): void;
  /** The reader scrolled it; `up`: rows from the newest line. */
  onScroll(key: string, up: number): void;
  /** The reader pressed a clickable link in the conversation. */
  onLink?(href: string, label: string): void;
}

/** What the player made of a window, which it has again when it comes back. */
export interface ChatWindowKept {
  size?: [number, number] | undefined;
  show?: { thoughts: boolean; log: boolean } | undefined;
}

export class ChatWindow {
  readonly window: UiWindow;
  /** Which of the agent's own business the reader asked to see. */
  readonly show: { thoughts: boolean; log: boolean };
  private scrolledAt = -Infinity;

  constructor(private view: ChatWindowView, private readonly host: ChatWindowHost, kept: ChatWindowKept = {}) {
    this.show = { thoughts: false, log: false, ...kept.show };
    const [cols, rows] = windowSize(...(view.size ?? kept.size ?? [WIDTH_EM, WINDOW_ROWS]));
    const { key } = view;
    this.window = new UiWindow({
      metresPerPx: TEXT_HEIGHT_M / TYPE.body.size,
      widthPx: widthPxOf(cols),
      viewPx: rows * TRANSCRIPT_ROW_PX,
      fixedHeight: true,
      stickToEnd: true,
      limits: {
        width: [widthPxOf(CHAT_WINDOW_COLS[0]), widthPxOf(CHAT_WINDOW_COLS[1])],
        view: [CHAT_WINDOW_ROWS[0] * TRANSCRIPT_ROW_PX, CHAT_WINDOW_ROWS[1] * TRANSCRIPT_ROW_PX],
      },
      ...(host.onLink ? { onLink: (href: string, label: string) => host.onLink?.(href, label) } : {}),
      ...(view.owner === undefined
        ? {
            resizable: 'reflow',
            sharing: { shared: () => host.shared(key) },
            onClose: () => host.onClose(key),
            onSelect: () => host.onSelect(key),
          }
        : {
            // Theirs: read and scrolled here, and where they put it.
            resizable: false,
            onScroll: () => {
              this.scrolledAt = performance.now();
              host.onScroll(key, this.scrollUp);
            },
          }),
    });
    this.window.group.name = `agent-chat-${key}`;
    this.refresh();
    if (view.up !== undefined) this.setScroll(view.up);
  }

  get key(): string {
    return this.view.key;
  }

  /** As the other player is told it: with what its agent is doing, on the one that is talked to. */
  get title(): string {
    const { title, mark, selected } = this.view;
    return selected && mark ? `${title} · ${mark}` : title;
  }

  get chat(): readonly ChatMessage[] {
    return this.view.chat;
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
    // Only when something of it shows otherwise: each time paints it again.
    const said = view.lines !== before.lines || !sameItems(view.chat, before.chat) || !sameItems(view.trace, before.trace);
    if (said || SHOWN.some((field) => view[field] !== before[field])) this.refresh();
    // Where the other player has theirs, unless the reader is scrolling this one themself. Also when more lines came: it may not have reached that far before.
    if (view.up !== undefined && (view.up !== before.up || view.lines !== before.lines) && performance.now() - this.scrolledAt > OWN_SCROLL_MS) this.setScroll(view.up);
  }

  private refresh(): void {
    this.window.setContent(
      contentOf(this.view, this.show, (chip) => this.press(chip), {
        stop: () => this.host.onStop(this.key),
        resume: () => this.host.onResume(this.key),
      }),
    );
  }

  /** Shows or hides what the agent thought, or did. */
  setShow(which: 'thoughts' | 'log', on: boolean): void {
    if (this.show[which] === on) return;
    this.show[which] = on;
    this.refresh();
    // What was asked for is at the end, where it is looked at.
    this.setScroll(0);
  }

  private press(chip: ChipId): void {
    if (chip === 'thoughts' || chip === 'log') this.setShow(chip, !this.show[chip]);
    else if (chip === 'come') this.host.onCome(this.key);
    else if (chip === 'panel') this.host.onPanel(this.key);
    else this.host.onDesktop(this.key);
  }

  dispose(): void {
    this.window.dispose();
  }
}
